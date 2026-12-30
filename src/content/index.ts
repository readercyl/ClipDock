import { detectActiveDouyinFeedIdFromDom } from "../shared/douyin-extract"
import { getBloggerColumns, getNoteColumns, formatRecordForCopy } from "../shared/fields"
import {
  iconAlertCircle,
  iconBookmarkPlus,
  iconCheck,
  iconChevronDown,
  iconChevronLeft,
  iconChevronRight,
  iconCopy,
  iconLoader,
  iconSettings
} from "../shared/icons"
import type { BridgeResponse, ContentRequest, SaveClipResult } from "../shared/messages"
import {
  detectPlatformFromUrl,
  normalizeTargetFromUrl,
  resolvePlatformLabel,
  type PageTargetInfo
} from "../shared/platform"
import { loadPreferences } from "../shared/prefs"
import type {
  AccountScopeChoice,
  CopyFormat,
  LookupItemResult,
  NativeBridgeStatus,
  PageContextSummary,
  PlatformId,
  RecentClipItem,
  XhsBloggerRecord,
  XhsNoteRecord
} from "../shared/types"

const CHANNEL = "REDCLIPPER_BRIDGE_V1"
const HOST_ATTR = "data-redclipper-bar"
const BAR_POS_STORAGE_PREFIX = "clipdock_bar_pos:"
const BAR_EDGE_STORAGE_PREFIX = "clipdock_bar_edge:"
let syncTimer: ReturnType<typeof setTimeout> | null = null
let feedWatcherInstalled = false
let lastFeedId = ""
let lastUrl = location.href

interface SavedBarPos {
  left: number
  top: number
}

interface SavedEdgeState {
  hidden: boolean
  top?: number
}

function posStorageKey(platform: PlatformId): string {
  return `${BAR_POS_STORAGE_PREFIX}${platform}`
}

function edgeStorageKey(platform: PlatformId): string {
  return `${BAR_EDGE_STORAGE_PREFIX}${platform}`
}

async function loadSavedBarPos(platform: PlatformId): Promise<SavedBarPos | null> {
  try {
    const key = posStorageKey(platform)
    const res = await chrome.storage.local.get(key)
    const val = res?.[key] as Partial<SavedBarPos> | undefined
    if (val && typeof val.left === "number" && typeof val.top === "number" && Number.isFinite(val.left) && Number.isFinite(val.top)) {
      return { left: val.left, top: val.top }
    }
  } catch {
    // ignore storage read failures
  }
  return null
}

async function persistBarPos(platform: PlatformId, pos: SavedBarPos): Promise<void> {
  try {
    await chrome.storage.local.set({ [posStorageKey(platform)]: { left: Math.round(pos.left), top: Math.round(pos.top) } })
  } catch {
    // ignore storage write failures
  }
}

async function loadSavedEdgeState(platform: PlatformId): Promise<SavedEdgeState | null> {
  try {
    const key = edgeStorageKey(platform)
    const res = await chrome.storage.local.get(key)
    const val = res?.[key] as Partial<SavedEdgeState> | undefined
    if (val && typeof val.hidden === "boolean") {
      const top = typeof val.top === "number" && Number.isFinite(val.top) ? val.top : undefined
      return { hidden: val.hidden, ...(top !== undefined ? { top } : {}) }
    }
  } catch {
    // ignore storage read failures
  }
  return null
}

async function persistEdgeState(platform: PlatformId, state: SavedEdgeState): Promise<void> {
  try {
    const payload: SavedEdgeState = { hidden: state.hidden }
    if (typeof state.top === "number" && Number.isFinite(state.top)) {
      payload.top = Math.round(state.top)
    }
    await chrome.storage.local.set({ [edgeStorageKey(platform)]: payload })
  } catch {
    // ignore storage write failures
  }
}

function clampEdgeTop(top: number, height = 36): number {
  const maxTop = Math.max(12, window.innerHeight - height - 12)
  return Math.min(Math.max(12, top), maxTop)
}

function resolveCurrentTarget(): PageTargetInfo & { fromFeed?: boolean } {
  const info = normalizeTargetFromUrl(location.href)
  if (info.platform === "douyin" && info.kind === "unknown") {
    const feedId = detectActiveDouyinFeedIdFromDom(document)
    if (feedId) {
      return { platform: "douyin", kind: "note", id: feedId, fromFeed: true }
    }
  }
  return info
}

function clampBarPos(el: HTMLElement, left: number, top: number): SavedBarPos {
  const rect = el.getBoundingClientRect()
  const w = rect.width || 240
  const h = rect.height || 36
  const maxLeft = Math.max(8, window.innerWidth - w - 8)
  const maxTop = Math.max(8, window.innerHeight - h - 8)
  return {
    left: Math.min(Math.max(8, left), maxLeft),
    top: Math.min(Math.max(8, top), maxTop)
  }
}

interface PendingBridgeCall {
  resolve: (data: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const pendingCalls = new Map<string, PendingBridgeCall>()

window.addEventListener("message", (event: MessageEvent) => {
  if (event.source !== window || event.origin !== location.origin) return
  const msg = event.data as Record<string, unknown> | null
  if (!msg || msg.channel !== CHANNEL || msg.direction !== "to-isolated") return
  if (msg.event === "URL_CHANGE") {
    lastUrl = location.href
    scheduleSync(true)
    return
  }
  if (msg.event === "FEED_UPDATED") {
    scheduleSync(false)
    return
  }
  const requestId = String(msg.requestId || "")
  const pending = pendingCalls.get(requestId)
  if (!pending) return
  clearTimeout(pending.timer)
  pendingCalls.delete(requestId)
  if (msg.ok) {
    pending.resolve(msg.data)
  } else {
    pending.reject(new Error(String(msg.error || "页面读取失败")))
  }
})

function callMainBridge<T>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const timer = setTimeout(() => {
      pendingCalls.delete(requestId)
      reject(new Error("读取页面数据超时，请刷新后重试"))
    }, 15000)
    pendingCalls.set(requestId, {
      resolve: (data) => resolve(data as T),
      reject,
      timer
    })
    window.postMessage(
      { channel: CHANNEL, direction: "to-main", requestId, action, payload },
      location.origin
    )
  })
}

async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text)
      return
    } catch {
      // Fallback for restricted contexts
    }
  }
  const ta = document.createElement("textarea")
  ta.value = text
  ta.style.position = "fixed"
  ta.style.left = "-9999px"
  ta.style.top = "0"
  document.body.appendChild(ta)
  ta.focus()
  ta.select()
  const ok = document.execCommand("copy")
  ta.remove()
  if (!ok) throw new Error("写入剪贴板失败，请检查页面焦点")
}

async function collectCurrentNote(noteId?: string): Promise<XhsNoteRecord> {
  return callMainBridge<XhsNoteRecord>("EXTRACT_NOTE", noteId ? { noteId } : {})
}

async function collectCurrentCreator(): Promise<XhsBloggerRecord> {
  return callMainBridge<XhsBloggerRecord>("EXTRACT_CREATOR", {})
}

async function executeSaveAction(params: {
  scope?: AccountScopeChoice
  isAdSample?: boolean
  brandName?: string
}): Promise<SaveClipResult> {
  const info = resolveCurrentTarget()
  const prefs = await loadPreferences()
  const scope = params.scope || prefs.defaultScope || "auto"

  if (info.kind === "note") {
    const record = await collectCurrentNote(info.id)
    if (info.platform && !record.platform) record.platform = info.platform
    const res = (await chrome.runtime.sendMessage({
      type: "SAVE_NOTE",
      record,
      accountScope: scope,
      ...(typeof params.isAdSample === "boolean" ? { isAdSample: params.isAdSample } : {}),
      ...(typeof params.brandName === "string" ? { brandName: params.brandName } : {})
    })) as BridgeResponse<SaveClipResult>
    if (!res?.ok) {
      throw new Error(res?.installHint ? `${res.error}（${res.installHint}）` : res?.error || "入库失败")
    }
    return res.data
  }

  if (info.kind === "creator") {
    const record = await collectCurrentCreator()
    if (info.platform && !record.platform) record.platform = info.platform
    const res = (await chrome.runtime.sendMessage({
      type: "SAVE_CREATOR",
      record,
      accountScope: scope
    })) as BridgeResponse<SaveClipResult>
    if (!res?.ok) {
      throw new Error(res?.installHint ? `${res.error}（${res.installHint}）` : res?.error || "入库失败")
    }
    return res.data
  }

  throw new Error("请先打开小红书笔记／博主主页，或抖音作品／作者主页")
}

