import {
  detectActiveDouyinFeedIdFromDom,
  extractDouyinBloggerRecord,
  extractDouyinNoteRecord,
  normalizeDouyinIdFromUrl
} from "../shared/douyin-extract"

const CHANNEL = "REDCLIPPER_BRIDGE_V1"
const MAX_CACHED_AWEMES = 120
const MAX_CACHED_USERS = 30
const FALLBACK_COOLDOWN_MS = 3000
const CIRCUIT_BREAK_MS = 60000
const WEBPACK_RETRY_COOLDOWN_MS = 5000

const ENDPOINT_VERSION: Record<string, { version_code: string; version_name: string }> = {
  "/aweme/v1/web/aweme/detail/": { version_code: "190500", version_name: "19.5.0" },
  "/aweme/v1/web/aweme/post/": { version_code: "290100", version_name: "29.1.0" }
}

interface DouyinBridgeState {
  awemes: Map<string, Record<string, unknown>>
  users: Map<string, Record<string, unknown>>
  failedFallbackIds: Set<string>
  lastActiveFetchAt: number
  circuitOpenUntil: number
  circuitReason: string
}

const cache: DouyinBridgeState = {
  awemes: new Map(),
  users: new Map(),
  failedFallbackIds: new Set(),
  lastActiveFetchAt: 0,
  circuitOpenUntil: 0,
  circuitReason: ""
}

type HostRequestFn = (
  url: string,
  params?: Record<string, unknown>,
  data?: unknown
) => Promise<Record<string, unknown>>

let hostGetFn: HostRequestFn | null = null
let hostPostFn: HostRequestFn | null = null
let lastWebpackScanAt = 0
const inflightRequests = new Map<string, Promise<Record<string, unknown> | null>>()

function getWin(): Record<string, unknown> {
  return window as unknown as Record<string, unknown>
}

