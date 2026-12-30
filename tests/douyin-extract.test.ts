import { describe, expect, it } from "vitest"
import {
  detectActiveDouyinFeedIdFromDom,
  extractDouyinBloggerRecord,
  extractDouyinCoverUrl,
  extractDouyinNoteRecord,
  extractDouyinTitleFromDesc,
  extractDouyinVideoPlayUrl,
  normalizeDouyinIdFromUrl
} from "../src/shared/douyin-extract"
import { getBloggerColumns, getNoteColumns } from "../src/shared/fields"
import { detectPlatformFromUrl, inferRecordPlatform, normalizeTargetFromUrl } from "../src/shared/platform"

describe("douyin URL & platform recognition", () => {
  it("recognizes video, note, modal_id, creator, and self URLs", () => {
    expect(normalizeDouyinIdFromUrl("https://www.douyin.com/video/7456123456789012345")).toEqual({
      kind: "note",
      id: "7456123456789012345"
    })
    expect(normalizeDouyinIdFromUrl("https://www.douyin.com/note/7456123456789012346")).toEqual({
      kind: "note",
      id: "7456123456789012346"
    })
    expect(normalizeDouyinIdFromUrl("https://www.douyin.com/discover?modal_id=7456123456789012347")).toEqual({
      kind: "note",
      id: "7456123456789012347"
    })
    expect(normalizeDouyinIdFromUrl("https://www.douyin.com/user/MS4wLjABAAAAxyz123456")).toEqual({
      kind: "creator",
      id: "MS4wLjABAAAAxyz123456"
    })
    expect(normalizeDouyinIdFromUrl("https://www.douyin.com/user/self")).toEqual({
      kind: "creator",
      id: "self",
      isSelf: true
    })
    expect(detectPlatformFromUrl("https://www.douyin.com/video/7456123456789012345")).toBe("douyin")
    expect(detectPlatformFromUrl("https://www.xiaohongshu.com/explore/6a9d6e5700000000250376f0")).toBe("xiaohongshu")
    expect(normalizeTargetFromUrl("https://www.douyin.com/user/MS4wLjABAAAAabc12345")).toEqual({
      platform: "douyin",
      kind: "creator",
      id: "MS4wLjABAAAAabc12345"
    })
    expect(inferRecordPlatform({ id: "dy:7456123456789012345" })).toBe("douyin")
    expect(inferRecordPlatform({ id: "dy_creator:MS4wLjABAAAA" })).toBe("douyin")
    expect(inferRecordPlatform({ id: "xhs:6a9d6e5700000000250376f0" })).toBe("xiaohongshu")
  })
})