async function executeCopyAction(params: {
  format?: CopyFormat
  fieldKey?: string
}): Promise<{ kind: "note" | "creator"; label: string }> {
  const info = resolveCurrentTarget()
  const platform: PlatformId = info.platform || "xiaohongshu"
  const prefs = await loadPreferences()
  const noteCols = getNoteColumns(platform)
  const bloggerCols = getBloggerColumns(platform)

  if (info.kind === "note") {
    const record = await collectCurrentNote(info.id)
    if (params.fieldKey) {
      const col = noteCols.find((c) => c.key === params.fieldKey)
      if (!col) throw new Error("未知字段")
      const single = (record as unknown as Record<string, unknown>)[col.key]
      const text = Array.isArray(single) ? single.join(",") : String(single ?? "").trim()
      if (!text) throw new Error(`当前内容的「${col.name}」为空`)
      await copyTextToClipboard(text)
      return { kind: "note", label: col.name }
    }
    const text = formatRecordForCopy({
      record,
      columns: noteCols,
      selectedKeys: prefs.copy.noteFields,
      prefs: prefs.copy,
      formatOverride: params.format
    })
    if (!text.trim()) throw new Error("没有可复制的作品字段")
    await copyTextToClipboard(text)
    return {
      kind: "note",
      label: params.format ? params.format.toUpperCase() : platform === "douyin" ? "全部作品字段" : "全部笔记字段"
    }
  }

  if (info.kind === "creator") {
    const record = await collectCurrentCreator()
    if (params.fieldKey) {
      const col = bloggerCols.find((c) => c.key === params.fieldKey)
      if (!col) throw new Error("未知字段")
      const single = (record as unknown as Record<string, unknown>)[col.key]
      const text = Array.isArray(single) ? single.join(",") : String(single ?? "").trim()
      if (!text) throw new Error(`当前作者的「${col.name}」为空`)
      await copyTextToClipboard(text)
      return { kind: "creator", label: col.name }
    }
    const text = formatRecordForCopy({
      record,
      columns: bloggerCols,
      selectedKeys: prefs.copy.bloggerFields,
      prefs: prefs.copy,
      formatOverride: params.format
    })
    if (!text.trim()) throw new Error("没有可复制的作者字段")
    await copyTextToClipboard(text)
    return {
      kind: "creator",
      label: params.format ? params.format.toUpperCase() : platform === "douyin" ? "全部作者字段" : "全部博主字段"
    }
  }

  throw new Error("请先打开小红书笔记／博主主页，或抖音作品／作者主页")
}

const SHADOW_CSS = `
  :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif; }
  [hidden] { display: none !important; }
  .rc-wrap { position: relative; display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 4px 6px 4px 8px; border-radius: 999px; background: rgba(22,24,35,0.94); backdrop-filter: blur(12px); border: 1px solid rgba(255,255,255,0.12); box-shadow: 0 10px 28px rgba(0,0,0,0.34), 0 2px 6px rgba(0,0,0,0.20); color: #F5F5F7; font-size: 11px; line-height: 1.3; box-sizing: border-box; flex-wrap: nowrap; white-space: nowrap; }
  .rc-wrap.floating { position: fixed; top: 12px; right: 20px; z-index: 2147483640; max-width: calc(100vw - 32px); }
  .rc-wrap.floating.has-pos { right: auto; bottom: auto; }
  .rc-wrap.dragging, .rc-dock.dragging, .rc-edge-tab.dragging { user-select: none; cursor: grabbing !important; }
  .rc-grip { display: inline-flex; align-items: center; justify-content: center; width: 14px; height: 22px; margin-left: 0; color: rgba(255,255,255,0.42); cursor: grab; flex-shrink: 0; touch-action: none; border-radius: 999px; }
  .rc-grip:hover { color: #FFFFFF; background: rgba(255,255,255,0.10); }
  .rc-grip:active { cursor: grabbing; }
  .rc-edge-tab { position: fixed; right: 0; top: 72px; z-index: 2147483640; display: inline-flex; align-items: center; gap: 3px; height: 34px; padding: 0 6px 0 9px; border-radius: 999px 0 0 999px; border: 1px solid rgba(255,255,255,0.14); border-right: 0; background: rgba(22,24,35,0.94); backdrop-filter: blur(12px); color: #F5F5F7; box-shadow: -4px 8px 22px rgba(0,0,0,0.32); cursor: pointer; touch-action: none; font-family: inherit; transition: padding-right 0.15s ease, border-color 0.15s ease, background 0.15s ease; }
  .rc-edge-tab:hover { padding-right: 10px; background: #1E202E; border-color: rgba(255,36,66,0.62); }
  .rc-edge-tab:active { cursor: grabbing; }
  .rc-dock { position: fixed; top: 12px; right: 20px; z-index: 2147483640; display: flex; flex-direction: column; align-items: flex-end; gap: 6px; pointer-events: none; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif; }
  .rc-dock.has-pos { right: auto; bottom: auto; align-items: flex-start; }
  .rc-dock.has-pos.align-right { align-items: flex-end; }
  .rc-dock-bar { pointer-events: auto; display: inline-flex; align-items: center; gap: 2px; padding: 3px 4px 3px 10px; border-radius: 999px; background: rgba(22,24,35,0.94); backdrop-filter: blur(12px); color: #F5F5F7; border: 1px solid rgba(255,255,255,0.12); box-shadow: 0 10px 28px rgba(0,0,0,0.32), 0 2px 6px rgba(0,0,0,0.18); transition: border-color 0.15s, box-shadow 0.15s; }
  .rc-dock-bar:hover { border-color: rgba(255,36,66,0.45); box-shadow: 0 12px 30px rgba(0,0,0,0.38); }
  .rc-dock-pill { display: inline-flex; align-items: center; gap: 6px; padding: 4px 6px 4px 0; border: 0; border-radius: 999px; background: transparent; color: #F5F5F7; font-size: 11px; font-family: inherit; cursor: grab; touch-action: none; white-space: nowrap; }
  .rc-dock-pill:active { cursor: grabbing; }
  .rc-dock-sep { width: 1px; height: 14px; background: rgba(255,255,255,0.14); flex-shrink: 0; margin: 0 1px; }
  .rc-edge-btn { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border-radius: 999px; border: 0; background: transparent; color: rgba(255,255,255,0.82); cursor: pointer; flex-shrink: 0; padding: 0; transition: background 0.15s, color 0.15s; }
  .rc-edge-btn:hover { background: rgba(255,255,255,0.12); color: #FFFFFF; }
  .rc-dock-brand { font-weight: 700; color: #FFFFFF; letter-spacing: 0.01em; }
  .rc-dock-sub { font-size: 11px; color: #A3A8B8; }
  .rc-dock-sub.ok { color: #4ADE80; font-weight: 500; }
  .rc-dock-card { pointer-events: auto; width: 274px; background: rgba(22,24,35,0.97); backdrop-filter: blur(14px); border: 1px solid rgba(255,255,255,0.12); border-radius: 16px; box-shadow: 0 14px 36px rgba(0,0,0,0.42), 0 2px 8px rgba(0,0,0,0.24); padding: 12px 13px; color: #F5F5F7; font-size: 12px; display: none; }
  .rc-dock-card.open { display: block; }
  .rc-dock-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; font-weight: 600; color: #FFFFFF; }
  .rc-dock-hint { margin: 0 0 9px; font-size: 11px; color: #A3A8B8; line-height: 1.5; }
  .rc-dock-recent { display: flex; flex-direction: column; gap: 5px; margin-bottom: 10px; max-height: 142px; overflow-y: auto; }
  .rc-dock-item { padding: 6px 10px; border-radius: 999px; background: rgba(255,255,255,0.07); border: 1px solid rgba(255,255,255,0.08); font-size: 11px; color: #F5F5F7; text-decoration: none; display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; transition: background 0.15s, border-color 0.15s; }
  .rc-dock-item:hover { background: rgba(255,36,66,0.16); border-color: rgba(255,36,66,0.35); }
  .rc-dock-foot { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .rc-dock-foot .rc-btn { height: 26px; padding: 0 12px; border-radius: 999px; }
  .rc-left { display: flex; align-items: center; gap: 6px; min-width: 0; flex-wrap: nowrap; }
  .rc-dot { width: 7px; height: 7px; border-radius: 999px; background: #FF2442; box-shadow: 0 0 0 2px rgba(255,36,66,0.24); flex-shrink: 0; }
  .rc-lib { font-size: 11px; padding: 3px 9px; border-radius: 999px; font-weight: 500; white-space: nowrap; line-height: 1.2; }
  .rc-lib.in { background: rgba(34,197,94,0.18); color: #4ADE80; }
  .rc-lib.out { background: rgba(255,255,255,0.10); color: #C7CBD6; }
  .rc-scope-wrap { position: relative; display: inline-flex; }
  .rc-scope-btn { border: 1px solid rgba(255,255,255,0.14); background: rgba(255,255,255,0.08); color: #F5F5F7; font-size: 11px; height: 26px; padding: 0 9px; border-radius: 999px; cursor: pointer; font-weight: 500; display: inline-flex; align-items: center; gap: 3px; white-space: nowrap; transition: background 0.15s, border-color 0.15s; }
  .rc-scope-btn:hover { background: rgba(255,255,255,0.14); border-color: rgba(255,255,255,0.22); }
  .rc-scope-menu { left: 0; right: auto; min-width: 116px; }
  .rc-scope-menu button.active { background: rgba(255,36,66,0.20); color: #FF6B81; font-weight: 600; }
  .rc-actions { display: flex; align-items: center; gap: 4px; flex-wrap: nowrap; }
  .rc-btn { display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 11px; border-radius: 999px; font-size: 11px; font-weight: 500; cursor: pointer; border: 1px solid rgba(255,255,255,0.14); background: rgba(255,255,255,0.08); color: #F5F5F7; transition: background 0.15s, border-color 0.15s, opacity 0.15s; white-space: nowrap; box-sizing: border-box; font-family: inherit; }
  .rc-btn:hover { background: rgba(255,255,255,0.15); border-color: rgba(255,255,255,0.24); }
  .rc-btn:disabled { opacity: 0.55; cursor: not-allowed; }
  .rc-btn-primary { background: #FF2442; border-color: #FF2442; color: #FFFFFF; }
  .rc-btn-primary:hover { background: #E01B37; border-color: #E01B37; }
  .rc-btn-primary.rc-split-arrow { border-left: 1px solid rgba(255,255,255,0.28); }
  .rc-btn-primary.rc-split-arrow:hover { border-left-color: rgba(255,255,255,0.38); }
  .rc-split { position: relative; display: inline-flex; }
  .rc-split-main { border-radius: 999px 0 0 999px; padding: 0 9px 0 11px; }
  .rc-split-arrow { border-radius: 0 999px 999px 0; border-left: 1px solid rgba(255,255,255,0.16); padding: 0 7px 0 5px; }
  .rc-icon-btn { width: 26px; padding: 0; justify-content: center; color: rgba(255,255,255,0.82); border-radius: 999px; }
  .rc-icon-btn:hover { color: #FFFFFF; }
  .rc-menu { position: absolute; right: 0; top: calc(100% + 6px); bottom: auto; min-width: 172px; background: rgba(22,24,35,0.97); backdrop-filter: blur(14px); border: 1px solid rgba(255,255,255,0.12); border-radius: 16px; box-shadow: 0 14px 32px rgba(0,0,0,0.40); padding: 5px; z-index: 2147483645; display: none; }
  .rc-wrap.flip-up .rc-menu, .rc-wrap.flip-up .rc-status { top: auto; bottom: calc(100% + 6px); }
  .rc-wrap.align-left .rc-menu, .rc-wrap.align-left .rc-status { right: auto; left: 0; }
  .rc-menu.open { display: block; }
  .rc-menu-group { font-size: 10px; color: #8C92A4; padding: 5px 10px 3px; }
  .rc-menu button { width: 100%; text-align: left; border: 0; background: transparent; padding: 6px 10px; border-radius: 999px; font-size: 12px; color: #F5F5F7; cursor: pointer; display: flex; align-items: center; justify-content: space-between; font-family: inherit; }
  .rc-menu button:hover { background: rgba(255,255,255,0.10); }
  .rc-status { position: absolute; right: 0; top: calc(100% + 6px); width: max-content; max-width: min(320px, calc(100vw - 32px)); display: none; align-items: center; gap: 5px; font-size: 11px; padding: 5px 12px; border-radius: 999px; background: rgba(22,24,35,0.96); backdrop-filter: blur(12px); border: 1px solid rgba(255,255,255,0.12); box-shadow: 0 8px 22px rgba(0,0,0,0.34); z-index: 2147483644; color: #F5F5F7; }
  .rc-status.show { display: flex; }
  .rc-status.ok { color: #4ADE80; border-color: rgba(74,222,128,0.28); }
  .rc-status.err { color: #FF6B81; border-color: rgba(255,36,66,0.42); }
  .rc-spin { animation: rcSpin 0.8s linear infinite; }
  @keyframes rcSpin { to { transform: rotate(360deg); } }
`

