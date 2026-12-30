import {
  extractBloggerRecord,
  extractNoteRecord,
  normalizeKeysToSnakeCase,
  normalizeXhsIdFromUrl,
  unwrapVueState
} from "../shared/xhs-extract"
import { buildSignedXhsHeaders } from "./xhs-sign"

const CHANNEL = "REDCLIPPER_BRIDGE_V1"
const MAX_CACHED_NOTES = 80
const MAX_CACHED_BLOGGERS = 30
const FALLBACK_COOLDOWN_MS = 3000
const CIRCUIT_BREAK_MS = 60000
const ACTIVE_FETCH_TIMEOUT_MS = 8000

interface BridgeState {
  notes: Map<string, Record<string, unknown>>
  bloggers: Map<string, Record<string, unknown>>
  failedFallbackIds: Set<string>
  lastActiveFetchAt: number
  circuitOpenUntil: number
  circuitReason: string
}

const cache: BridgeState = {
  notes: new Map(),
  bloggers: new Map(),
  failedFallbackIds: new Set(),
  lastActiveFetchAt: 0,
  circuitOpenUntil: 0,
  circuitReason: ""
}

const inflightRequests = new Map<string, Promise<Record<string, unknown> | null>>()

function setBoundedCache(map: Map<string, Record<string, unknown>>, key: string, val: Record<string, unknown>, max: number): void {
  if (!key) return
  if (map.has(key)) map.delete(key)
  map.set(key, val)
  while (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function mergeCachedRecord(
  map: Map<string, Record<string, unknown>>,
  key: string,
  incoming: Record<string, unknown>,
  max: number
): void {
  if (!key || !incoming || typeof incoming !== "object") return
  const prev = map.get(key)
  const merged = prev ? mergeDefinedRecord(prev, incoming) || incoming : incoming
  setBoundedCache(map, key, merged, max)
}

function hasVisibleXhsCaptcha(): boolean {
  try {
    const el = document.querySelector(
      ".reds-modal.captcha, [class*='captcha-modal'], #red-captcha, .captcha-container"
    ) as HTMLElement | null
    if (!el) return false
    const style = window.getComputedStyle(el)
    return style.display !== "none" && style.visibility !== "hidden" && el.getClientRects().length > 0
  } catch {
    return false
  }
}

function openCircuit(reason: string): void {
  cache.circuitOpenUntil = Date.now() + CIRCUIT_BREAK_MS
  cache.circuitReason = reason
}

function checkXhsRiskStatus(status: number): string {
  if (status === 461 || status === 471) return "触发小红书验证码风控，已暂停主动补拉 60 秒，请先手动完成验证"
  if (status === 429) return "小红书请求过于频繁（429），已暂停主动补拉 60 秒"
  if (status === 406) return "小红书风控拦截（406），已暂停主动补拉 60 秒，请刷新页面后重试"
  if (status === 403) return "小红书拒绝访问（403），已暂停主动补拉 60 秒"
  return ""
}

function checkXhsRiskBody(payload: Record<string, unknown> | null): string {
  if (!payload || payload.success !== false) return ""
  const code = Number(payload.code || 0)
  if (code === -100 || code === -101) return "请先登录小红书账号后再采集"
  if (code === 300011 || code === 300012 || code === 300013) return "触发小红书账号风控限制，已暂停主动补拉 60 秒"
  if (code === 461 || code === 471) return "触发小红书验证码风控，已暂停主动补拉 60 秒"
  return ""
}

function canAttemptActiveFallback(key: string): { ok: boolean; reason?: string } {
  const now = Date.now()
  if (hasVisibleXhsCaptcha()) {
    const reason = "检测到小红书验证码弹窗，请先手动完成验证后再采集"
    openCircuit(reason)
    return { ok: false, reason }
  }
  if (now < cache.circuitOpenUntil) {
    return { ok: false, reason: cache.circuitReason || "小红书接口冷却中，请稍后再试" }
  }
  if (cache.failedFallbackIds.has(key)) return { ok: false }
  if (now - cache.lastActiveFetchAt < FALLBACK_COOLDOWN_MS) return { ok: false }
  cache.lastActiveFetchAt = now
  return { ok: true }
}

function tripFallbackFailure(key: string, status?: number, reason?: string): void {
  cache.failedFallbackIds.add(key)
  if (cache.failedFallbackIds.size > 80) {
    const first = cache.failedFallbackIds.values().next().value
    if (first !== undefined) cache.failedFallbackIds.delete(first)
  }
  const statusReason = status ? checkXhsRiskStatus(status) : ""
  if (reason || statusReason) {
    openCircuit(reason || statusReason)
  }
}

function runSingleflight(
  key: string,
  task: () => Promise<Record<string, unknown> | null>
): Promise<Record<string, unknown> | null> {
  const existing = inflightRequests.get(key)
  if (existing) return existing
  const promise = task().finally(() => {
    if (inflightRequests.get(key) === promise) {
      inflightRequests.delete(key)
    }
  })
  inflightRequests.set(key, promise)
  return promise
}

function getWin(): Record<string, unknown> {
  return window as unknown as Record<string, unknown>
}

function tryJsonParse(raw: string): Record<string, unknown> | null {
  try {
    const val = JSON.parse(raw) as unknown
    return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function ingestNoteEntry(item: unknown): void {
  if (!item || typeof item !== "object") return
  const rec = item as Record<string, unknown>
  const card = (rec.note_card || rec.noteCard || rec) as Record<string, unknown>
  const nid = String(card?.note_id || card?.noteId || rec.id || "").trim()
  if (nid && card && typeof card === "object") {
    mergeCachedRecord(cache.notes, nid, card, MAX_CACHED_NOTES)
  }
}

function ingestApiPayload(urlStr: string, payload: Record<string, unknown> | null): void {
  if (!payload) return
  const bodyRisk = checkXhsRiskBody(payload)
  if (bodyRisk) {
    openCircuit(bodyRisk)
    return
  }
  let pathname = ""
  let searchParams: URLSearchParams | null = null
  try {
    const u = new URL(urlStr, location.origin)
    pathname = u.pathname
    searchParams = u.searchParams
  } catch {
    return
  }

  const data = (payload.data || payload) as Record<string, unknown>

  if (
    pathname === "/api/sns/web/v1/feed" ||
    pathname === "/api/sns/web/v1/homefeed" ||
    pathname === "/api/sns/web/v1/search/notes"
  ) {
    const items = Array.isArray(data.items) ? data.items : []
    for (const item of items) ingestNoteEntry(item)
    return
  }

  if (
    pathname === "/api/sns/web/v1/user_posted" ||
    pathname === "/api/sns/web/v1/note/user/posted" ||
    pathname === "/api/sns/web/v2/note/collect/page" ||
    pathname === "/api/sns/web/v2/note/like/page"
  ) {
    const notes = Array.isArray(data.notes) ? data.notes : []
    for (const item of notes) ingestNoteEntry(item)
    return
  }

  if (pathname === "/api/sns/web/v1/user/otherinfo") {
    const uid = String(searchParams?.get("target_user_id") || "").trim()
    if (uid && data && typeof data === "object" && (data.basic_info || data.basicInfo || data.interactions)) {
      mergeCachedRecord(cache.bloggers, uid, data, MAX_CACHED_BLOGGERS)
    }
  }
}

function installNetworkHooks(): void {
  const win = getWin()
  if (win.__redclipperHooked) return
  win.__redclipperHooked = true

  const origFetch = window.fetch
  if (typeof origFetch === "function") {
    window.fetch = async function (...args: Parameters<typeof fetch>): Promise<Response> {
      const res = await origFetch.apply(this, args)
      try {
        const reqUrl =
          typeof args[0] === "string"
            ? args[0]
            : args[0] instanceof URL
              ? args[0].toString()
              : (args[0] as Request)?.url || ""
        if (reqUrl.includes("/api/sns/web/")) {
          const statusRisk = checkXhsRiskStatus(res.status)
          if (statusRisk) {
            openCircuit(statusRisk)
          } else {
            const ct = res.headers.get("content-type") || ""
            if (ct.includes("application/json")) {
              void res
                .clone()
                .text()
                .then((t) => ingestApiPayload(reqUrl, tryJsonParse(t)))
                .catch(() => {})
            }
          }
        }
      } catch {
        // Never disrupt host requests
      }
      return res
    }
  }

  const origOpen = XMLHttpRequest.prototype.open
  const origSend = XMLHttpRequest.prototype.send
  XMLHttpRequest.prototype.open = function (
    this: XMLHttpRequest & { _rcUrl?: string },
    method: string,
    url: string | URL,
    ...rest: unknown[]
  ): void {
    this._rcUrl = String(url || "")
    return (origOpen as (...a: unknown[]) => void).apply(this, [method, url, ...rest])
  }
  XMLHttpRequest.prototype.send = function (
    this: XMLHttpRequest & { _rcUrl?: string },
    body?: Document | XMLHttpRequestBodyInit | null
  ): void {
    if (this._rcUrl && this._rcUrl.includes("/api/sns/web/")) {
      this.addEventListener(
        "load",
        () => {
          try {
            const statusRisk = checkXhsRiskStatus(this.status)
            if (statusRisk) {
              openCircuit(statusRisk)
              return
            }
            if (this.responseType === "" || this.responseType === "text") {
              ingestApiPayload(this._rcUrl || "", tryJsonParse(this.responseText || ""))
            }
          } catch {
            // ignore
          }
        },
        { once: true }
      )
    }
    return origSend.call(this, body)
  }
}

function readRawInitialState(): Record<string, unknown> | null {
  const win = getWin()
  const state = win.__INITIAL_STATE__
  if (!state || typeof state !== "object") return null
  return state as Record<string, unknown>
}

function unwrapVueSlice(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object") return null
  const unwrapped = unwrapVueState(raw)
  return unwrapped && typeof unwrapped === "object" && !Array.isArray(unwrapped)
    ? (unwrapped as Record<string, unknown>)
    : null
}

function readNoteFromInitialState(noteId: string): Record<string, unknown> | null {
  const state = readRawInitialState()
  const noteSlice = state?.note as Record<string, unknown> | undefined
  const rawMap = noteSlice?.noteDetailMap
  const mapObj =
    rawMap && typeof rawMap === "object" && "value" in (rawMap as Record<string, unknown>) && (rawMap as Record<string, unknown>).__v_isRef === true
      ? ((rawMap as Record<string, unknown>).value as Record<string, unknown> | undefined)
      : rawMap && typeof rawMap === "object" && "_rawValue" in (rawMap as Record<string, unknown>)
        ? ((rawMap as Record<string, unknown>)._rawValue as Record<string, unknown> | undefined)
        : (rawMap as Record<string, unknown> | undefined)
  const entry = mapObj?.[noteId] as Record<string, unknown> | undefined
  return unwrapVueSlice(entry?.note)
}

function readCreatorFromInitialState(): Record<string, unknown> | null {
  const state = readRawInitialState()
  const userSlice = state?.user as Record<string, unknown> | undefined
  return unwrapVueSlice(userSlice?.userPageData)
}

function readUserInfoFromInitialState(): Record<string, unknown> | null {
  const state = readRawInitialState()
  const userSlice = state?.user as Record<string, unknown> | undefined
  return unwrapVueSlice(userSlice?.userInfo)
}

function extractInitialStateFromHtml(html: string): Record<string, unknown> | null {
  const marker = "window.__INITIAL_STATE__="
  const idx = html.indexOf(marker)
  if (idx < 0) return null
  const slice = html.slice(idx + marker.length)
  const endScript = slice.indexOf("</script>")
  const raw = (endScript >= 0 ? slice.slice(0, endScript) : slice).trim().replace(/;+\s*$/, "")
  // SSR JSON sometimes emits `undefined` for empty fields
  const sanitized = raw.replace(/([:\[,]\s*)undefined\b/g, "$1null")
  return tryJsonParse(sanitized)
}

function readFallbackCoverFromDom(): string {
  try {
    const og =
      (document.querySelector('meta[property="og:image"], meta[name="og:image"]') as HTMLMetaElement | null)
        ?.content || ""
    if (og && og.startsWith("http")) return og.trim()

    const videoPoster = (document.querySelector("#noteContainer video") as HTMLVideoElement | null)?.poster || ""
    if (videoPoster && videoPoster.startsWith("http")) return videoPoster.trim()

    const xgPoster = document.querySelector("#noteContainer .xgplayer-poster") as HTMLElement | null
    const bgMatch = xgPoster?.style?.backgroundImage?.match(/url\(["']?(https?:\/\/[^"')]+)["']?\)/i)
    if (bgMatch?.[1]) return bgMatch[1].trim()

    const slideImg = document.querySelector(
      "#noteContainer .swiper-slide img, #noteContainer .note-slider-img img, #noteContainer .media-container img"
    ) as HTMLImageElement | null
    if (slideImg?.src && slideImg.src.startsWith("http")) return slideImg.src.trim()
  } catch {
    // ignore DOM fallback errors
  }
  return ""
}

function hasMediaInRawNote(note: Record<string, unknown> | null | undefined): boolean {
  if (!note || typeof note !== "object") return false
  const n = normalizeKeysToSnakeCase(note) as Record<string, unknown>
  const imgs = Array.isArray(n.image_list) ? n.image_list : []
  if (imgs.length > 0) return true
  const cover = n.cover as Record<string, unknown> | undefined
  return Boolean(cover && (cover.url_default || cover.url || cover.url_pre))
}

async function fetchWithTimeout(input: string, init: RequestInit, timeoutMs = ACTIVE_FETCH_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(input, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

async function fetchSsrState(targetUrl: string, breakerKey?: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetchWithTimeout(targetUrl, {
      credentials: "include",
      headers: { Accept: "text/html,application/xhtml+xml" }
    })
    if (!res.ok) {
      if (breakerKey) tripFallbackFailure(breakerKey, res.status)
      return null
    }
    const html = await res.text()
    return extractInitialStateFromHtml(html)
  } catch {
    if (breakerKey) tripFallbackFailure(breakerKey)
    return null
  }
}

async function fetchSignedWebApi(
  apiPathWithQuery: string,
  method: "GET" | "POST",
  bodyObj?: Record<string, unknown>,
  breakerKey?: string
): Promise<Record<string, unknown> | null> {
  const win = getWin()
  const headers = buildSignedXhsHeaders(apiPathWithQuery, bodyObj, win)
  if (!headers) return null
  try {
    const baseUrl = location.hostname.includes("rednote.com")
      ? "https://webapi.rednote.com"
      : "https://edith.xiaohongshu.com"
    const res = await fetchWithTimeout(`${baseUrl}${apiPathWithQuery}`, {
      method,
      credentials: "include",
      headers,
      ...(method === "POST" && bodyObj ? { body: JSON.stringify(bodyObj) } : {})
    })
    if (!res.ok) {
      if (breakerKey) tripFallbackFailure(breakerKey, res.status)
      return null
    }
    const json = (await res.json()) as Record<string, unknown>
    if (json && json.success === false) {
      if (breakerKey) tripFallbackFailure(breakerKey, Number(json.code || 0) || 406, checkXhsRiskBody(json))
      return null
    }
    return (json.data || json) as Record<string, unknown>
  } catch {
    if (breakerKey) tripFallbackFailure(breakerKey)
    return null
  }
}

function mergeDefinedRecord(
  base: Record<string, unknown> | null | undefined,
  overlay: Record<string, unknown> | null | undefined
): Record<string, unknown> | null {
  const b = base && typeof base === "object" && Object.keys(base).length > 0 ? base : null
  const o = overlay && typeof overlay === "object" && Object.keys(overlay).length > 0 ? overlay : null
  if (!b) return o ? { ...o } : null
  if (!o) return { ...b }
  const out: Record<string, unknown> = { ...b }
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined || v === null || v === "") continue
    if (Array.isArray(v) && v.length === 0 && Array.isArray(out[k]) && (out[k] as unknown[]).length > 0) continue
    if (
      typeof v === "object" &&
      !Array.isArray(v) &&
      typeof out[k] === "object" &&
      out[k] !== null &&
      !Array.isArray(out[k])
    ) {
      out[k] = mergeDefinedRecord(out[k] as Record<string, unknown>, v as Record<string, unknown>)
      continue
    }
    out[k] = v
  }
  return out
}

function isCompleteNoteRecord(note: Record<string, unknown> | null | undefined): boolean {
  if (!note || typeof note !== "object") return false
  const n = normalizeKeysToSnakeCase(note) as Record<string, unknown>
  const interact = (n.interact_info || {}) as Record<string, unknown>
  const hasDetailInteract =
    interact.collected_count !== undefined ||
    interact.comment_count !== undefined ||
    interact.share_count !== undefined
  return Boolean((typeof n.desc === "string" && n.desc.length > 0) || n.time !== undefined || hasDetailInteract)
}

function hasXhsSigning(): boolean {
  const win = getWin()
  return typeof win.mnsv2 === "function" || typeof win._webmsxyw === "function"
}

function isCreatorStateMatching(pageData: Record<string, unknown>, userId: string): boolean {
  const norm = normalizeKeysToSnakeCase(pageData) as Record<string, unknown>
  const basic = (norm.basic_info || {}) as Record<string, unknown>
  const stateUid = String(norm.user_id || basic.user_id || "").trim()
  return !stateUid || stateUid === userId
}

async function resolveRawNote(noteId: string, allowNetwork = true): Promise<Record<string, unknown> | null> {
  const fromState = readNoteFromInitialState(noteId)
  const fromCache = cache.notes.get(noteId) || null
  let baseNote = mergeDefinedRecord(fromCache, fromState)

  const needFallback = !baseNote || !isCompleteNoteRecord(baseNote)
  if (needFallback && allowNetwork) {
    const fetched = await runSingleflight(`note:${noteId}`, async () => {
      const gate = canAttemptActiveFallback(`note:${noteId}`)
      if (!gate.ok) return null
      if (hasXhsSigning()) {
        const sp = new URLSearchParams(location.search)
        const feedData = await fetchSignedWebApi(
          "/api/sns/web/v1/feed",
          "POST",
          {
            source_note_id: noteId,
            image_formats: ["jpg", "webp", "avif"],
            extra: { need_body_topic: "1" },
            xsec_source: sp.get("xsec_source") || "pc_feed",
            xsec_token: sp.get("xsec_token") || ""
          },
          `note:${noteId}`
        )
        const feedItems = Array.isArray(feedData?.items) ? (feedData.items as Array<Record<string, unknown>>) : []
        const card = feedItems[0]?.note_card || feedItems[0]?.noteCard
        if (card && typeof card === "object") {
          mergeCachedRecord(cache.notes, noteId, card as Record<string, unknown>, MAX_CACHED_NOTES)
          return cache.notes.get(noteId) || (card as Record<string, unknown>)
        }
        return null
      }
      const ssr = await fetchSsrState(location.href, `note:${noteId}`)
      const ssrMap = ((ssr?.note as Record<string, unknown> | undefined)?.noteDetailMap ||
        {}) as Record<string, Record<string, unknown>>
      const ssrNote = ssrMap[noteId]?.note
      if (ssrNote && typeof ssrNote === "object") {
        mergeCachedRecord(cache.notes, noteId, ssrNote as Record<string, unknown>, MAX_CACHED_NOTES)
        return cache.notes.get(noteId) || (ssrNote as Record<string, unknown>)
      }
      tripFallbackFailure(`note:${noteId}`)
      return null
    })
    if (fetched) {
      baseNote = mergeDefinedRecord(baseNote, fetched)
    }
  }

  if (baseNote && !hasMediaInRawNote(baseNote)) {
    const domCover = readFallbackCoverFromDom()
    if (domCover) {
      baseNote = { ...baseNote, cover: { url_default: domCover } }
    }
  }

  return baseNote
}

async function resolveRawBlogger(
  userId: string,
  profileUrlHint?: string,
  allowNetwork = true
): Promise<Record<string, unknown> | null> {
  const cached = cache.bloggers.get(userId)
  if (cached && Object.keys(cached).length > 0) return cached

  const pathInfo = normalizeXhsIdFromUrl(location.href)
  if (pathInfo.kind === "creator" && pathInfo.id === userId) {
    const pageData = readCreatorFromInitialState()
    if (pageData && Object.keys(pageData).length > 0 && isCreatorStateMatching(pageData, userId)) {
      mergeCachedRecord(cache.bloggers, userId, pageData, MAX_CACHED_BLOGGERS)
      return cache.bloggers.get(userId) || pageData
    }
  }

  if (!allowNetwork) return null

  return runSingleflight(`creator:${userId}`, async () => {
    const gate = canAttemptActiveFallback(`creator:${userId}`)
    if (!gate.ok) return null

    if (hasXhsSigning()) {
      const apiData = await fetchSignedWebApi(
        `/api/sns/web/v1/user/otherinfo?target_user_id=${encodeURIComponent(userId)}`,
        "GET",
        undefined,
        `creator:${userId}`
      )
      if (apiData && (apiData.basic_info || apiData.basicInfo || apiData.interactions)) {
        mergeCachedRecord(cache.bloggers, userId, apiData, MAX_CACHED_BLOGGERS)
        return cache.bloggers.get(userId) || apiData
      }
      return null
    }

    const targetUrl = profileUrlHint || `${location.origin}/user/profile/${userId}`
    const ssr = await fetchSsrState(targetUrl, `creator:${userId}`)
    const ssrPageData = (ssr?.user as Record<string, unknown> | undefined)?.userPageData
    if (ssrPageData && typeof ssrPageData === "object" && Object.keys(ssrPageData).length > 0) {
      mergeCachedRecord(cache.bloggers, userId, ssrPageData as Record<string, unknown>, MAX_CACHED_BLOGGERS)
      return cache.bloggers.get(userId) || (ssrPageData as Record<string, unknown>)
    }
    tripFallbackFailure(`creator:${userId}`)
    return null
  })
}

function isGuestSession(): boolean {
  const userInfo = readUserInfoFromInitialState()
  return Boolean(userInfo?.guest)
}

function scrapeFallbackNoteFromDom(noteId: string): Record<string, unknown> | null {
  const container = document.querySelector("#noteContainer")
  if (!container) return null
  const title = (container.querySelector("#detail-title, .title")?.textContent || "").trim()
  const desc = (container.querySelector("#detail-desc, .desc")?.textContent || "").trim()
  const nickname = (container.querySelector(".author-wrapper .username, .info .name")?.textContent || "").trim()
  const authorHref =
    (container.querySelector(".author-wrapper a[href*='/user/profile/']") as HTMLAnchorElement | null)?.href || ""
  const authorIdMatch = /\/user\/profile\/([0-9a-zA-Z]{24})/.exec(authorHref)
  if (!title && !desc && !nickname) return null
  const domCover = readFallbackCoverFromDom()
  return {
    note_id: noteId,
    title,
    desc,
    type: container.querySelector("video") ? "video" : "normal",
    ...(domCover ? { cover: { url_default: domCover } } : {}),
    interact_info: {
      liked_count: (container.querySelector(".like-wrapper .count")?.textContent || "").trim(),
      collected_count: (container.querySelector(".collect-wrapper .count")?.textContent || "").trim(),
      comment_count: (container.querySelector(".chat-wrapper .count")?.textContent || "").trim()
    },
    user: {
      user_id: authorIdMatch ? authorIdMatch[1] : "",
      nickname
    }
  }
}

function scrapeFallbackBloggerFromDom(_userId: string): Record<string, unknown> | null {
  const root = document.querySelector("#userPageContainer")
  if (!root) return null
  const nickname = (root.querySelector(".user-name, .name")?.textContent || "").trim()
  const redText = (root.querySelector(".user-redId")?.textContent || "").replace(/^小红书号[:：\s]*/, "").trim()
  const ipText = (root.querySelector(".user-IP")?.textContent || "").replace(/^IP属地[:：\s]*/, "").trim()
  const desc = (root.querySelector(".user-desc")?.textContent || "").trim()
  const avatar = (root.querySelector(".avatar img, .user-avatar img") as HTMLImageElement | null)?.src || ""
  if (!nickname && !redText) return null

  const interactions: Array<{ type: string; count: string }> = []
  root.querySelectorAll(".user-interactions > div").forEach((box) => {
    const count = (box.querySelector(".count")?.textContent || "").trim()
    const label = (box.querySelector(".shows")?.textContent || box.textContent || "").trim()
    if (!count) return
    if (label.includes("关注")) interactions.push({ type: "follows", count })
    else if (label.includes("粉丝")) interactions.push({ type: "fans", count })
    else if (label.includes("获赞") || label.includes("收藏")) interactions.push({ type: "interaction", count })
  })

  return {
    basic_info: {
      nickname,
      red_id: redText,
      ip_location: ipText,
      desc,
      ...(avatar.startsWith("http") ? { images: avatar } : {})
    },
    ...(interactions.length ? { interactions } : {})
  }
}

async function handleBridgeCommand(action: string, payload: Record<string, unknown>): Promise<unknown> {
  if (action === "INSPECT_CURRENT_PAGE") {
    const info = normalizeXhsIdFromUrl(location.href)
    if (info.kind === "note") {
      const rawNote = (await resolveRawNote(info.id, false)) || scrapeFallbackNoteFromDom(info.id)
      if (!rawNote) {
        return {
          kind: "note",
          id: info.id,
          url: location.href,
          title: (document.querySelector("#detail-title")?.textContent || "").trim(),
          subtitle: "",
          ready: false,
          error: isGuestSession() ? "请先登录小红书账号" : "暂未读取到笔记详情"
        }
      }
      const note = extractNoteRecord({
        rawNote,
        noteId: info.id,
        pageUrl: location.href
      })
      return {
        kind: "note",
        id: note.note_id,
        url: note.url,
        title: note.title || "无标题笔记",
        subtitle: `${note["user.nickname"] || "未知作者"} · ${note.type}`,
        ready: true
      }
    }
    if (info.kind === "creator") {
      const rawBlogger = (await resolveRawBlogger(info.id, location.href, false)) || scrapeFallbackBloggerFromDom(info.id)
      if (!rawBlogger) {
        return {
          kind: "creator",
          id: info.id,
          url: location.href,
          title: "",
          subtitle: "",
          ready: false,
          error: isGuestSession() ? "请先登录小红书账号" : "暂未读取到博主详情"
        }
      }
      const blogger = extractBloggerRecord({
        rawBlogger,
        userId: info.id,
        pageUrl: location.href
      })
      return {
        kind: "creator",
        id: blogger.user_id,
        url: blogger.url,
        title: blogger.nickname || "未知博主",
        subtitle: `${blogger.red_id || blogger.user_id}${blogger.fans_count !== null ? ` · ${blogger.fans_count} 粉` : ""}`,
        ready: true
      }
    }
    return {
      kind: "unsupported",
      id: "",
      url: location.href,
      title: document.title,
      subtitle: "请打开具体小红书笔记详情或博主主页",
      ready: false
    }
  }

  if (action === "EXTRACT_NOTE") {
    const noteId = String(payload.noteId || normalizeXhsIdFromUrl(location.href).id || "").trim()
    if (!noteId) throw new Error("未识别到当前小红书笔记 ID")
    const rawNote = (await resolveRawNote(noteId, true)) || scrapeFallbackNoteFromDom(noteId)
    if (!rawNote) {
      if (Date.now() < cache.circuitOpenUntil && cache.circuitReason) {
        throw new Error(cache.circuitReason)
      }
      throw new Error(isGuestSession() ? "请先登录小红书账号后再采集" : "未获取到笔记数据，请刷新页面后重试")
    }
    return extractNoteRecord({
      rawNote,
      noteId,
      pageUrl: location.href
    })
  }

  if (action === "EXTRACT_CREATOR") {
    const userId = String(payload.userId || normalizeXhsIdFromUrl(location.href).id || "").trim()
    if (!userId) throw new Error("未识别到当前博主 ID")
    const rawBlogger = (await resolveRawBlogger(userId, location.href, true)) || scrapeFallbackBloggerFromDom(userId)
    if (!rawBlogger) {
      if (Date.now() < cache.circuitOpenUntil && cache.circuitReason) {
        throw new Error(cache.circuitReason)
      }
      throw new Error(isGuestSession() ? "请先登录小红书账号后再采集" : "未获取到博主数据，请刷新页面后重试")
    }
    return extractBloggerRecord({
      rawBlogger,
      userId,
      pageUrl: location.href
    })
  }

  throw new Error(`未知桥接指令: ${action}`)
}

function installNavigationHooks(): void {
  const win = getWin()
  if (win.__redclipperNavHooked) return
  win.__redclipperNavHooked = true
  const notify = () => {
    window.postMessage(
      { channel: CHANNEL, direction: "to-isolated", event: "URL_CHANGE", href: location.href },
      location.origin
    )
  }
  for (const fn of ["pushState", "replaceState"] as const) {
    const orig = history[fn]
    history[fn] = function (...args: Parameters<typeof orig>) {
      const ret = orig.apply(this, args)
      notify()
      return ret
    }
  }
  window.addEventListener("popstate", notify)
  window.addEventListener("hashchange", notify)
}

installNetworkHooks()
installNavigationHooks()

const BRIDGE_MSG_KEY = "__redclipperMessageHandler"
const prevBridgeHandler = getWin()[BRIDGE_MSG_KEY] as ((event: MessageEvent) => void) | undefined
if (prevBridgeHandler) {
  window.removeEventListener("message", prevBridgeHandler)
}

const bridgeMessageHandler = (event: MessageEvent) => {
  if (event.source !== window || event.origin !== location.origin) return
  const msg = event.data as Record<string, unknown> | null
  if (!msg || msg.channel !== CHANNEL || msg.direction !== "to-main") return
  const requestId = String(msg.requestId || "")
  const action = String(msg.action || "")
  const payload = (msg.payload || {}) as Record<string, unknown>

  void handleBridgeCommand(action, payload)
    .then((data) => {
      window.postMessage(
        { channel: CHANNEL, direction: "to-isolated", requestId, ok: true, data },
        location.origin
      )
    })
    .catch((err: unknown) => {
      window.postMessage(
        {
          channel: CHANNEL,
          direction: "to-isolated",
          requestId,
          ok: false,
          error: err instanceof Error ? err.message : "页面数据读取失败"
        },
        location.origin
      )
    })
}

getWin()[BRIDGE_MSG_KEY] = bridgeMessageHandler
window.addEventListener("message", bridgeMessageHandler)
