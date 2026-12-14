# Privacy Policy

**Last updated:** 2026-12-12

Wisle is a local-first, open-source desktop client built on DeepSeek Harness and maintained at [`https://github.com/ChisaAlter/Wisle`](https://github.com/ChisaAlter/Wisle).

## Core principle

Wisle does **not** include advertising SDKs, behavioral analytics, or automatic crash-report telemetry uploads to the project maintainers. Crash logs are written locally on your device only. The upstream DeepSeek Harness desktop product-analytics plugin is disabled in Wisle's `dsh web` runtime mode.

## Local data storage

Local sessions use the desktop profile for settings, transcripts, and workspace metadata. You do not need a Wisle Cloud account to work locally. Your choice of model provider, plugins, and execution environment determines which data also leaves the device.

- **Desktop app data:**
  - Windows: `%APPDATA%\Deepseek-Harness-Desktop`
  - macOS: `~/Library/Application Support/Deepseek-Harness-Desktop` (local crash logs: `~/Library/Logs/Wisle/crash`)
- **Standalone launcher data:**
  - Windows: `%APPDATA%\Deepseek-Harness-Launcher`
  - macOS: `~/Library/Application Support/Deepseek-Harness-Launcher`

You can inspect, export, or delete these files at any time. Uninstalling Wisle on Windows is supported via the standard Windows uninstaller (**Settings → Apps → Installed apps → Wisle**).

## Default background network requests

To keep the desktop app up to date and avoid duplicate prompts, Wisle performs the following background checks by default:

1. **Automatic update checks and optional background downloads:**
   - The built-in Update Center automatically checks for new releases about 60 seconds after startup and every 6 hours thereafter (with a 15-minute retry on failure).
   - Release metadata and downloads are fetched from GitHub Releases (`github.com/ChisaAlter/Wisle`) or the project's CNB mirror (`cnb.cool/ayasealter/WhaleIsle`). On Simplified Chinese locales or China timezones, the CNB mirror is used by default; unless a route is explicitly locked in settings, the updater automatically falls back between GitHub and CNB on network errors.
   - Update requests send `User-Agent: Deepseek-Harness-Desktop/<version>` with no device ID or usage telemetry. If you explicitly configure `githubToken` in Wisle settings, requests to GitHub domains include `Authorization: Bearer <token>` to raise GitHub API rate limits.
   - Automatic background downloading (`autoDownloadUpdates`, enabled by default) can be turned off in Settings, and a dedicated HTTP proxy can be configured for updates.
2. **Idle GitHub star reminder check (only when local GitHub credentials exist):**
   - Enabled by default until dismissed. When the main window is focused and idle for 5 seconds, Wisle checks local GitHub credential sources in order: `config.githubToken`, `gh auth token`, `GH_TOKEN`, and `GITHUB_TOKEN`.
   - **If no local credential is present, no GitHub API request is sent.** If a credential is found, Wisle sends an authenticated `GET` request to `https://api.github.com/user/starred/ChisaAlter/Wisle` solely to avoid prompting users who have already starred the repository. A `PUT` request to star the repository is sent only if you explicitly click the star action.
   - Selecting **Snooze** defers the prompt for 5 days; selecting **Don't ask again** (`dismiss-forever`) disables this prompt and its check permanently. No token or status is ever sent to any maintainer-operated server.

## User-initiated and optional network connections

Once you configure or enable a service, it may connect in the background. For example, a paired device can reconnect without you opening its settings.

1. **AI model providers:**
   - Prompts, conversation context, tool results, and file contents included in a request are sent to the model API endpoint or subscription provider you configure (for example, DeepSeek, OpenAI / ChatGPT sign-in, or your own OpenAI-compatible / self-hosted endpoint).
2. **Mobile remote pairing and Wisle Cloud:**
   - Both features are inactive by default (`remoteEnabled: false`, signed out by default).
   - If you enable mobile remote relay mode or sign into the official Wisle Cloud service, Wisle connects by default to the project's hosted endpoints (`relay.whaleisle.net:443`, `https://whaleisle.net/mobile`, and `https://whaleisle.net`), or you can switch to direct LAN mode or your own self-hosted server endpoint.
   - Phone pairing connects to the desktop. Cloud execution, session copies, and handoffs can send conversation history, attachments, or workspace files to the selected server. Model credential sync is a separate opt-in feature that stores an encrypted copy on that server.
3. **SSH remote workspaces and IM connectors:**
   - Inactive unless configured by the user; traffic goes solely to the user-specified SSH hosts or IM platform endpoints.
4. **Built-in plugin marketplace, online wallpapers, and launcher Magpie downloads:**
   - **Plugin marketplace:** Only when browsing, refreshing, or installing plugins does Wisle fetch catalog/package metadata from `awesome-dsh-plugin.com`, `realguan.github.io`, `api.github.com` / `github.com`, and `registry.npmjs.org`.
   - **Wallpaper gallery:** Only when browsing online wallpapers in Appearance settings does Wisle query Bing (`cn.bing.com`, `bing.npanuhin.me`), Wallhaven (`wallhaven.cc`), or a user-configured catalog URL.
   - **Magpie component (launcher):** Only when you check or install Magpie does the launcher query `github.com/yetone/magpie/releases` or its CNB mirror.

5. **Third-party DSH plugins and MCP servers:**
   - Extensions can contact their own services and process inputs such as tool arguments and file contents. Check the extension’s documentation before enabling it. A local session does not make a remote tool call local.

## Bundled upstream DeepSeek Harness features

Wisle embeds the open-source upstream [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) runtime (`dsh web`), which includes two user-controlled upstream behaviors:

- **Explicit message feedback (`session-telemetry-otel`, default `FEEDBACK_ONLY`):** Sends feedback only when you explicitly click thumbs-up, thumbs-down, or submit feedback text on a message, sending the feedback and canonical session-log prefix up through that event with a locally generated random anonymous ID (`$DSH_HOME/.anonymous-user-id`) to `dsh-otel-collector.deepseeksvc.com`. This can be disabled by setting the `DSH_TELEMETRY_DISABLED` environment variable.
- **Official DeepSeek API session logging (`session-log-deepseek`):** Applies only when using the official DeepSeek API (default on, attaching `dsh_session_log`), and can be turned off in General settings.

When you connect Wisle to external services (GitHub, model providers, MCP servers, IM platforms, or cloud/self-hosted servers), your interaction is governed by those services' respective privacy policies.

## Contact

For privacy questions or reports, please open an issue at [`https://github.com/ChisaAlter/Wisle/issues`](https://github.com/ChisaAlter/Wisle/issues).

---

### 简体中文概要

Wisle 是本地优先的开源桌面客户端，不包含广告 SDK、行为统计埋点或崩溃自动上报，数据默认保存在本机（桌面端 `%APPDATA%\Deepseek-Harness-Desktop`，启动器 `%APPDATA%\Deepseek-Harness-Launcher`）。

- **默认后台网络检查**：
  1. **自动更新检查**：启动约 60 秒后及每 6 小时检查版本（简中/中国时区默认走 CNB 镜像，其他地区走 GitHub Releases，失败时可自动回退）；请求仅带版本号 `User-Agent`，仅在用户配置 `githubToken` 时向 GitHub 携带令牌；自动后台下载默认开启，可在设置中关闭。
  2. **空闲 GitHub Star 提示避重**：默认开启，窗口空闲 5 秒后按序检查 `config.githubToken`、`gh auth token`、`GH_TOKEN`、`GITHUB_TOKEN`；**无本机凭据时不联网**，有凭据时仅向 GitHub 认证 API 查询是否已点星；点「不再提示」可永久关闭，不向作者服务器发送任何数据。
- **模型与扩展**：本地会话无需登录鲸屿云。模型请求中的对话上下文、工具结果和文件内容会发给所选模型服务。第三方 DSH 插件、MCP 服务、SSH 和消息渠道也可能访问各自的服务端，启用后可在后台连接。
- **手机与云端**：手机配对连接桌面。云端执行、复制会话和接力可能将会话、附件或工作区文件发送到所选的官方云或自建服务器。模型凭据同步需单独开启，云端保存加密副本。
- **其他联网功能**：插件市场、在线壁纸和 Magpie 下载按需访问对应服务。上游 DSH 在用户提交消息反馈时发送反馈和相关会话记录；使用官方 DeepSeek API 时默认附带会话日志，可在通用设置中关闭。