function shortScopeLabel(scope: string): string {
  if (scope === "auto") return "自动"
  const clean = scope.trim()
  if (!clean) return "默认"
  return clean.length > 7 ? `${clean.slice(0, 6)}…` : clean
}

function isEventInside(event: Event, targets: Array<EventTarget | null>): boolean {
  const valid = targets.filter((t): t is EventTarget => t !== null)
  if (valid.length === 0) return false
  const path = typeof event.composedPath === "function" ? event.composedPath() : []
  for (const target of valid) {
    if (path.includes(target)) return true
    if (target instanceof Node && event.target instanceof Node && target.contains(event.target)) {
      return true
    }
  }
  return false
}

class ActionBarManager {
  private currentKey = ""
  private currentMode: "before" | "append" | "floating" | "dock" | "" = ""
  private lastPlatform: PlatformId = "xiaohongshu"
  private lastKind: "note" | "creator" | "unknown" = "unknown"
  private lastItemId = ""
  private hostEl: HTMLElement | null = null
  private shadow: ShadowRoot | null = null
  private selectedScope: AccountScopeChoice = "auto"
  private availableScopes: string[] = ["默认分组"]
  private lastBridgeConnected = false
  private lastStandaloneTotal = 0
  private libraryBadgeLoaded = false
  private scopeManual = false
  private existsInLib = false
  private dockOpen = false
  private busy = false
  private edgeHidden = false
  private edgeTop: number | null = null
  private edgeStateByPlatform = new Map<PlatformId, SavedEdgeState>()
  private savedPosByPlatform = new Map<PlatformId, SavedBarPos>()
  private outsideAbort: AbortController | null = null
  private dragAbort: AbortController | null = null
  private edgeDragAbort: AbortController | null = null
  private justDragged = false
  private edgeJustDragged = false
  private statusTimer: ReturnType<typeof setTimeout> | null = null
  private bridgeMetaLoadedAt = 0
  private lastRefreshAt = 0
  private refreshInFlight = false

  constructor() {
    void loadPreferences().then((p) => {
      if (!this.scopeManual && !this.existsInLib) {
        this.selectedScope = p.defaultScope
        this.updateScopeButtons()
      }
    })
  }

  private get isLibraryActive(): boolean {
    return this.lastBridgeConnected || this.lastStandaloneTotal > 0
  }

  public sync(): void {
    const info = resolveCurrentTarget()
    if (info.platform) this.lastPlatform = info.platform
    if (info.kind === "unknown") {
      if (!document.body) return
      const dockKey = "dock:browse"
      if (this.hostEl && this.currentKey === dockKey && this.currentMode === "dock" && this.hostEl.isConnected) {
        return
      }
      this.unmount()
      this.currentKey = dockKey
      this.currentMode = "dock"
      this.lastKind = "unknown"
      this.lastItemId = ""
      this.mountDock()
      return
    }

    const targetKey = `${info.platform || "xhs"}:${info.kind}:${info.id}`
    const anchor = this.findMountTarget(info.kind)
    if (!anchor) return

    if (
      this.hostEl &&
      this.currentKey === targetKey &&
      this.currentMode === anchor.mode &&
      this.hostEl.isConnected
    ) {
      return
    }

    this.unmount()
    this.currentKey = targetKey
    this.currentMode = anchor.mode
    this.lastKind = info.kind
    this.lastItemId = info.id
    this.scopeManual = false
    this.existsInLib = false
    this.libraryBadgeLoaded = false
    this.mount(info.kind, anchor, info.id)
  }

