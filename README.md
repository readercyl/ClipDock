# ClipDock · 小红书/抖音采集助手

在小红书（`xiaohongshu.com` / `rednote.com`）与抖音（`douyin.com`）网页端一键复制作品（20 字段）或作者（13 字段）。**不用选模式、不用装环境，加载即用**；需要存记录、导出表格、SQLite 或接 AI Agent 时再按需使用。数据全留本机，不上传第三方服务器。

> 原名 RedClipper（仓库名、CLI 命令 `redclipper`、本机桥接与扩展 ID 保持不变，老用户可平滑升级）。

## 一句话让 AI 帮你装

> 帮我安装这个开源浏览器扩展：https://github.com/readercyl/RedClipper
> 只需复制的话加 `--extension-only` 下载解压即可；需要本地库 / SQLite / CLI 再跑完整安装脚本，然后把扩展目录路径发我加载到 Chrome。

## 怎么用（按需取用，零强制）

| 需求 | 怎么做 | 是否需要 Python / 脚本 |
| --- | --- | --- |
| **只复制** | 点开笔记/博主 → 右上角直接点 **`复制笔记`** / **`复制博主`**（支持文本 / TSV / CSV / JSON） | 不需要 |
| **顺手暂存 & 导出** | 点旁边的 **`暂存`** 存在浏览器里，设置页可导出 JSON / CSV | 不需要 |
| **本地库 / SQLite / AI 联动** | 运行一次 `install.sh` / `install.ps1`，自动同步 `cases.json`、`creators.json` 与 `redclipper.db`（支持 `redclipper sql` 只读查询） | 运行一次 |

## 安装

- **最简单（免 Node / 免脚本）**：从 [GitHub Releases](https://github.com/readercyl/RedClipper/releases) 下载最新 zip 解压 → 打开 `chrome://extensions` 开启「开发者模式」→ 「加载已解压的扩展程序」选该文件夹。
- **macOS / Linux 一键安装**（仅解压扩展加 `-s -- --extension-only`）：
  ```bash
  curl -fsSL https://raw.githubusercontent.com/readercyl/RedClipper/main/scripts/install-from-release.sh | bash
  ```
- **Windows 注册本机桥接**（可选）：`powershell -ExecutionPolicy Bypass -File "<解压目录>\host\install.ps1"`
- **源码编译**：`npm install && npm test && npm run test:package`

## 核心特性

- **低风险克制采集**：作品与作者严格解耦，不连带多发请求；自带 `3s` 冷却与风控触发 `60s` 熔断（小红书 `403/406/429/461/471`；抖音验证头 / 拦截码）。
- **核心字段（共库统一槽位）**：作品 20 字段（ID、链接、类型、标题、正文、话题、赞/藏/评/转、发布/采集时间、作者ID/链接/昵称、图片数、封面、图片链接、时长、视频链接）；作者 13 字段（ID、链接、蒲公英链接〔仅小红书〕、昵称、头像、小红书号/抖音号、性别、IP、简介、粉丝、获赞与收藏/获赞、关注、采集时间）；以 `platform` 与主键前缀（`xhs:` / `dy:`、`creator:` / `dy_creator:`）隔离。
- **轻量可选进阶**：设置页 `02` 提供「直接粘贴给 AI」/「连接本地库与 Agent」提示词与 `SKILL.md` 一键复制，并可展开配置保存目录、导出与自定义分组；`03` 支持从 GitHub Releases 校验 SHA-256 在线升级。

## 权限与隐私

仅申请 `storage` / `activeTab` / `clipboardWrite` / `alarms` / `nativeMessaging`，域名白名单仅限 `xiaohongshu.com`、`rednote.com`、`douyin.com`、`api.github.com`、`github.com`。无 `<all_urls>`，无外部数据上报。

[MIT License](./LICENSE)
