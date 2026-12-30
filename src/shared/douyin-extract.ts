import type { XhsBloggerRecord, XhsNoteRecord } from "./types"
import { parseCountValue } from "./xhs-extract"

const DY_PLAY_HOST = "https://aweme.snssdk.com/aweme/v1/play/"
const DY_WEB_PLAY_HOST = "https://www.douyin.com/aweme/v1/play/"
const QUALITY_ORDER = ["4K", "2K", "1080P", "720P", "540P"] as const

export function normalizeDouyinIdFromUrl(urlStr: string): {
  kind: "note" | "creator" | "unknown"
  id: string
  isSelf?: boolean
} {
  try {
    const u = new URL(urlStr)
    const host = u.hostname.toLowerCase()
    if (!host.endsWith("douyin.com")) return { kind: "unknown", id: "" }

    const modalId = (u.searchParams.get("modal_id") || "").trim()
    if (/^\d{10,25}$/.test(modalId)) {
      return { kind: "note", id: modalId }
    }

    const parts = u.pathname.split("/").filter(Boolean)
    if ((parts[0] === "video" || parts[0] === "note") && parts[1] && /^\d{10,25}$/.test(parts[1])) {
      return { kind: "note", id: parts[1] }
    }

    if (parts[0] === "user" && parts[1]) {
      const seg = parts[1].trim()
      if (seg === "self") {
        return { kind: "creator", id: "self", isSelf: true }
      }
      if (seg.startsWith("MS4wLjABAAAA") || /^[A-Za-z0-9_-]{12,}$/.test(seg)) {
        return { kind: "creator", id: seg }
      }
    }
  } catch {
    return { kind: "unknown", id: "" }
  }
  return { kind: "unknown", id: "" }
}

/**
 * Detect the currently playing aweme_id on Douyin feed pages where the URL
 * stays unchanged (e.g. /?recommend=1, /, /follow, /friend).
 * Avoids matching small thumbnail cards on grid pages such as /jingxuan.
 */
export function detectActiveDouyinFeedIdFromDom(doc: Document = document): string {
  const active = doc.querySelector('[data-e2e="feed-active-video"]')
  if (active) {
    const vid = (active.getAttribute("data-e2e-vid") || "").trim()
    if (/^\d{10,25}$/.test(vid)) return vid
    const innerVid = (active.querySelector("[data-e2e-vid]")?.getAttribute("data-e2e-vid") || "").trim()
    if (/^\d{10,25}$/.test(innerVid)) return innerVid
    const link = active.querySelector('a[href*="/video/"], a[href*="/note/"]') as HTMLAnchorElement | null
    const m = link?.getAttribute("href")?.match(/\/(?:video|note)\/(\d{10,25})/)
    if (m?.[1]) return m[1]
  }

  const vw = typeof window !== "undefined" ? window.innerWidth || 0 : 0
  const vh = typeof window !== "undefined" ? window.innerHeight || 0 : 0
  const candidates = doc.querySelectorAll("[data-e2e-vid]")
  for (const el of candidates) {
    const vid = (el.getAttribute("data-e2e-vid") || "").trim()
    if (!/^\d{10,25}$/.test(vid)) continue
    const rect = el.getBoundingClientRect()
    if (vw > 0 && vh > 0 && rect.width > vw * 0.4 && rect.height > vh * 0.4 && rect.bottom > 80 && rect.top < vh - 80) {
      return vid
    }
  }
  return ""
}

