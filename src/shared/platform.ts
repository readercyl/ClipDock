import { normalizeDouyinIdFromUrl } from "./douyin-extract"
import type { PlatformId } from "./types"
import { normalizeXhsIdFromUrl } from "./xhs-extract"

export interface PageTargetInfo {
  platform: PlatformId | null
  kind: "note" | "creator" | "unknown"
  id: string
  isSelf?: boolean
}

export function detectPlatformFromUrl(urlStr: string): PlatformId | null {
  try {
    const host = new URL(urlStr).hostname.toLowerCase()
    if (host === "www.xiaohongshu.com" || host === "xiaohongshu.com" || host === "www.rednote.com" || host === "rednote.com") {
      return "xiaohongshu"
    }
    if (host === "www.douyin.com" || host === "douyin.com") {
      return "douyin"
    }
  } catch {
    return null
  }
  return null
}

export function normalizeTargetFromUrl(urlStr: string): PageTargetInfo {
  const platform = detectPlatformFromUrl(urlStr)
  if (platform === "douyin") {
    const info = normalizeDouyinIdFromUrl(urlStr)
    return { platform: "douyin", kind: info.kind, id: info.id, ...(info.isSelf ? { isSelf: true } : {}) }
  }
  if (platform === "xiaohongshu") {
    const info = normalizeXhsIdFromUrl(urlStr)
    return { platform: "xiaohongshu", kind: info.kind, id: info.id }
  }
  return { platform: null, kind: "unknown", id: "" }
}

export function resolvePlatformLabel(platform?: string): string {
  return platform === "douyin" ? "抖音" : "小红书"
}

export function inferRecordPlatform(input: {
  platform?: string
  id?: string
  url?: string
  profile_url?: string
}): PlatformId {
  const raw = String(input.platform || "").trim().toLowerCase()
  if (raw === "douyin" || raw === "抖音" || raw === "dy") return "douyin"
  if (raw === "xiaohongshu" || raw === "小红书" || raw === "xhs") return "xiaohongshu"
  const id = String(input.id || "").trim()
  if (id.startsWith("dy:") || id.startsWith("dy_creator:")) return "douyin"
  const u = String(input.url || input.profile_url || "").trim()
  if (u && /douyin\.com/i.test(u)) return "douyin"
  return "xiaohongshu"
}