function setBoundedCache(
  map: Map<string, Record<string, unknown>>,
  key: string,
  val: Record<string, unknown>,
  max: number
): void {
  if (!key) return
  if (map.has(key)) map.delete(key)
  map.set(key, val)
  while (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function mergeDefined(
  base: Record<string, unknown> | undefined,
  overlay: Record<string, unknown>
): Record<string, unknown> {
  if (!base) return { ...overlay }
  const out: Record<string, unknown> = { ...base }
  for (const [k, v] of Object.entries(overlay)) {
    if (v === undefined || v === null || v === "") continue
    if (Array.isArray(v) && v.length === 0 && Array.isArray(out[k]) && (out[k] as unknown[]).length > 0) continue
    if (
      typeof v === "object" &&
      !Array.isArray(v) &&
      typeof out[k] === "object" &&
      out[k] !== null &&
      !Array.isArray(out[k])
    ) {
      out[k] = mergeDefined(out[k] as Record<string, unknown>, v as Record<string, unknown>)
      continue
    }
    out[k] = v
  }
  return out
}

function hasVisibleDyCaptcha(): boolean {
  try {
    const captcha = document.querySelector(
      "#captcha_container, .captcha_verify_container, [class*='secsdk-captcha']"
    ) as HTMLElement | null
    if (!captcha || captcha.children.length === 0) return false
    const style = window.getComputedStyle(captcha)
    return style.display !== "none" && style.visibility !== "hidden" && captcha.getClientRects().length > 0
  } catch {
    return false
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

function isCompleteAweme(aweme: Record<string, unknown> | undefined): boolean {
  if (!aweme) return false
  const stats = (aweme.statistics || {}) as Record<string, unknown>
  return Boolean(
    (typeof aweme.desc === "string" && aweme.desc.length > 0) ||
      stats.collect_count !== undefined ||
      stats.digg_count !== undefined
  )
}

function canAttemptActiveFallback(key: string): { ok: boolean; reason?: string } {
  const now = Date.now()
  if (hasVisibleDyCaptcha()) {
    const reason = "检测到抖音验证码弹窗，请先手动完成验证后再采集"
    cache.circuitOpenUntil = now + CIRCUIT_BREAK_MS
    cache.circuitReason = reason
    return { ok: false, reason }
  }
  if (now < cache.circuitOpenUntil) {
    return { ok: false, reason: cache.circuitReason || "已触发抖音风控，请稍后再试" }
  }
  if (cache.failedFallbackIds.has(key)) return { ok: false }
  if (now - cache.lastActiveFetchAt < FALLBACK_COOLDOWN_MS) return { ok: false }
  cache.lastActiveFetchAt = now
  return { ok: true }
}

function tripFailure(key: string, riskReason?: string): void {
  cache.failedFallbackIds.add(key)
  if (cache.failedFallbackIds.size > 80) {
    const first = cache.failedFallbackIds.values().next().value
    if (first !== undefined) cache.failedFallbackIds.delete(first)
  }
  if (riskReason) {
    cache.circuitOpenUntil = Date.now() + CIRCUIT_BREAK_MS
    cache.circuitReason = riskReason
  }
}

function tryJsonParse(raw: string): Record<string, unknown> | null {
  try {
    const val = JSON.parse(raw) as unknown
    return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function ingestAweme(aweme: unknown): void {
  if (!aweme || typeof aweme !== "object") return
  const rec = aweme as Record<string, unknown>
  // Skip live rooms from feed streams so they don't get stored as normal videos
  if (Number(rec.aweme_type) === 101 || (rec.cell_room && !rec.video)) return
  const id = String(rec.aweme_id || "").trim()
  if (!id) return
  const prevAweme = cache.awemes.get(id)
  setBoundedCache(cache.awemes, id, mergeDefined(prevAweme, rec), MAX_CACHED_AWEMES)
  const author = rec.author as Record<string, unknown> | undefined
  const secUid = String(author?.sec_uid || "").trim()
  if (secUid && author && (author.follower_count !== undefined || author.total_favorited !== undefined)) {
    const prevUser = cache.users.get(secUid)
    // Never overwrite full profile metrics with a thinner author stub
    if (!prevUser || prevUser.total_favorited === undefined || author.total_favorited !== undefined) {
      setBoundedCache(cache.users, secUid, mergeDefined(prevUser, author), MAX_CACHED_USERS)
    }
  }
}

function ingestDouyinPayload(urlStr: string, payload: Record<string, unknown> | null): void {
  if (!payload) return
  let pathname = ""
  let searchParams: URLSearchParams | null = null
  try {
    const u = new URL(urlStr, location.origin)
    pathname = u.pathname
    searchParams = u.searchParams
  } catch {
    return
  }

  if (pathname === "/aweme/v1/web/aweme/detail" || pathname === "/aweme/v1/web/aweme/detail/") {
    ingestAweme(payload.aweme_detail)
    return
  }

  if (
    pathname === "/aweme/v1/web/aweme/post" ||
    pathname === "/aweme/v1/web/aweme/post/" ||
    pathname === "/aweme/v1/web/tab/feed" ||
    pathname === "/aweme/v1/web/tab/feed/" ||
    pathname === "/aweme/v1/web/follow/feed" ||
    pathname === "/aweme/v1/web/follow/feed/" ||
    pathname === "/aweme/v1/web/familiar/feed" ||
    pathname === "/aweme/v1/web/familiar/feed/" ||
    pathname === "/aweme/v1/web/module/feed" ||
    pathname === "/aweme/v1/web/module/feed/" ||
    pathname === "/aweme/v1/web/aweme/related" ||
    pathname === "/aweme/v1/web/aweme/related/" ||
    pathname === "/aweme/v1/web/mix/aweme" ||
    pathname === "/aweme/v1/web/mix/aweme/"
  ) {
    const list = Array.isArray(payload.aweme_list) ? payload.aweme_list : []
    for (const item of list) ingestAweme(item)
    const dataList = Array.isArray(payload.data) ? (payload.data as Array<Record<string, unknown>>) : []
    for (const entry of dataList) {
      if (!entry || typeof entry !== "object") continue
      ingestAweme(entry.aweme || entry.aweme_info || (entry.aweme_id ? entry : null))
    }
    const cards = Array.isArray(payload.cards) ? (payload.cards as Array<Record<string, unknown>>) : []
    for (const card of cards) {
      if (!card || typeof card !== "object") continue
      ingestAweme(card.aweme || card.aweme_info)
    }
    if (pathname.includes("/feed")) {
      window.postMessage(
        { channel: CHANNEL, direction: "to-isolated", event: "FEED_UPDATED", href: location.href },
        location.origin
      )
    }
    return
  }

  if (pathname === "/aweme/v1/web/user/profile/other" || pathname === "/aweme/v1/web/user/profile/other/") {
    const user = payload.user as Record<string, unknown> | undefined
    const secUid = String(user?.sec_uid || searchParams?.get("sec_user_id") || "").trim()
    if (secUid && user && typeof user === "object") {
      const prev = cache.users.get(secUid)
      setBoundedCache(cache.users, secUid, mergeDefined(prev, user), MAX_CACHED_USERS)
    }
    return
  }

  if (pathname === "/aweme/v1/web/user/profile/self" || pathname === "/aweme/v1/web/user/profile/self/") {
    const user = payload.user as Record<string, unknown> | undefined
    const secUid = String(user?.sec_uid || "").trim()
    if (secUid && user && typeof user === "object") {
      const prev = cache.users.get(secUid)
      setBoundedCache(cache.users, secUid, mergeDefined(prev, user), MAX_CACHED_USERS)
    }
  }
}

function checkRiskSignals(res: Response | null, json: Record<string, unknown> | null): string {
  if (res) {
    const bdturing = res.headers.get("x-vc-bdturing-parameters")
    if (bdturing) {
      return "已触发抖音平台验证，请先手动完成验证码后再试"
    }
  }
  if (!json) return ""
  if (json.whaleDecisionCustom === "black_no_login") {
    return "请先登录抖音账号后再采集"
  }
  if (json.whaleDecisionCustom) {
    return `请求已被抖音拦截（${String(json.whaleDecisionCustom)}）`
  }
  if (json.status_msg === "blocked") {
    return "抖音接口已触发限流，请稍后再试"
  }
  return ""
}

function isTargetDouyinUrl(rawUrl: string): boolean {
  if (!rawUrl) return false
  return (
    rawUrl.includes("/aweme/v1/web/aweme/detail") ||
    rawUrl.includes("/aweme/v1/web/aweme/post") ||
    rawUrl.includes("/aweme/v1/web/tab/feed") ||
    rawUrl.includes("/aweme/v1/web/follow/feed") ||
    rawUrl.includes("/aweme/v1/web/familiar/feed") ||
    rawUrl.includes("/aweme/v1/web/module/feed") ||
    rawUrl.includes("/aweme/v1/web/aweme/related") ||
    rawUrl.includes("/aweme/v1/web/mix/aweme") ||
    rawUrl.includes("/aweme/v1/web/user/profile/other") ||
    rawUrl.includes("/aweme/v1/web/user/profile/self")
  )
}

function installNetworkHooks(): void {
  const win = getWin()
  if (win.__clipdockDyHooked) return
  win.__clipdockDyHooked = true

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
        if (isTargetDouyinUrl(reqUrl)) {
          const ct = res.headers.get("content-type") || ""
          const risk = checkRiskSignals(res, null)
          if (risk) {
            cache.circuitOpenUntil = Date.now() + CIRCUIT_BREAK_MS
            cache.circuitReason = risk
          } else if (res.ok && ct.includes("application/json")) {
            void res
              .clone()
              .text()
              .then((t) => {
                const parsed = tryJsonParse(t)
                const bodyRisk = checkRiskSignals(null, parsed)
                if (bodyRisk) {
                  cache.circuitOpenUntil = Date.now() + CIRCUIT_BREAK_MS
                  cache.circuitReason = bodyRisk
                  return
                }
                ingestDouyinPayload(reqUrl, parsed)
              })
              .catch(() => {})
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
    this: XMLHttpRequest & { _cdDyUrl?: string },
    method: string,
    url: string | URL,
    ...rest: unknown[]
  ): void {
    this._cdDyUrl = String(url || "")
    return (origOpen as (...a: unknown[]) => void).apply(this, [method, url, ...rest])
  }
  XMLHttpRequest.prototype.send = function (
    this: XMLHttpRequest & { _cdDyUrl?: string },
    body?: Document | XMLHttpRequestBodyInit | null
  ): void {
    if (this._cdDyUrl && isTargetDouyinUrl(this._cdDyUrl)) {
      this.addEventListener(
        "load",
        () => {
          try {
            const bdturing = this.getResponseHeader?.("x-vc-bdturing-parameters")
            if (bdturing) {
              cache.circuitOpenUntil = Date.now() + CIRCUIT_BREAK_MS
              cache.circuitReason = "已触发抖音平台验证，请先手动完成验证码后再试"
              return
            }
            if (this.responseType === "" || this.responseType === "text") {
              const parsed = tryJsonParse(this.responseText || "")
              const bodyRisk = checkRiskSignals(null, parsed)
              if (bodyRisk) {
                cache.circuitOpenUntil = Date.now() + CIRCUIT_BREAK_MS
                cache.circuitReason = bodyRisk
                return
              }
              ingestDouyinPayload(this._cdDyUrl || "", parsed)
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

/** Locate Douyin's own signed request helpers from webpack chunks (mirrors 社媒助手 v3.7.1). */
function discoverHostRequestHelpers(): void {
  if (hostGetFn) return
  const now = Date.now()
  if (now - lastWebpackScanAt < WEBPACK_RETRY_COOLDOWN_MS) return
  lastWebpackScanAt = now
  try {
    const win = getWin()
    for (const key of Object.keys(win)) {
      if (!key.startsWith("webpackChunk")) continue
      const chunk = win[key] as { push?: (...args: unknown[]) => unknown } | undefined
      if (!chunk || typeof chunk.push !== "function") continue
      chunk.push([
        [Symbol("clipdock")],
        {},
        (req: Record<string, unknown> & ((id: string) => Record<string, unknown>)) => {
          for (const rk of Object.keys(req)) {
            const modMap = req[rk]
            if (!modMap || typeof modMap !== "object") continue
            const modKeys = Object.keys(modMap as Record<string, unknown>)
            if (!modKeys.length || !modKeys.every((k) => /^\d+$/.test(k))) continue
            for (const [mid, factory] of Object.entries(modMap as Record<string, unknown>)) {
              const src = typeof factory === "function" ? factory.toString() : ""
              if (!src.includes('document.cookie.includes("UIFID=")')) continue
              const getPat = /method\s*:\s*["']GET["']/
              const postPat = /method\s*:\s*["']POST["']/
              if (!getPat.test(src) || !postPat.test(src)) continue
              const exportsObj = req(mid)
              if (!exportsObj || typeof exportsObj !== "object") continue
              let foundGet: HostRequestFn | null = null
              let foundPost: HostRequestFn | null = null
              for (const fn of Object.values(exportsObj)) {
                if (typeof fn !== "function") continue
                const fSrc = fn.toString()
                if (!foundGet && getPat.test(fSrc)) foundGet = fn as HostRequestFn
                if (!foundPost && postPat.test(fSrc)) foundPost = fn as HostRequestFn
              }
              if (foundGet && foundPost) {
                hostGetFn = foundGet
                hostPostFn = foundPost
                return
              }
            }
          }
        }
      ])
      if (hostGetFn) break
    }
  } catch {
    // Fallback gracefully to cache / DOM
  }
}

async function hostGet(
  urlPath: string,
  params: Record<string, unknown>,
  breakerKey: string
): Promise<Record<string, unknown> | null> {
  discoverHostRequestHelpers()
  if (!hostGetFn) return null
  const ver = ENDPOINT_VERSION[urlPath]
  const mergedParams: Record<string, unknown> = {
    aid: 6383,
    channel: "channel_pc_web",
    device_platform: "webapp",
    ...(ver || {}),
    ...params
  }
  try {
    const res = await Promise.race([
      hostGetFn(urlPath, mergedParams),
      new Promise<never>((_, reject) =>
        setTimeout(() => {
          const captcha = document.getElementById("captcha_container")
          if (captcha && captcha.children.length > 0) {
            reject(new Error("已触发抖音平台验证，请先手动完成验证码后再试"))
            return
          }
          reject(new Error("请求超时"))
        }, 12000)
      )
    ])
    const risk = checkRiskSignals(null, res)
    if (risk) {
      tripFailure(breakerKey, risk)
      throw new Error(risk)
    }
    if (res && typeof res.status_code === "number" && res.status_code !== 0) {
      tripFailure(breakerKey)
      return null
    }
    return res || null
  } catch (err) {
    const msg = err instanceof Error ? err.message : ""
    if (/验证|拦截|限流|登录/.test(msg)) {
      tripFailure(breakerKey, msg)
      throw err
    }
    tripFailure(breakerKey)
    return null
  }
}

function readSelfSecUid(): string {
  const win = getWin()
  const ssr = win.SSR_RENDER_DATA as Record<string, unknown> | undefined
  const fromSsr = ((((ssr?.app as Record<string, unknown> | undefined)?.user as Record<string, unknown> | undefined)
    ?.info as Record<string, unknown> | undefined)?.secUid || "") as string
  if (fromSsr && typeof fromSsr === "string") return fromSsr.trim()

  const scriptEl = document.getElementById("RENDER_DATA")
  if (scriptEl?.textContent) {
    try {
      const decoded = decodeURIComponent(scriptEl.textContent.trim())
      const parsed = tryJsonParse(decoded)
      const sec = ((((parsed?.app as Record<string, unknown> | undefined)?.user as Record<string, unknown> | undefined)
        ?.info as Record<string, unknown> | undefined)?.secUid || "") as string
      if (sec) return String(sec).trim()
    } catch {
      // ignore malformed RENDER_DATA
    }
  }
  return ""
}

async function resolveRawAweme(
  awemeId: string,
  allowNetwork: boolean
): Promise<Record<string, unknown> | null> {
  const cached = cache.awemes.get(awemeId)
  if (cached && (!allowNetwork || isCompleteAweme(cached))) return cached
  if (!allowNetwork) return null

  const fetched = await runSingleflight(`aweme:${awemeId}`, async () => {
    const gate = canAttemptActiveFallback(`aweme:${awemeId}`)
    if (!gate.ok) {
      if (gate.reason) throw new Error(gate.reason)
      return null
    }

    const res = await hostGet("/aweme/v1/web/aweme/detail/", { aweme_id: awemeId }, `aweme:${awemeId}`)
    const detail = res?.aweme_detail as Record<string, unknown> | undefined
    if (detail && typeof detail === "object") {
      ingestAweme(detail)
      return cache.awemes.get(awemeId) || detail
    }
    return null
  })
  return fetched || cached || null
}

async function resolveRawUser(
  secUid: string,
  allowNetwork: boolean
): Promise<Record<string, unknown> | null> {
  const cached = cache.users.get(secUid)
  if (cached && cached.total_favorited !== undefined) return cached
  if (!allowNetwork) return cached || null

  const fetched = await runSingleflight(`user:${secUid}`, async () => {
    const gate = canAttemptActiveFallback(`user:${secUid}`)
    if (!gate.ok) {
      if (gate.reason) throw new Error(gate.reason)
      return null
    }

    const res = await hostGet(
      "/aweme/v1/web/user/profile/other/",
      {
        sec_user_id: secUid,
        source: "channel_pc_web",
        publish_video_strategy_type: 2,
        personal_center_strategy: 1,
        profile_other_record_enable: 1,
        land_to: 1
      },
      `user:${secUid}`
    )
    const user = res?.user as Record<string, unknown> | undefined
    if (user && typeof user === "object") {
      const merged = mergeDefined(cache.users.get(secUid), user)
      setBoundedCache(cache.users, secUid, merged, MAX_CACHED_USERS)
      return merged
    }
    return null
  })
  return fetched || cached || null
}

function scrapeFallbackAwemeFromDom(awemeId: string): Record<string, unknown> | null {
  const activeFeed = document.querySelector('[data-e2e="feed-active-video"]')
  const desc = (
    activeFeed?.querySelector('[data-e2e="video-desc"]')?.textContent ||
    document.querySelector('[data-e2e="detail-video-info"] h1, [data-e2e="video-desc"]')?.textContent ||
    ""
  ).trim()
  const nickname = (
    activeFeed?.querySelector('[data-e2e="video-author-name"], [data-e2e="feed-video-nickname"]')?.textContent ||
    document.querySelector('[data-e2e="detail-video-info"] [data-e2e="user-title"]')?.textContent ||
    ""
  ).trim()
  if (!desc && !nickname) return null
  return {
    aweme_id: awemeId,
    media_type: location.pathname.startsWith("/note/") ? 2 : 0,
    desc,
    author: { nickname },
    statistics: {}
  }
}

function scrapeFallbackUserFromDom(secUid: string): Record<string, unknown> | null {
  const root = document.querySelector('[data-e2e="user-info"]') || document.body
  const nickname = (root.querySelector("h1")?.textContent || "").trim()
  const desc = (root.querySelector('[data-e2e="user-info-desc"]')?.textContent || "").trim()
  if (!nickname) return null
  return { sec_uid: secUid, nickname, signature: desc }
}

function resolveCurrentSecUid(infoId: string, isSelf?: boolean): string {
  if (isSelf || infoId === "self") {
    return readSelfSecUid()
  }
  return infoId
}

async function handleBridgeCommand(action: string, payload: Record<string, unknown>): Promise<unknown> {
  if (action === "INSPECT_CURRENT_PAGE") {
    const urlInfo = normalizeDouyinIdFromUrl(location.href)
    const feedAwemeId = urlInfo.kind === "unknown" ? detectActiveDouyinFeedIdFromDom(document) : ""
    const info = feedAwemeId ? { kind: "note" as const, id: feedAwemeId, isSelf: false } : urlInfo
    if (info.kind === "note") {
      const raw = (await resolveRawAweme(info.id, false)) || scrapeFallbackAwemeFromDom(info.id)
      if (!raw) {
        return {
          platform: "douyin",
          kind: "note",
          id: info.id,
          url: location.href,
          title: "",
          subtitle: "点击采集按钮可读取作品详情",
          ready: false,
          error: "暂未缓存该作品数据，点击采集或刷新后重试"
        }
      }
      const note = extractDouyinNoteRecord({
        rawAweme: raw,
        awemeId: info.id,
        pageUrl: location.href
      })
      return {
        platform: "douyin",
        kind: "note",
        id: note.note_id,
        url: note.url,
        title: note.title || "无标题作品",
        subtitle: `${note["user.nickname"] || "未知作者"} · ${note.type}`,
        ready: true
      }
    }

    if (info.kind === "creator") {
      const secUid = resolveCurrentSecUid(info.id, info.isSelf)
      if (!secUid) {
        return {
          platform: "douyin",
          kind: "creator",
          id: "",
          url: location.href,
          title: "",
          subtitle: "",
          ready: false,
          error: "请先登录抖音账号后再查看个人主页"
        }
      }
      const raw = (await resolveRawUser(secUid, false)) || scrapeFallbackUserFromDom(secUid)
      if (!raw) {
        return {
          platform: "douyin",
          kind: "creator",
          id: secUid,
          url: `https://www.douyin.com/user/${secUid}`,
          title: "",
          subtitle: "点击采集按钮可读取作者档案",
          ready: false,
          error: "暂未缓存该作者数据，点击采集或刷新后重试"
        }
      }
      const blogger = extractDouyinBloggerRecord({
        rawUser: raw,
        secUid,
        pageUrl: location.href
      })
      return {
        platform: "douyin",
        kind: "creator",
        id: blogger.sec_uid || blogger.user_id,
        url: blogger.url,
        title: blogger.nickname || "未知作者",
        subtitle: `${blogger.red_id || blogger.sec_uid || ""}${blogger.fans_count !== null ? ` · ${blogger.fans_count} 粉` : ""}`,
        ready: true
      }
    }

    return {
      platform: "douyin",
      kind: "unsupported",
      id: "",
      url: location.href,
      title: document.title,
      subtitle: "请打开具体抖音作品详情或作者主页",
      ready: false
    }
  }

  if (action === "EXTRACT_NOTE") {
    const info = normalizeDouyinIdFromUrl(location.href)
    const awemeId = String(payload.noteId || info.id || detectActiveDouyinFeedIdFromDom(document) || "").trim()
    if (!awemeId || !/^\d+$/.test(awemeId)) {
      throw new Error("未识别到当前抖音作品 ID")
    }
    const raw = (await resolveRawAweme(awemeId, true)) || scrapeFallbackAwemeFromDom(awemeId)
    if (!raw) {
      throw new Error("未获取到抖音作品数据，请刷新页面或确认已登录后重试")
    }
    return extractDouyinNoteRecord({
      rawAweme: raw,
      awemeId,
      pageUrl: location.href
    })
  }

  if (action === "EXTRACT_CREATOR") {
    const info = normalizeDouyinIdFromUrl(location.href)
    const secUid = String(payload.userId || resolveCurrentSecUid(info.id, info.isSelf) || "").trim()
    if (!secUid) {
      throw new Error("未识别到当前抖音作者 sec_uid，请先登录或刷新主页")
    }
    const raw = (await resolveRawUser(secUid, true)) || scrapeFallbackUserFromDom(secUid)
    if (!raw) {
      throw new Error("未获取到抖音作者数据，请刷新主页或确认已登录后重试")
    }
    return extractDouyinBloggerRecord({
      rawUser: raw,
      secUid,
      pageUrl: location.href
    })
  }

  throw new Error(`未知桥接指令: ${action}`)
}

function installNavigationHooks(): void {
  const win = getWin()
  if (win.__clipdockDyNavHooked) return
  win.__clipdockDyNavHooked = true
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

const BRIDGE_MSG_KEY = "__clipdockDyMessageHandler"
const prevHandler = getWin()[BRIDGE_MSG_KEY] as ((event: MessageEvent) => void) | undefined
if (prevHandler) {
  window.removeEventListener("message", prevHandler)
}

const messageHandler = (event: MessageEvent) => {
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
          error: err instanceof Error ? err.message : "抖音页面数据读取失败"
        },
        location.origin
      )
    })
}

getWin()[BRIDGE_MSG_KEY] = messageHandler
window.addEventListener("message", messageHandler)