  public refreshCurrentState(force = false): void {
    if (!this.shadow || !this.hostEl?.isConnected) return
    const now = Date.now()
    if (!force && (this.refreshInFlight || now - this.lastRefreshAt < 4000)) return
    this.lastRefreshAt = now
    if (this.currentMode === "dock") {
      void this.refreshDockState()
    } else if (this.lastKind === "note" || this.lastKind === "creator") {
      void this.refreshSyncState(this.lastKind, this.lastItemId)
    }
  }

  public onSavedExternal(kind: "note" | "creator", _id: string, accountScope: string): void {
    if (!this.shadow || !this.currentKey.includes(`:${kind}:`)) return
    if (!this.lastBridgeConnected) this.lastStandaloneTotal = Math.max(1, this.lastStandaloneTotal)
    this.applySurfaceLayout()
    this.applyLibraryState(true, accountScope)
  }

  private applySurfaceLayout(): void {
    if (!this.shadow) return
    const libActive = this.isLibraryActive
    if (this.currentMode === "dock") {
      const sub = this.shadow.querySelector("#rc-dock-sub") as HTMLElement | null
      const hint = this.shadow.querySelector("#rc-dock-hint") as HTMLElement | null
      const recentBox = this.shadow.querySelector("#rc-dock-recent") as HTMLElement | null
      const refreshBtn = this.shadow.querySelector("#rc-dock-refresh") as HTMLElement | null
      if (!libActive) {
        if (sub) {
          sub.textContent = ""
          sub.hidden = true
        }
        if (hint) {
          hint.textContent =
            this.lastPlatform === "douyin"
              ? "打开作品或作者主页，即可一键复制或暂存。"
              : "打开笔记或博主主页，即可一键复制或暂存。"
        }
        if (recentBox) recentBox.hidden = true
        if (refreshBtn) refreshBtn.hidden = true
      } else {
        if (sub) sub.hidden = false
        if (hint) {
          hint.textContent =
            this.lastPlatform === "douyin"
              ? "点开任意作品详情或作者主页，右上角会自动显示操作条。"
              : "点开任意笔记详情或博主主页，右上角会自动显示操作条。"
        }
        if (recentBox) recentBox.hidden = false
        if (refreshBtn) refreshBtn.hidden = false
      }
      return
    }

    const badge = this.shadow.querySelector("#rc-lib-badge") as HTMLElement | null
    const scopeWrap = this.shadow.querySelector(".rc-scope-wrap") as HTMLElement | null
    const saveBtn = this.shadow.querySelector("#rc-save-btn") as HTMLButtonElement | null
    const saveText = this.shadow.querySelector("#rc-save-btn span") as HTMLElement | null
    const copyBtn = this.shadow.querySelector("#rc-copy-btn") as HTMLButtonElement | null
    const copyText = this.shadow.querySelector("#rc-copy-btn span") as HTMLElement | null
    const menuBtn = this.shadow.querySelector("#rc-menu-btn") as HTMLButtonElement | null

    if (badge) badge.hidden = !libActive || !this.libraryBadgeLoaded
    if (scopeWrap) scopeWrap.hidden = !libActive || this.availableScopes.length <= 1
    if (saveBtn) {
      saveBtn.hidden = false
      saveBtn.classList.toggle("rc-btn-primary", libActive)
    }
    if (saveText && !this.existsInLib) {
      saveText.textContent = libActive ? "入对标库" : "暂存"
    }
    copyBtn?.classList.toggle("rc-btn-primary", !libActive)
    menuBtn?.classList.toggle("rc-btn-primary", !libActive)
    if (copyText) {
      const isDy = this.lastPlatform === "douyin"
      copyText.textContent = libActive
        ? "复制"
        : this.lastKind === "creator"
          ? isDy
            ? "复制作者"
            : "复制博主"
          : isDy
            ? "复制作品"
            : "复制笔记"
    }
  }