describe("douyin record extraction", () => {
  it("extracts title from first line stripping trailing hashtags and caps length", () => {
    expect(extractDouyinTitleFromDesc("用AI十分钟搞定剪辑 #AI工具 #剪辑\n第二行正文")).toBe("用AI十分钟搞定剪辑")
    const long = "A".repeat(80)
    expect(extractDouyinTitleFromDesc(long, 60).length).toBeLessThanOrEqual(61)
  })

  it("extracts video aweme with ms->sec duration, /obj/ cover, and v26-weba rewrite", () => {
    const raw = {
      aweme_id: "7456123456789012345",
      media_type: 0,
      desc: "实测工作流 #AI #效率\n更多细节",
      create_time: 1735000000,
      duration: 65500,
      text_extra: [
        { type: 1, hashtag_name: "AI" },
        { type: 1, hashtag_name: "效率" },
        { type: 0, hashtag_name: "忽略" }
      ],
      statistics: {
        digg_count: 1200,
        collect_count: 300,
        comment_count: 45,
        share_count: 19,
        play_count: 99999
      },
      author: {
        uid: "112233",
        sec_uid: "MS4wLjABAAAAsec001",
        nickname: "抖音测试作者"
      },
      video: {
        raw_cover: {
          url_list: [
            "https://p3.douyinpic.com/img/tos-cn-p-0015/cover.webp",
            "https://p3.douyinpic.com/obj/tos-cn-p-0015/cover_obj.jpg"
          ]
        },
        play_addr: {
          url_list: ["https://v26-web.douyinvod.com/fallback.mp4"]
        },
        bit_rate: [
          {
            gear_name: "normal_720_0",
            format: "mp4",
            play_addr: {
              data_size: 1000,
              url_list: ["https://v26-webf.douyinvod.com/bad.mp4"]
            }
          },
          {
            gear_name: "normal_1080_0",
            format: "mp4",
            play_addr: {
              data_size: 5000,
              url_list: ["https://v26-web.douyinvod.com/hd1080.mp4"]
            }
          }
        ]
      }
    }

    const note = extractDouyinNoteRecord({
      rawAweme: raw,
      pageUrl: "https://www.douyin.com/video/7456123456789012345",
      collectedAt: 1735001000000
    })

    expect(note.platform).toBe("douyin")
    expect(note.url).toBe("https://www.douyin.com/video/7456123456789012345")
    expect(note.type).toBe("视频")
    expect(note.title).toBe("实测工作流")
    expect(note.content).toBe("实测工作流 #AI #效率\n更多细节")
    expect(note.tag_list).toEqual(["AI", "效率"])
    expect(note.duration).toBe(65.5)
    expect(note.liked_count).toBe(1200)
    expect(note.collected_count).toBe(300)
    expect(note.comment_count).toBe(45)
    expect(note.share_count).toBe(19)
    expect(note.create_time).toBe(1735000000000)
    expect(note["user.user_id"]).toBe("MS4wLjABAAAAsec001")
    expect(note["user.url"]).toBe("https://www.douyin.com/user/MS4wLjABAAAAsec001")
    expect(note.note_cover).toContain("/obj/")
    expect(note.video_play_url).toBe("https://v26-weba.douyinvod.com/hd1080.mp4")
  })

  it("handles media_type 2 (/note/) vs 42 (/video/ still classified as 图文)", () => {
    const img2 = extractDouyinNoteRecord({
      rawAweme: {
        aweme_id: "7456123456789012346",
        media_type: 2,
        desc: "图文笔记",
        images: [
          { url_list: ["https://p3.douyinpic.com/a.webp", "https://p3.douyinpic.com/a.jpeg"] },
          { url_list: ["https://p3.douyinpic.com/b.jpeg"] }
        ]
      },
      pageUrl: "https://www.douyin.com/note/7456123456789012346"
    })
    expect(img2.type).toBe("图文")
    expect(img2.url).toBe("https://www.douyin.com/note/7456123456789012346")
    expect(img2.image_count).toBe(2)
    expect(img2.note_cover).toBe("https://p3.douyinpic.com/a.jpeg")

    const img42 = extractDouyinNoteRecord({
      rawAweme: {
        aweme_id: "7456123456789012347",
        media_type: 42,
        desc: "42类型图文",
        images: [{ url_list: ["https://p3.douyinpic.com/c.jpeg"] }]
      },
      pageUrl: "https://www.douyin.com/video/7456123456789012347"
    })
    expect(img42.type).toBe("图文")
    expect(img42.url).toBe("https://www.douyin.com/video/7456123456789012347")
    expect(extractDouyinCoverUrl({ images: [{ url_list: ["https://p3.douyinpic.com/c.jpeg"] }] }, true)).toBe(
      "https://p3.douyinpic.com/c.jpeg"
    )
    expect(extractDouyinVideoPlayUrl({ play_addr: { url_list: ["https://v26-webf.douyinvod.com/drop.mp4"] } })).toBe("")
  })

  it("extracts creator with reversed gender codes and sec_uid as user_id", () => {
    const male = extractDouyinBloggerRecord({
      rawUser: {
        uid: "998877",
        sec_uid: "MS4wLjABAAAAcreator01",
        unique_id: "dy_handle_1",
        nickname: "张三",
        gender: 1,
        ip_location: "IP属地：北京",
        signature: "分享 AI 工具",
        mplatform_followers_count: 25000,
        total_favorited: 180000,
        following_count: 120,
        aweme_count: 88,
        avatar_larger: { url_list: ["https://p3.douyinpic.com/avatar.jpg"] }
      },
      pageUrl: "https://www.douyin.com/user/MS4wLjABAAAAcreator01"
    })

    expect(male.platform).toBe("douyin")
    expect(male.user_id).toBe("MS4wLjABAAAAcreator01")
    expect(male.sec_uid).toBe("MS4wLjABAAAAcreator01")
    expect(male.douyin_uid).toBe("998877")
    expect(male.red_id).toBe("dy_handle_1")
    expect(male.gender).toBe("男")
    expect(male.ip_location).toBe("北京")
    expect(male.pgy_url).toBe("")
    expect(male.fans_count).toBe(25000)
    expect(male.interaction_count).toBe(180000)
    expect(male.follows_count).toBe(120)
    expect(male.note_count).toBe(88)

    const female = extractDouyinBloggerRecord({
      rawUser: { sec_uid: "MS4wLjABAAAAcreator02", nickname: "李四", gender: 2 },
      pageUrl: "https://www.douyin.com/user/MS4wLjABAAAAcreator02"
    })
    expect(female.gender).toBe("女")

    const dyCols = getBloggerColumns("douyin")
    expect(dyCols.some((c) => c.key === "pgy_url")).toBe(false)
    expect(dyCols.find((c) => c.key === "red_id")?.name).toBe("抖音号")
    expect(dyCols.find((c) => c.key === "interaction_count")?.name).toBe("获赞")
    expect(getNoteColumns("douyin").find((c) => c.key === "note_id")?.name).toBe("作品ID")
  })
})

describe("detectActiveDouyinFeedIdFromDom", () => {
  it("reads data-e2e-vid from active feed container and ignores non-active links", () => {
    const fakeDoc = {
      querySelector: (sel: string) => {
        if (sel === '[data-e2e="feed-active-video"]') {
          return {
            getAttribute: (name: string) => (name === "data-e2e-vid" ? "7456123456789018888" : null),
            querySelector: () => null
          }
        }
        return null
      },
      querySelectorAll: () => []
    } as unknown as Document
    expect(detectActiveDouyinFeedIdFromDom(fakeDoc)).toBe("7456123456789018888")

    const linkDoc = {
      querySelector: (sel: string) => {
        if (sel === '[data-e2e="feed-active-video"]') {
          return {
            getAttribute: () => null,
            querySelector: (inner: string) =>
              inner.includes("a[href")
                ? { getAttribute: () => "/video/7456123456789017777" }
                : null
          }
        }
        return null
      },
      querySelectorAll: () => []
    } as unknown as Document
    expect(detectActiveDouyinFeedIdFromDom(linkDoc)).toBe("7456123456789017777")

    const emptyDoc = {
      querySelector: () => null,
      querySelectorAll: () => []
    } as unknown as Document
    expect(detectActiveDouyinFeedIdFromDom(emptyDoc)).toBe("")
  })
})