export function extractDouyinTitleFromDesc(desc: string, maxLen = 60): string {
  const lines = String(desc || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (!lines.length) return ""
  let first = lines[0]
  // Strip trailing #topic tags while keeping inline text intact
  first = first.replace(/(?:\s*#[^\s#]+)+\s*$/g, "").trim()
  if (!first) {
    first = lines[0].replace(/^#/, "").trim()
  }
  first = first.replace(/\s+/g, " ").trim()
  if (first.length <= maxLen) return first
  return `${first.slice(0, maxLen).trim()}…`
}

export function extractDouyinTopics(aweme: Record<string, unknown>, desc: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (raw: unknown) => {
    const clean = String(raw || "").replace(/^#+/, "").trim()
    if (clean && !seen.has(clean.toLowerCase())) {
      seen.add(clean.toLowerCase())
      out.push(clean)
    }
  }
  const textExtra = Array.isArray(aweme.text_extra)
    ? (aweme.text_extra as Array<Record<string, unknown>>)
    : []
  for (const item of textExtra) {
    if (item && Number(item.type) === 1 && item.hashtag_name) {
      push(item.hashtag_name)
    }
  }
  if (!out.length) {
    for (const m of String(desc || "").matchAll(/#([^\s#\n\r\[\]【】]+)(?=\s|#|$)/g)) {
      push(m[1])
    }
  }
  return out
}

function filterAndNormalizeVideoUrls(rawUrls: unknown[] | undefined, fallbackUri?: string): string[] {
  const list = Array.isArray(rawUrls) ? rawUrls.map((u) => String(u || "").trim()).filter(Boolean) : []
  const direct: string[] = []
  const play: string[] = []
  const other: string[] = []
  for (const u of list) {
    if (/^https?:\/\/[^/]+-webf\.douyinvod\.com\//i.test(u)) continue
    if (/^https?:\/\/\w+-\w+-\w+\.douyinvod\.com\//i.test(u)) {
      direct.push(u)
    } else if (u.startsWith(DY_PLAY_HOST)) {
      play.push(u)
    } else if (u.startsWith(DY_WEB_PLAY_HOST)) {
      play.push(DY_PLAY_HOST + u.slice(DY_WEB_PLAY_HOST.length))
    } else {
      other.push(u.replace(/^https:\/\/v26-web\.douyinvod\.com\//, "https://v26-weba.douyinvod.com/"))
    }
  }
  const merged = Array.from(new Set([...direct, ...play, ...other]))
  if (merged.length) return merged
  const uri = String(fallbackUri || "").trim()
  if (!uri) return []
  return [uri.startsWith("https://") ? uri : `${DY_PLAY_HOST}?video_id=${encodeURIComponent(uri)}`]
}

function classifyGearQuality(gearName: string): (typeof QUALITY_ORDER)[number] | null {
  const head = gearName.split("_")[0] || ""
  if (/^\d+$/.test(head)) {
    if (head === "4") return "4K"
    if (head === "1440") return "2K"
    if (head === "1080") return "1080P"
    if (head === "720") return "720P"
    if (head === "540") return "540P"
  }
  if (gearName.includes("_4_")) return "4K"
  if (gearName.includes("_1440_")) return "2K"
  if (gearName.includes("_1080_")) return "1080P"
  if (gearName.includes("_720_")) return "720P"
  if (gearName.includes("_540_")) return "540P"
  return null
}

export function extractDouyinVideoPlayUrl(video: Record<string, unknown> | null | undefined): string {
  if (!video || typeof video !== "object") return ""
  const playAddr = (video.play_addr || {}) as Record<string, unknown>
  const [smartUrl] = filterAndNormalizeVideoUrls(
    playAddr.url_list as unknown[] | undefined,
    typeof playAddr.uri === "string" ? playAddr.uri : undefined
  )

  const byQuality: Partial<Record<(typeof QUALITY_ORDER)[number], { url: string; size: number; isMp4: boolean }>> = {}
  const bitRates = Array.isArray(video.bit_rate) ? (video.bit_rate as Array<Record<string, unknown>>) : []
  for (const br of bitRates) {
    if (!br || typeof br !== "object") continue
    const gear = String(br.gear_name || "")
    const q = classifyGearQuality(gear)
    if (!q) continue
    const addr = (br.play_addr || {}) as Record<string, unknown>
    const [url] = filterAndNormalizeVideoUrls(addr.url_list as unknown[] | undefined)
    if (!url) continue
    const size = Number(addr.data_size || 0)
    const isMp4 = br.format === "mp4"
    const prev = byQuality[q]
    if (!prev || (isMp4 && !prev.isMp4) || (isMp4 === prev.isMp4 && size > prev.size)) {
      byQuality[q] = { url, size, isMp4 }
    }
  }
  for (const q of QUALITY_ORDER) {
    if (byQuality[q]?.url) return byQuality[q]!.url
  }
  return smartUrl || ""
}

function pickUrlList(obj: unknown): string[] {
  if (!obj || typeof obj !== "object") return []
  const list = (obj as Record<string, unknown>).url_list
  return Array.isArray(list) ? list.map((x) => String(x || "").trim()).filter((u) => u.startsWith("http")) : []
}

export function extractDouyinCoverUrl(aweme: Record<string, unknown>, isImage: boolean): string {
  if (isImage) {
    const imgs = Array.isArray(aweme.images) ? (aweme.images as Array<Record<string, unknown>>) : []
    const first = imgs[0] ? pickUrlList(imgs[0]) : []
    if (first.length) return first.find((u) => u.includes(".jpeg")) || first[0]
  }
  const video = (aweme.video || {}) as Record<string, unknown>
  const candidates: string[] = [
    ...pickUrlList(video.raw_cover),
    ...pickUrlList(video.cover),
    ...pickUrlList(video.origin_cover),
    ...pickUrlList(video.dynamic_cover),
    ...pickUrlList(video.cover_original_scale)
  ]
  return candidates.find((u) => u.includes("/obj/")) || candidates[0] || ""
}

export function extractDouyinImageUrls(aweme: Record<string, unknown>): string[] {
  const imgs = Array.isArray(aweme.images) ? (aweme.images as Array<Record<string, unknown>>) : []
  const out: string[] = []
  for (const img of imgs) {
    const urls = pickUrlList(img)
    if (!urls.length) continue
    out.push(urls.find((u) => u.includes(".jpeg")) || urls[0])
  }
  return out
}

function normalizeSecondsTs(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : Number(raw)
  if (!Number.isFinite(n) || n <= 0) return null
  return n < 1e11 ? Math.round(n * 1000) : Math.round(n)
}

export function extractDouyinNoteRecord(params: {
  rawAweme: Record<string, unknown>
  awemeId?: string
  pageUrl: string
  collectedAt?: number
}): XhsNoteRecord {
  const aweme = params.rawAweme || {}
  const author = (aweme.author || {}) as Record<string, unknown>
  const stats = (aweme.statistics || {}) as Record<string, unknown>
  const video = (aweme.video || {}) as Record<string, unknown>

  const awemeId = String(params.awemeId || aweme.aweme_id || "").trim()
  const mediaType = Number(aweme.media_type)
  const isImage = mediaType === 2 || mediaType === 42
  // Mirror 社媒助手: only media_type === 2 uses /note/, others (incl. 42) use /video/
  const urlSlug = mediaType === 2 ? "note" : "video"
  const noteUrl = awemeId
    ? `https://www.douyin.com/${urlSlug}/${awemeId}`
    : params.pageUrl

  const desc = String(aweme.desc || "").trim()
  const title = extractDouyinTitleFromDesc(desc, 60)
  const tagList = extractDouyinTopics(aweme, desc)

  const imageUrls = isImage ? extractDouyinImageUrls(aweme) : []
  const coverUrl = extractDouyinCoverUrl(aweme, isImage)

  const rawDur = aweme.duration ?? video.duration
  const durationSec =
    typeof rawDur === "number" && Number.isFinite(rawDur) && rawDur >= 0
      ? Number((rawDur / 1000).toFixed(2))
      : null

  const videoPlayUrl = isImage ? "" : extractDouyinVideoPlayUrl(video)

  const secUid = String(author.sec_uid || "").trim()
  const authorUid = secUid || String(author.uid || "").trim()
  const authorUrl = secUid ? `https://www.douyin.com/user/${secUid}` : ""

  return {
    platform: "douyin",
    note_id: awemeId,
    url: noteUrl,
    type: isImage ? "图文" : "视频",
    title,
    content: desc,
    tag_list: tagList,
    liked_count: parseCountValue(stats.digg_count),
    collected_count: parseCountValue(stats.collect_count),
    comment_count: parseCountValue(stats.comment_count),
    share_count: parseCountValue(stats.share_count),
    create_time: normalizeSecondsTs(aweme.create_time),
    "user.user_id": authorUid,
    "user.url": authorUrl,
    "user.nickname": String(author.nickname || "").trim(),
    image_count: isImage ? imageUrls.length || null : null,
    note_cover: coverUrl,
    image_urls: imageUrls.join("\n"),
    duration: durationSec,
    video_play_url: videoPlayUrl,
    collected_at: params.collectedAt ?? Date.now(),
    ...(secUid ? { sec_uid: secUid } : {})
  }
}

export function extractDouyinBloggerRecord(params: {
  rawUser: Record<string, unknown>
  secUid?: string
  pageUrl: string
  collectedAt?: number
}): XhsBloggerRecord {
  const user = params.rawUser || {}
  const secUid = String(user.sec_uid || params.secUid || "").trim()
  const douyinUid = String(user.uid || "").trim()
  const uniqueId = String(user.unique_id || user.short_id || "").trim()

  const avatarLarger = pickUrlList(user.avatar_larger)
  const avatarMedium = pickUrlList(user.avatar_medium)
  const avatarThumb = pickUrlList(user.avatar_thumb)
  const avatar = avatarLarger[0] || avatarMedium[0] || avatarThumb[0] || ""

  // Douyin gender codes are reversed vs XHS: 1=男, 2=女 (XHS: 0=男, 1=女)
  let gender: "男" | "女" | "" = ""
  if (Number(user.gender) === 1) gender = "男"
  else if (Number(user.gender) === 2) gender = "女"

  const ipLocation = String(user.ip_location || "")
    .replace(/^IP属地[:：\s]*/i, "")
    .trim()

  const fans = parseCountValue(user.mplatform_followers_count || user.follower_count)
  const totalFavorited = parseCountValue(user.total_favorited)
  const following = parseCountValue(user.following_count)
  const awemeCount = parseCountValue(user.aweme_count)

  const profileUrl = secUid
    ? `https://www.douyin.com/user/${secUid}`
    : params.pageUrl

  return {
    platform: "douyin",
    // Keep platform_uid aligned with primary key dy_creator:<sec_uid>
    user_id: secUid || douyinUid,
    sec_uid: secUid,
    ...(douyinUid ? { douyin_uid: douyinUid } : {}),
    url: profileUrl,
    pgy_url: "",
    nickname: String(user.nickname || "").trim(),
    avatar,
    red_id: uniqueId,
    fans_count: fans,
    gender,
    desc: String(user.signature || "").trim(),
    interaction_count: totalFavorited,
    follows_count: following,
    note_count: awemeCount,
    ip_location: ipLocation,
    collected_at: params.collectedAt ?? Date.now()
  }
}