  private renderScopeButtons(): void {
    if (!this.shadow) return
    const wrap = this.shadow.querySelector(".rc-scope-wrap") as HTMLElement | null
    const multiScope = this.availableScopes.length > 1
    if (wrap) wrap.hidden = !this.isLibraryActive || !multiScope
    const menu = this.shadow.querySelector("#rc-scope-menu") as HTMLElement | null
    if (!menu) return
    if (!multiScope) {
      menu.classList.remove("open")
      menu.innerHTML = ""
      return
    }
    menu.innerHTML = [
      `<button type="button" data-scope="auto" class="${this.selectedScope === "auto" ? "active" : ""}">自动判断</button>`,
      ...this.availableScopes.map(
        (sc) =>
          `<button type="button" data-scope="${this.escapeHtml(sc)}" class="${this.selectedScope === sc ? "active" : ""}">${this.escapeHtml(sc)}</button>`
      )
    ].join("")
    menu.querySelectorAll<HTMLButtonElement>("[data-scope]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation()
        this.scopeManual = true
        this.selectedScope = (btn.dataset.scope || "auto") as AccountScopeChoice
        this.updateScopeButtons()
        menu.classList.remove("open")
      })
    })
    this.updateScopeButtons()
  }

  private updateScopeButtons(): void {
    if (!this.shadow) return
    const label = this.shadow.querySelector("#rc-scope-label") as HTMLElement | null
    if (label) {
      label.textContent = shortScopeLabel(this.selectedScope)
    }
    this.shadow.querySelectorAll<HTMLButtonElement>("[data-scope]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.scope === this.selectedScope)
    })
  }

  private applyLibraryState(exists: boolean, accountScope?: string): void {
    if (!this.shadow) return
    this.existsInLib = exists
    this.libraryBadgeLoaded = true
    const badge = this.shadow.querySelector("#rc-lib-badge") as HTMLElement | null
    const saveBtn = this.shadow.querySelector("#rc-save-btn") as HTMLButtonElement | null
    const saveText = this.shadow.querySelector("#rc-save-btn span") as HTMLElement | null
    if (badge) {
      badge.hidden = !this.isLibraryActive
      badge.className = `rc-lib ${exists ? "in" : "out"}`
      badge.textContent = exists ? "已在库" : "未入库"
      badge.title = exists && accountScope ? `已在库 · ${accountScope}` : exists ? "已在库" : "尚未存入对标库"
    }
    if (saveText) {
      saveText.textContent = exists ? "更新对标" : "入对标库"
    }
    if (saveBtn) {
      saveBtn.title = exists ? "重新抓取并更新对标库记录" : "采集并存入本地对标库"
    }
    if (exists && !this.scopeManual && accountScope && this.availableScopes.includes(accountScope)) {
      this.selectedScope = accountScope as AccountScopeChoice
      this.updateScopeButtons()
    }
  }

  private async refreshSyncState(kind: "note" | "creator", itemId: string): Promise<void> {
    const keySnapshot = `${this.lastPlatform}:${kind}:${itemId}`
    this.refreshInFlight = true
    try {
      const needBridgeMeta = Date.now() - this.bridgeMetaLoadedAt > 60000
      if (needBridgeMeta) {
        const bridgeRes = (await chrome.runtime.sendMessage({
          type: "BRIDGE_STATUS"
        })) as BridgeResponse<NativeBridgeStatus>
        if (this.currentKey !== keySnapshot || !this.shadow) return
        if (bridgeRes?.ok) {
          this.bridgeMetaLoadedAt = Date.now()
          this.lastBridgeConnected = Boolean(bridgeRes.data.connected)
          this.lastStandaloneTotal =
            (bridgeRes.data.standaloneNotesCount ?? (bridgeRes.data.connected ? 0 : bridgeRes.data.notesCount ?? 0)) +
            (bridgeRes.data.standaloneCreatorsCount ?? (bridgeRes.data.connected ? 0 : bridgeRes.data.creatorsCount ?? 0))
          if (
            Array.isArray(bridgeRes.data.availableScopes) &&
            bridgeRes.data.availableScopes.length &&
            JSON.stringify(bridgeRes.data.availableScopes) !== JSON.stringify(this.availableScopes)
          ) {
            this.availableScopes = bridgeRes.data.availableScopes
            this.renderScopeButtons()
          }
          const cfgScope = bridgeRes.data.config?.default_scope
          if (cfgScope && !this.scopeManual && !this.existsInLib) {
            this.selectedScope = cfgScope
            this.updateScopeButtons()
          }
        }
      }

      this.applySurfaceLayout()
      if (!this.isLibraryActive) return

      const lookupUrl =
        this.lastPlatform === "douyin" && kind === "note"
          ? `https://www.douyin.com/video/${itemId}`
          : location.href
      const lookupRes = (await chrome.runtime.sendMessage({
        type: "LOOKUP_ITEM",
        kind,
        id: itemId,
        url: lookupUrl
      })) as BridgeResponse<LookupItemResult>
      if (this.currentKey !== keySnapshot || !this.shadow) return
      if (lookupRes?.ok && lookupRes.data) {
        this.applyLibraryState(lookupRes.data.exists, lookupRes.data.accountScope)
      }
    } catch {
      // Optional live status check; ignore if host unavailable
    } finally {
      this.refreshInFlight = false
    }
  }

  private async refreshDockState(): Promise<void> {
    const keySnapshot = this.currentKey
    this.refreshInFlight = true
    try {
      const bridgeRes = (await chrome.runtime.sendMessage({
        type: "BRIDGE_STATUS"
      })) as BridgeResponse<NativeBridgeStatus>
      if (this.currentKey !== keySnapshot || !this.shadow) return
      if (bridgeRes?.ok) {
        this.bridgeMetaLoadedAt = Date.now()
        this.lastBridgeConnected = Boolean(bridgeRes.data.connected)
        this.lastStandaloneTotal =
          (bridgeRes.data.standaloneNotesCount ?? (bridgeRes.data.connected ? 0 : bridgeRes.data.notesCount ?? 0)) +
          (bridgeRes.data.standaloneCreatorsCount ?? (bridgeRes.data.connected ? 0 : bridgeRes.data.creatorsCount ?? 0))
      }
      this.applySurfaceLayout()
      if (!this.isLibraryActive) return

      const sub = this.shadow.querySelector("#rc-dock-sub") as HTMLElement | null
      const recentBox = this.shadow.querySelector("#rc-dock-recent") as HTMLElement | null
      if (bridgeRes?.ok && (bridgeRes.data.connected || bridgeRes.data.standalone)) {
        if (sub) {
          const total = (bridgeRes.data.notesCount ?? 0) + (bridgeRes.data.creatorsCount ?? 0)
          sub.className = "rc-dock-sub ok"
          if (bridgeRes.data.connected) {
            sub.textContent =
              bridgeRes.data.mode === "workbench" ? `已连工作台 · ${total} 条` : `已连本地库 · ${total} 条`
          } else {
            sub.textContent = `本地暂存 · ${total} 条`
          }
        }
        if (recentBox) {
          const items = (bridgeRes.data.recent || []).slice(0, 3) as RecentClipItem[]
          recentBox.innerHTML = items.length
            ? items
                .map((it) => {
                  const safeHref = this.sanitizeHttpUrl(it.url)
                  const label = `${it.kind === "note" ? (it.platform === "douyin" ? "[抖音]" : "[笔记]") : (it.platform === "douyin" ? "[作者]" : "[博主]")} ${this.escapeHtml(it.title)} · ${this.escapeHtml(it.accountScope)}`
                  return safeHref
                    ? `<a class="rc-dock-item" href="${this.escapeHtml(safeHref)}" target="_blank" rel="noreferrer noopener">${label}</a>`
                    : `<span class="rc-dock-item">${label}</span>`
                })
                .join("")
            : '<div class="rc-dock-hint">暂无采集记录。</div>'
        }
      }
    } catch {
      // Ignore transient errors
    } finally {
      this.refreshInFlight = false
    }
  }

  private closeDockCard(): void {
    if (!this.dockOpen) return
    this.dockOpen = false
    this.shadow?.querySelector("#rc-dock-card")?.classList.remove("open")
  }

  private bindOutsideDismiss(
    rules: Array<{ getTargets: () => Array<EventTarget | null>; onOutside: () => void }>
  ): void {
    this.outsideAbort?.abort()
    const controller = new AbortController()
    this.outsideAbort = controller
    const { signal } = controller
    let pointerDownHits = rules.map(() => false)
    let resetTimer: ReturnType<typeof setTimeout> | null = null

    const clearTimer = () => {
      if (resetTimer) {
        clearTimeout(resetTimer)
        resetTimer = null
      }
    }
    signal.addEventListener("abort", clearTimer, { once: true })

    window.addEventListener(
      "pointerdown",
      (e) => {
        clearTimer()
        pointerDownHits = rules.map((rule) => {
          const inside = isEventInside(e, rule.getTargets())
          if (!inside) rule.onOutside()
          return inside
        })
      },
      { capture: true, passive: true, signal }
    )

    const scheduleReset = () => {
      clearTimer()
      resetTimer = setTimeout(() => {
        resetTimer = null
        pointerDownHits = rules.map(() => false)
      }, 100)
    }

    window.addEventListener("pointerup", scheduleReset, { capture: true, passive: true, signal })
    window.addEventListener("pointercancel", scheduleReset, { capture: true, passive: true, signal })

    window.addEventListener(
      "click",
      (e) => {
        clearTimer()
        rules.forEach((rule, idx) => {
          const wasDownInside = pointerDownHits[idx]
          pointerDownHits[idx] = false
          if (wasDownInside) return
          if (!isEventInside(e, rule.getTargets())) {
            rule.onOutside()
          }
        })
      },
      { capture: true, passive: true, signal }
    )

    window.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Escape") {
          rules.forEach((rule) => rule.onOutside())
        }
      },
      { capture: true, passive: true, signal }
    )
  }

  private applyEdgeClasses(el: HTMLElement, isDock: boolean): void {
    const rect = el.getBoundingClientRect()
    const nearBottom = window.innerHeight - rect.bottom < 220
    const nearLeft = rect.left < 180
    const nearRight = window.innerWidth - rect.right < 180
    if (isDock) {
      el.classList.toggle("align-right", nearRight && !nearLeft)
    } else {
      el.classList.toggle("flip-up", nearBottom)
      el.classList.toggle("align-left", nearLeft && !nearRight)
    }
  }

  private applySavedPosition(el: HTMLElement, pos: SavedBarPos, isDock: boolean): SavedBarPos {
    el.classList.add("has-pos")
    el.style.right = "auto"
    el.style.bottom = "auto"
    const clamped = clampBarPos(el, pos.left, pos.top)
    el.style.left = `${Math.round(clamped.left)}px`
    el.style.top = `${Math.round(clamped.top)}px`
    this.applyEdgeClasses(el, isDock)
    return clamped
  }

  private attachDraggable(
    container: HTMLElement,
    handle: HTMLElement,
    isDock: boolean
  ): void {
    this.dragAbort?.abort()
    const controller = new AbortController()
    this.dragAbort = controller
    const { signal } = controller
    const platform = this.lastPlatform
    const cachedPos = this.savedPosByPlatform.get(platform)
    if (cachedPos) {
      this.applySavedPosition(container, cachedPos, isDock)
    }

    void loadSavedBarPos(platform).then((saved) => {
      if (signal.aborted || !container.isConnected || !saved) return
      this.savedPosByPlatform.set(platform, saved)
      this.applySavedPosition(container, saved, isDock)
    })

    let dragging = false
    let moved = false
    let pointerId: number | null = null
    let startX = 0
    let startY = 0
    let origLeft = 0
    let origTop = 0

    handle.addEventListener(
      "pointerdown",
      (e: PointerEvent) => {
        if (e.button !== 0) return
        const t = e.target as HTMLElement | null
        if (!isDock && t && t.closest("button:not(.rc-grip), a, input, select, .rc-menu")) return
        dragging = true
        moved = false
        pointerId = e.pointerId
        startX = e.clientX
        startY = e.clientY
        const rect = container.getBoundingClientRect()
        origLeft = rect.left
        origTop = rect.top
        try {
          handle.setPointerCapture(e.pointerId)
        } catch {
          // ignore
        }
      },
      { signal }
    )

    handle.addEventListener(
      "pointermove",
      (e: PointerEvent) => {
        if (!dragging || e.pointerId !== pointerId) return
        const dx = e.clientX - startX
        const dy = e.clientY - startY
        if (!moved && Math.hypot(dx, dy) < 5) return
        moved = true
        container.classList.add("dragging")
        this.applySavedPosition(container, { left: origLeft + dx, top: origTop + dy }, isDock)
      },
      { signal }
    )

    const finishDrag = (e: PointerEvent) => {
      if (!dragging || e.pointerId !== pointerId) return
      dragging = false
      pointerId = null
      container.classList.remove("dragging")
      try {
        handle.releasePointerCapture(e.pointerId)
      } catch {
        // ignore
      }
      if (moved) {
        this.justDragged = true
        setTimeout(() => {
          this.justDragged = false
        }, 120)
        const rect = container.getBoundingClientRect()
        const clamped = this.applySavedPosition(container, { left: rect.left, top: rect.top }, isDock)
        this.savedPosByPlatform.set(platform, clamped)
        void persistBarPos(platform, clamped)
      }
    }

    handle.addEventListener("pointerup", finishDrag, { signal })
    handle.addEventListener("pointercancel", finishDrag, { signal })

    window.addEventListener(
      "resize",
      () => {
        if (!container.isConnected || !container.classList.contains("has-pos")) return
        const rect = container.getBoundingClientRect()
        this.applySavedPosition(container, { left: rect.left, top: rect.top }, isDock)
      },
      { passive: true, signal }
    )
  }

  private applyEdgeVisibility(mainEl: HTMLElement | null, edgeTab: HTMLElement | null): void {
    if (mainEl) mainEl.hidden = this.edgeHidden
    if (edgeTab) {
      edgeTab.hidden = !this.edgeHidden
      if (this.edgeTop !== null) {
        edgeTab.style.top = `${Math.round(clampEdgeTop(this.edgeTop))}px`
      }
    }
  }

  private bindEdgeControls(mainEl: HTMLElement | null, hideBtn: HTMLElement | null, edgeTab: HTMLElement | null): void {
    this.edgeDragAbort?.abort()
    const controller = new AbortController()
    this.edgeDragAbort = controller
    const { signal } = controller
    const platform = this.lastPlatform

    const cached = this.edgeStateByPlatform.get(platform)
    if (cached) {
      this.edgeHidden = cached.hidden
      this.edgeTop = typeof cached.top === "number" ? cached.top : this.edgeTop
    }
    this.applyEdgeVisibility(mainEl, edgeTab)

    void loadSavedEdgeState(platform).then((saved) => {
      if (signal.aborted || !edgeTab?.isConnected) return
      if (!saved) return
      this.edgeStateByPlatform.set(platform, saved)
      this.edgeHidden = saved.hidden
      if (typeof saved.top === "number") this.edgeTop = saved.top
      this.applyEdgeVisibility(mainEl, edgeTab)
    })

    hideBtn?.addEventListener(
      "click",
      (e) => {
        e.stopPropagation()
        this.closeDockCard()
        this.shadow?.querySelector("#rc-menu")?.classList.remove("open")
        this.shadow?.querySelector("#rc-scope-menu")?.classList.remove("open")
        if (mainEl && !mainEl.hidden) {
          const rect = mainEl.getBoundingClientRect()
          if (rect.top > 0 || rect.height > 0) {
            this.edgeTop = clampEdgeTop(rect.top)
          }
        }
        this.edgeHidden = true
        const next: SavedEdgeState = {
          hidden: true,
          ...(this.edgeTop !== null ? { top: this.edgeTop } : {})
        }
        this.edgeStateByPlatform.set(platform, next)
        this.applyEdgeVisibility(mainEl, edgeTab)
        void persistEdgeState(platform, next)
      },
      { signal }
    )

    if (!edgeTab) return

    let dragging = false
    let moved = false
    let pointerId: number | null = null
    let startY = 0
    let origTop = 0

    edgeTab.addEventListener(
      "pointerdown",
      (e: PointerEvent) => {
        if (e.button !== 0) return
        dragging = true
        moved = false
        pointerId = e.pointerId
        startY = e.clientY
        const rect = edgeTab.getBoundingClientRect()
        origTop = rect.top || this.edgeTop || 72
        try {
          edgeTab.setPointerCapture(e.pointerId)
        } catch {
          // ignore
        }
      },
      { signal }
    )

    edgeTab.addEventListener(
      "pointermove",
      (e: PointerEvent) => {
        if (!dragging || e.pointerId !== pointerId) return
        const dy = e.clientY - startY
        if (!moved && Math.abs(dy) < 5) return
        moved = true
        edgeTab.classList.add("dragging")
        const nextTop = clampEdgeTop(origTop + dy)
        this.edgeTop = nextTop
        edgeTab.style.top = `${Math.round(nextTop)}px`
      },
      { signal }
    )

    const finishEdgeDrag = (e: PointerEvent) => {
      if (!dragging || e.pointerId !== pointerId) return
      dragging = false
      pointerId = null
      edgeTab.classList.remove("dragging")
      try {
        edgeTab.releasePointerCapture(e.pointerId)
      } catch {
        // ignore
      }
      if (moved) {
        this.edgeJustDragged = true
        setTimeout(() => {
          this.edgeJustDragged = false
        }, 120)
        const next: SavedEdgeState = {
          hidden: this.edgeHidden,
          ...(this.edgeTop !== null ? { top: this.edgeTop } : {})
        }
        this.edgeStateByPlatform.set(platform, next)
        void persistEdgeState(platform, next)
      }
    }

    edgeTab.addEventListener("pointerup", finishEdgeDrag, { signal })
    edgeTab.addEventListener("pointercancel", finishEdgeDrag, { signal })

    edgeTab.addEventListener(
      "click",
      (e) => {
        e.stopPropagation()
        if (this.edgeJustDragged) return
        this.edgeHidden = false
        const next: SavedEdgeState = {
          hidden: false,
          ...(this.edgeTop !== null ? { top: this.edgeTop } : {})
        }
        this.edgeStateByPlatform.set(platform, next)
        this.applyEdgeVisibility(mainEl, edgeTab)
        void persistEdgeState(platform, next)
      },
      { signal }
    )

    window.addEventListener(
      "resize",
      () => {
        if (!edgeTab.isConnected || this.edgeTop === null) return
        this.edgeTop = clampEdgeTop(this.edgeTop)
        edgeTab.style.top = `${Math.round(this.edgeTop)}px`
      },
      { passive: true, signal }
    )
  }

  private mountDock(): void {
    const host = document.createElement("div")
    host.setAttribute(HOST_ATTR, "dock")
    const shadow = host.attachShadow({ mode: "open" })
    this.hostEl = host
    this.shadow = shadow
    this.dockOpen = false

    shadow.innerHTML = `
      <style>${SHADOW_CSS}</style>
      <div class="rc-dock" id="rc-dock">
        <div class="rc-dock-bar">
          <button type="button" class="rc-dock-pill" id="rc-dock-pill" title="展开 ClipDock（按住拖动位置）">
            <span class="rc-dot"></span>
            <span class="rc-dock-brand">ClipDock</span>
            <span class="rc-dock-sub" id="rc-dock-sub" hidden></span>
          </button>
          <span class="rc-dock-sep" aria-hidden="true"></span>
          <button type="button" class="rc-edge-btn" id="rc-edge-btn" title="收起到右侧边缘" aria-label="收起到右侧边缘">
            ${iconChevronRight(12)}
          </button>
        </div>
        <div class="rc-dock-card" id="rc-dock-card">
          <div class="rc-dock-head">
            <span>ClipDock</span>
            <button type="button" class="rc-btn rc-icon-btn" id="rc-dock-close" title="收起">×</button>
          </div>
          <p class="rc-dock-hint" id="rc-dock-hint">打开作品或作者主页，即可一键复制或暂存。</p>
          <div class="rc-dock-recent" id="rc-dock-recent" hidden></div>
          <div class="rc-dock-foot">
            <button type="button" class="rc-btn" id="rc-dock-refresh" hidden>刷新同步</button>
            <button type="button" class="rc-btn rc-btn-primary" id="rc-dock-opt">设置</button>
          </div>
        </div>
      </div>
      <button type="button" class="rc-edge-tab" id="rc-edge-tab" title="展开 ClipDock（可上下拖动）" aria-label="展开 ClipDock" hidden>
        <span class="rc-dot"></span>
        ${iconChevronLeft(13)}
      </button>
    `
    document.body.appendChild(host)
    const dock = shadow.querySelector("#rc-dock") as HTMLElement | null
    const pill = shadow.querySelector("#rc-dock-pill") as HTMLElement | null
    const card = shadow.querySelector("#rc-dock-card") as HTMLElement | null
    const hideBtn = shadow.querySelector("#rc-edge-btn") as HTMLElement | null
    const edgeTab = shadow.querySelector("#rc-edge-tab") as HTMLElement | null
    if (dock && pill) {
      this.attachDraggable(dock, pill, true)
    }
    this.bindEdgeControls(dock, hideBtn, edgeTab)
    pill?.addEventListener("click", (e) => {
      e.stopPropagation()
      if (this.justDragged) return
      this.dockOpen = !this.dockOpen
      card?.classList.toggle("open", this.dockOpen)
      if (this.dockOpen) this.refreshCurrentState(true)
    })
    shadow.querySelector("#rc-dock-close")?.addEventListener("click", (e) => {
      e.stopPropagation()
      this.closeDockCard()
    })
    shadow.querySelector("#rc-dock-refresh")?.addEventListener("click", (e) => {
      e.stopPropagation()
      this.refreshCurrentState(true)
    })
    shadow.querySelector("#rc-dock-opt")?.addEventListener("click", (e) => {
      e.stopPropagation()
      this.closeDockCard()
      void chrome.runtime.sendMessage({ type: "OPEN_OPTIONS" })
    })
    this.bindOutsideDismiss([
      {
        getTargets: () => [card, pill],
        onOutside: () => this.closeDockCard()
      }
    ])
    this.applySurfaceLayout()
    void this.refreshDockState()
  }

  private findMountTarget(_kind: "note" | "creator"): { el: Element; mode: "before" | "append" | "floating" } | null {
    if (!document.body) return null
    return { el: document.body, mode: "floating" }
  }

  private unmount(): void {
    this.outsideAbort?.abort()
    this.outsideAbort = null
    this.dragAbort?.abort()
    this.dragAbort = null
    this.edgeDragAbort?.abort()
    this.edgeDragAbort = null
    if (this.statusTimer) {
      clearTimeout(this.statusTimer)
      this.statusTimer = null
    }
    this.dockOpen = false
    document.querySelectorAll(`[${HOST_ATTR}]`).forEach((el) => el.remove())
    this.hostEl = null
    this.shadow = null
    this.currentKey = ""
    this.currentMode = ""
  }

  private mount(
    kind: "note" | "creator",
    anchor: { el: Element; mode: "before" | "append" | "floating" },
    itemId: string
  ): void {
    const host = document.createElement("div")
    host.setAttribute(HOST_ATTR, kind)
    host.style.margin = anchor.mode === "floating" ? "0" : "8px 0"
    const shadow = host.attachShadow({ mode: "open" })
    this.hostEl = host
    this.shadow = shadow

    const isDy = this.lastPlatform === "douyin"
    const quickFields =
      kind === "note"
        ? isDy
          ? [
              { key: "note_id", label: "复制作品ID" },
              { key: "title", label: "复制作品标题" },
              { key: "content", label: "复制作品文案" },
              { key: "user.user_id", label: "复制作者ID" },
              { key: "user.nickname", label: "复制作者昵称" }
            ]
          : [
              { key: "note_id", label: "复制笔记ID" },
              { key: "title", label: "复制笔记标题" },
              { key: "content", label: "复制笔记正文" },
              { key: "user.user_id", label: "复制博主ID" },
              { key: "user.nickname", label: "复制博主昵称" }
            ]
        : isDy
          ? [
              { key: "user_id", label: "复制作者sec_uid" },
              { key: "red_id", label: "复制抖音号" },
              { key: "nickname", label: "复制作者昵称" },
              { key: "desc", label: "复制作者简介" }
            ]
          : [
              { key: "user_id", label: "复制博主ID" },
              { key: "red_id", label: "复制小红书号" },
              { key: "nickname", label: "复制博主昵称" },
              { key: "desc", label: "复制博主简介" }
            ]

    const copyTitle =
      kind === "note"
        ? isDy
          ? "复制全部作品字段"
          : "复制全部笔记字段"
        : isDy
          ? "复制全部作者字段"
          : "复制全部博主字段"
    const badgeLabel = `ClipDock · ${resolvePlatformLabel(this.lastPlatform)} · ${kind === "note" ? (isDy ? "作品" : "笔记") : isDy ? "作者" : "博主"}`

    shadow.innerHTML = `
      <style>${SHADOW_CSS}</style>
      <div class="rc-wrap ${anchor.mode === "floating" ? "floating" : ""}" id="rc-wrap" title="${badgeLabel}">
        <div class="rc-left" id="rc-drag-handle" title="按住拖动位置">
          <span class="rc-grip" aria-label="拖动位置">
            <svg width="8" height="12" viewBox="0 0 8 12" fill="currentColor" aria-hidden="true">
              <circle cx="2" cy="2" r="1.1"/><circle cx="6" cy="2" r="1.1"/>
              <circle cx="2" cy="6" r="1.1"/><circle cx="6" cy="6" r="1.1"/>
              <circle cx="2" cy="10" r="1.1"/><circle cx="6" cy="10" r="1.1"/>
            </svg>
          </span>
          <span class="rc-dot"></span>
          <span class="rc-lib" id="rc-lib-badge" hidden></span>
          <div class="rc-scope-wrap" hidden>
            <button type="button" class="rc-scope-btn" id="rc-scope-btn" title="选择归属分组" aria-label="归属分组">
              <span id="rc-scope-label">${shortScopeLabel(this.selectedScope)}</span>
              ${iconChevronDown(11)}
            </button>
            <div class="rc-menu rc-scope-menu" id="rc-scope-menu"></div>
          </div>
        </div>
        <div class="rc-actions">
          <button type="button" class="rc-btn rc-btn-primary" id="rc-save-btn" title="采集并存入本地对标库">
            ${iconBookmarkPlus(12)}
            <span>入对标库</span>
          </button>
          <div class="rc-split">
            <button type="button" class="rc-btn rc-split-main" id="rc-copy-btn" title="${copyTitle}">
              ${iconCopy(12)}
              <span>复制</span>
            </button>
            <button type="button" class="rc-btn rc-split-arrow" id="rc-menu-btn" aria-label="更多复制选项" title="切换导出格式或复制单个字段">
              ${iconChevronDown(11)}
            </button>
            <div class="rc-menu" id="rc-menu">
              <div class="rc-menu-group">导出格式</div>
              <button type="button" data-format="default">键值对文本（默认）</button>
              <button type="button" data-format="json">JSON 格式</button>
              <button type="button" data-format="csv">CSV 表格行</button>
              <button type="button" data-format="tsv">TSV（直贴表格）</button>
              <div class="rc-menu-group">单字段快捷复制</div>
              ${quickFields.map((f) => `<button type="button" data-field="${f.key}">${f.label}</button>`).join("")}
            </div>
          </div>
          <button type="button" class="rc-btn rc-icon-btn" id="rc-opt-btn" title="打开 ClipDock 设置" aria-label="设置">
            ${iconSettings(12)}
          </button>
          <button type="button" class="rc-btn rc-icon-btn" id="rc-edge-btn" title="收起到右侧边缘" aria-label="收起到右侧边缘">
            ${iconChevronRight(12)}
          </button>
        </div>
        <div class="rc-status" id="rc-status" role="status"></div>
      </div>
      <button type="button" class="rc-edge-tab" id="rc-edge-tab" title="展开 ClipDock（可上下拖动）" aria-label="展开 ClipDock" hidden>
        <span class="rc-dot"></span>
        ${iconChevronLeft(13)}
      </button>
    `

    document.body.appendChild(host)

    const wrapEl = shadow.querySelector("#rc-wrap") as HTMLElement | null
    const hideBtn = shadow.querySelector("#rc-edge-btn") as HTMLElement | null
    const edgeTab = shadow.querySelector("#rc-edge-tab") as HTMLElement | null
    if (anchor.mode === "floating" && wrapEl) {
      this.attachDraggable(wrapEl, wrapEl, false)
    }
    this.bindEdgeControls(wrapEl, hideBtn, edgeTab)

    this.renderScopeButtons()
    this.applySurfaceLayout()
    this.bindEvents(kind)
    void this.refreshSyncState(kind, itemId)
  }

  private setStatus(msg: string, tone: "ok" | "err" | "" = ""): void {
    const el = this.shadow?.querySelector("#rc-status") as HTMLElement | null
    if (!el) return
    if (this.statusTimer) {
      clearTimeout(this.statusTimer)
      this.statusTimer = null
    }
    if (!msg) {
      el.className = "rc-status"
      el.innerHTML = ""
      return
    }
    const icon = tone === "ok" ? iconCheck(12) : tone === "err" ? iconAlertCircle(12) : iconLoader(12)
    el.className = `rc-status show ${tone}`
    el.innerHTML = `${icon}<span>${this.escapeHtml(msg)}</span>`
    if (tone) {
      this.statusTimer = setTimeout(() => {
        this.statusTimer = null
        this.setStatus("")
      }, tone === "ok" ? 2600 : 4500)
    }
  }

  private escapeHtml(s: string): string {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;")
  }

  private sanitizeHttpUrl(raw: string | undefined): string {
    const text = String(raw || "").trim()
    if (!text) return ""
    try {
      const parsed = new URL(text, location.origin)
      return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.toString() : ""
    } catch {
      return ""
    }
  }

  private setBusy(busy: boolean): void {
    this.busy = busy
    const saveBtn = this.shadow?.querySelector("#rc-save-btn") as HTMLButtonElement | null
    const copyBtn = this.shadow?.querySelector("#rc-copy-btn") as HTMLButtonElement | null
    if (saveBtn) saveBtn.disabled = busy
    if (copyBtn) copyBtn.disabled = busy
  }

  private bindEvents(kind: "note" | "creator"): void {
    if (!this.shadow) return
    const menu = this.shadow.querySelector("#rc-menu") as HTMLElement | null
    const menuBtn = this.shadow.querySelector("#rc-menu-btn") as HTMLElement | null
    const scopeMenu = this.shadow.querySelector("#rc-scope-menu") as HTMLElement | null
    const scopeBtn = this.shadow.querySelector("#rc-scope-btn") as HTMLElement | null

    scopeBtn?.addEventListener("click", (e) => {
      e.stopPropagation()
      menu?.classList.remove("open")
      scopeMenu?.classList.toggle("open")
    })

    this.shadow.querySelector("#rc-opt-btn")?.addEventListener("click", (e) => {
      e.stopPropagation()
      void chrome.runtime.sendMessage({ type: "OPEN_OPTIONS" })
    })

    this.shadow.querySelector("#rc-save-btn")?.addEventListener("click", async (e) => {
      e.stopPropagation()
      if (this.busy) return
      this.setBusy(true)
      this.setStatus(kind === "note" ? "正在采集笔记数据…" : "正在采集博主数据…")
      try {
        const saveScope = !this.scopeManual && this.existsInLib ? "auto" : this.selectedScope
        const res = await executeSaveAction({ scope: saveScope })
        const verb = res.action === "added" ? (res.storage === "browser" ? "已暂存" : "已新增入库") : "已更新"
        if (!this.lastBridgeConnected) this.lastStandaloneTotal = Math.max(1, this.lastStandaloneTotal)
        this.applySurfaceLayout()
        this.applyLibraryState(true, res.accountScope)
        this.setStatus(`${verb}（${res.storage === "browser" ? "浏览器本地" : res.accountScope}）`, "ok")
      } catch (err) {
        this.setStatus(err instanceof Error ? err.message : "采集失败", "err")
      } finally {
        this.setBusy(false)
      }
    })

    const runCopy = async (opts: { format?: CopyFormat; fieldKey?: string }) => {
      if (this.busy) return
      menu?.classList.remove("open")
      this.setBusy(true)
      this.setStatus("正在提取字段…")
      try {
        const res = await executeCopyAction(opts)
        this.setStatus(`已复制：${res.label}`, "ok")
      } catch (err) {
        this.setStatus(err instanceof Error ? err.message : "复制失败", "err")
      } finally {
        this.setBusy(false)
      }
    }

    this.shadow.querySelector("#rc-copy-btn")?.addEventListener("click", (e) => {
      e.stopPropagation()
      void runCopy({})
    })

    menuBtn?.addEventListener("click", (e) => {
      e.stopPropagation()
      scopeMenu?.classList.remove("open")
      menu?.classList.toggle("open")
    })

    this.shadow.querySelectorAll<HTMLButtonElement>("[data-format]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation()
        void runCopy({ format: btn.dataset.format as CopyFormat })
      })
    })

    this.shadow.querySelectorAll<HTMLButtonElement>("[data-field]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation()
        void runCopy({ fieldKey: btn.dataset.field })
      })
    })

    this.bindOutsideDismiss([
      {
        getTargets: () => [menu, menuBtn],
        onOutside: () => menu?.classList.remove("open")
      },
      {
        getTargets: () => [scopeMenu, scopeBtn],
        onOutside: () => scopeMenu?.classList.remove("open")
      }
    ])
  }
}

