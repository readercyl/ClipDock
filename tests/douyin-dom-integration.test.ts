// @vitest-environment jsdom
// @vitest-environment-options { "url": "https://www.douyin.com/?recommend=1" }
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

describe("douyin recommend feed integration", () => {
  const origPostMessage = window.postMessage.bind(window)
  const origFetch = globalThis.fetch

  beforeEach(() => {
    vi.resetModules()
    document.body.innerHTML = ""
    window.postMessage = ((message: unknown, targetOrigin?: string | WindowPostMessageOptions) => {
      const origin =
        typeof targetOrigin === "string"
          ? targetOrigin === "*"
            ? window.location.origin
            : targetOrigin
          : targetOrigin?.targetOrigin || window.location.origin
      if (origin && origin !== window.location.origin) return
      setTimeout(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: message,
            origin: window.location.origin,
            source: window
          })
        )
      }, 0)
    }) as typeof window.postMessage
  })

  afterEach(() => {
    window.postMessage = origPostMessage
    vi.stubGlobal("fetch", origFetch)
  })

  it("recognizes active video on /?recommend=1, intercepts tab/feed, and persists manual right-edge hide", async () => {
    const store: Record<string, unknown> = {}
    const lookupCalls: Array<Record<string, unknown>> = []
    ;(globalThis as unknown as Record<string, unknown>).chrome = {
      storage: {
        local: {
          get: async (key: string) => ({ [key]: store[key] }),
          set: async (patch: Record<string, unknown>) => {
            Object.assign(store, patch)
          }
        }
      },
      runtime: {
        sendMessage: async (msg: Record<string, unknown>) => {
          if (msg.type === "BRIDGE_STATUS") {
            return {
              ok: true,
              data: {
                connected: true,
                mode: "workbench",
                availableScopes: ["青城 AI"],
                notesCount: 172,
                creatorsCount: 0,
                recent: []
              }
            }
          }
          if (msg.type === "LOOKUP_ITEM") {
            lookupCalls.push(msg)
            return { ok: true, data: { exists: true, id: `dy:${String(msg.id)}`, accountScope: "青城 AI" } }
          }
          return { ok: true }
        },
        onMessage: { addListener: () => {} }
      }
    }

    const stubFetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (u.includes("/aweme/v1/web/tab/feed")) {
        return new Response(
          JSON.stringify({
            status_code: 0,
            aweme_list: [
              {
                aweme_id: "7456123456789019999",
                media_type: 0,
                desc: "来自推荐流的视频 #AI",
                duration: 42000,
                author: { sec_uid: "MS4wLjABAAAAfeedauthor", nickname: "推荐作者" },
                statistics: { digg_count: 888, collect_count: 123, comment_count: 12, share_count: 6 }
              }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      }
      return new Response("{}", { status: 404 })
    })
    vi.stubGlobal("fetch", stubFetch)

    document.body.innerHTML = `<div data-e2e="feed-active-video" data-e2e-vid="7456123456789019999"><span data-e2e="video-author-name">@推荐作者</span><div data-e2e="video-desc">来自推荐流的视频</div></div>`

    await import("../src/injected/douyin-bridge")
    await import("../src/content/index")

    await fetch("https://www.douyin.com/aweme/v1/web/tab/feed?device_platform=webapp")
    await new Promise((r) => setTimeout(r, 120))

    // Floating note capsule mounts even though URL stays /?recommend=1
    const noteHost = document.querySelector('[data-redclipper-bar="note"]')
    expect(noteHost).not.toBeNull()
    expect(lookupCalls.some((c) => c.id === "7456123456789019999" && String(c.url).includes("/video/7456123456789019999"))).toBe(true)

    // Manual edge hide persists under clipdock_bar_edge:douyin
    const wrapEl = noteHost?.shadowRoot?.querySelector("#rc-wrap") as HTMLElement | null
    const edgeBtn = noteHost?.shadowRoot?.querySelector("#rc-edge-btn") as HTMLButtonElement | null
    const edgeTab = noteHost?.shadowRoot?.querySelector("#rc-edge-tab") as HTMLButtonElement | null
    expect(wrapEl?.hidden).toBe(false)
    expect(edgeTab?.hidden).toBe(true)
    edgeBtn?.click()
    await new Promise((r) => setTimeout(r, 20))
    expect(wrapEl?.hidden).toBe(true)
    expect(edgeTab?.hidden).toBe(false)
    expect((store["clipdock_bar_edge:douyin"] as { hidden: boolean })?.hidden).toBe(true)

    // Clicking edge tab expands back and persists hidden: false
    edgeTab?.click()
    await new Promise((r) => setTimeout(r, 20))
    expect(wrapEl?.hidden).toBe(false)
    expect(edgeTab?.hidden).toBe(true)
    expect((store["clipdock_bar_edge:douyin"] as { hidden: boolean })?.hidden).toBe(false)

    // douyin-bridge INSPECT_CURRENT_PAGE & EXTRACT_NOTE read cached feed video with 0 extra fetches
    const callBridge = (action: string, payload: Record<string, unknown> = {}) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const rid = `${action}-${Math.random()}`
        const handler = (event: MessageEvent) => {
          const d = event.data as Record<string, unknown> | null
          if (d && d.channel === "REDCLIPPER_BRIDGE_V1" && d.direction === "to-isolated" && d.requestId === rid) {
            window.removeEventListener("message", handler)
            resolve(d)
          }
        }
        window.addEventListener("message", handler)
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { channel: "REDCLIPPER_BRIDGE_V1", direction: "to-main", requestId: rid, action, payload },
            origin: window.location.origin,
            source: window
          })
        )
      })

    const inspectRes = await callBridge("INSPECT_CURRENT_PAGE")
    expect(inspectRes.ok).toBe(true)
    const summary = inspectRes.data as Record<string, unknown>
    expect(summary.ready).toBe(true)
    expect(summary.id).toBe("7456123456789019999")
    expect(summary.title).toBe("来自推荐流的视频")
    expect(summary.url).toBe("https://www.douyin.com/video/7456123456789019999")

    const extractRes = await callBridge("EXTRACT_NOTE")
    expect(extractRes.ok).toBe(true)
    const note = extractRes.data as Record<string, unknown>
    expect(note.liked_count).toBe(888)
    expect(note.collected_count).toBe(123)
    expect(note.duration).toBe(42)
    expect(stubFetch).toHaveBeenCalledTimes(1)
  })

  it("filters live rooms from tab/feed and preserves fuller aweme fields during merge", async () => {
    const win = window as unknown as Record<string, unknown>
    win.__clipdockDyHooked = false
    const stubFetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (u.includes("/aweme/v1/web/aweme/detail")) {
        return new Response(
          JSON.stringify({
            status_code: 0,
            aweme_detail: {
              aweme_id: "7456123456789022222",
              media_type: 0,
              desc: "完整详情文案",
              duration: 50000,
              author: { sec_uid: "MS4wLjABAAAAmerge", nickname: "作者A" },
              statistics: { digg_count: 500, collect_count: 200, comment_count: 30, share_count: 9 },
              video: { play_addr: { url_list: ["https://v26-web.douyinvod.com/full.mp4"] } }
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      }
      if (u.includes("/aweme/v1/web/tab/feed")) {
        return new Response(
          JSON.stringify({
            status_code: 0,
            aweme_list: [
              // Live room must be skipped
              { aweme_id: "7456123456789033333", aweme_type: 101, desc: "直播间不应入缓存" },
              // Thinner entry for same aweme must not wipe out existing fuller fields
              {
                aweme_id: "7456123456789022222",
                media_type: 0,
                desc: "",
                author: { nickname: "作者A" },
                statistics: { digg_count: 505 }
              }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      }
      return new Response("{}", { status: 404 })
    })
    vi.stubGlobal("fetch", stubFetch)
    await import("../src/injected/douyin-bridge")

    await fetch("https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=7456123456789022222")
    await new Promise((r) => setTimeout(r, 20))
    await fetch("https://www.douyin.com/aweme/v1/web/tab/feed")
    await new Promise((r) => setTimeout(r, 20))

    const callBridge = (action: string, payload: Record<string, unknown> = {}) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const rid = `${action}-${Math.random()}`
        const handler = (event: MessageEvent) => {
          const d = event.data as Record<string, unknown> | null
          if (d && d.channel === "REDCLIPPER_BRIDGE_V1" && d.direction === "to-isolated" && d.requestId === rid) {
            window.removeEventListener("message", handler)
            resolve(d)
          }
        }
        window.addEventListener("message", handler)
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { channel: "REDCLIPPER_BRIDGE_V1", direction: "to-main", requestId: rid, action, payload },
            origin: window.location.origin,
            source: window
          })
        )
      })

    const mergedRes = await callBridge("EXTRACT_NOTE", { noteId: "7456123456789022222" })
    expect(mergedRes.ok).toBe(true)
    const note = mergedRes.data as Record<string, unknown>
    expect(note.content).toBe("完整详情文案")
    expect(note.collected_count).toBe(200)
    expect(note.liked_count).toBe(505)
    expect(note.video_play_url).toBe("https://v26-weba.douyinvod.com/full.mp4")

    const liveRes = await callBridge("EXTRACT_NOTE", { noteId: "7456123456789033333" })
    expect(liveRes.ok).toBe(false)
  })
})