const barManager = new ActionBarManager()

function scheduleSync(immediate = false): void {
  if (immediate) {
    if (syncTimer) {
      clearTimeout(syncTimer)
      syncTimer = null
    }
    setTimeout(() => barManager.sync(), 60)
    return
  }
  if (syncTimer) return
  syncTimer = setTimeout(() => {
    syncTimer = null
    barManager.sync()
  }, 150)
}

function bindDouyinFeedWatcher(): void {
  if (feedWatcherInstalled || detectPlatformFromUrl(location.href) !== "douyin") return
  if (!document.body) return
  feedWatcherInstalled = true
  let feedTimer: ReturnType<typeof setTimeout> | null = null
  const scheduleCheck = (delay = 180) => {
    if (feedTimer) clearTimeout(feedTimer)
    feedTimer = setTimeout(() => {
      feedTimer = null
      if (document.visibilityState !== "visible") return
      const nextId = detectActiveDouyinFeedIdFromDom(document)
      if (nextId !== lastFeedId) {
        lastFeedId = nextId
        barManager.sync()
      }
    }, delay)
  }

  const mo = new MutationObserver(() => scheduleCheck(180))
  mo.observe(document.body, {
    subtree: true,
    attributes: true,
    attributeFilter: ["data-e2e", "data-e2e-vid"]
  })
  window.addEventListener("wheel", () => {
    scheduleCheck(220)
    setTimeout(() => scheduleCheck(0), 650)
  }, { passive: true })
  window.addEventListener("keyup", (e) => {
    if (["ArrowDown", "ArrowUp", "j", "k", "J", "K"].includes(e.key)) {
      scheduleCheck(200)
      setTimeout(() => scheduleCheck(0), 600)
    }
  }, { passive: true })
  // Catch initial player mount after document_idle when feed data arrives asynchronously
  setTimeout(() => scheduleCheck(0), 600)
  setTimeout(() => scheduleCheck(0), 1800)
}

function ensureBodyReadyAndSync(): void {
  if (document.body) {
    bindDouyinFeedWatcher()
    barManager.sync()
    return
  }
  const bodyObserver = new MutationObserver(() => {
    if (document.body) {
      bodyObserver.disconnect()
      bindDouyinFeedWatcher()
      scheduleSync(true)
    }
  })
  bodyObserver.observe(document.documentElement, { childList: true, subtree: false })
}

window.addEventListener("popstate", () => scheduleSync(true))
window.addEventListener("hashchange", () => scheduleSync(true))
window.addEventListener("focus", () => {
  barManager.sync()
  barManager.refreshCurrentState()
})
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    barManager.sync()
    barManager.refreshCurrentState()
  }
})
chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName !== "local") return
  if (changes.redclipper_last_sync || changes.redclipper_recent_clips) {
    barManager.refreshCurrentState(true)
  }
})
setInterval(() => {
  if (document.visibilityState === "visible" && location.href !== lastUrl) {
    lastUrl = location.href
    barManager.sync()
  }
}, 20000)

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => ensureBodyReadyAndSync(), { once: true })
} else {
  ensureBodyReadyAndSync()
}

chrome.runtime.onMessage.addListener(
  (message: ContentRequest, _sender, sendResponse: (res: unknown) => void) => {
    void (async () => {
      try {
        if (message.type === "GET_PAGE_SUMMARY") {
          const summary = await callMainBridge<PageContextSummary>("INSPECT_CURRENT_PAGE", {})
          sendResponse({ ok: true, summary })
          return
        }
        if (message.type === "COLLECT_AND_SAVE") {
          const res = await executeSaveAction({
            scope: message.accountScope,
            isAdSample: message.isAdSample,
            brandName: message.brandName
          })
          barManager.onSavedExternal(res.kind, res.id, res.accountScope)
          sendResponse({ ok: true, data: res })
          return
        }
        if (message.type === "COLLECT_AND_COPY") {
          const res = await executeCopyAction({
            format: message.format,
            fieldKey: message.fieldKey
          })
          sendResponse({ ok: true, data: res })
          return
        }
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : "页面操作失败"
        })
      }
    })()
    return true
  }
)
