# Privacy Policy

**Last updated:** 2026-12-20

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
   - If you enable mobile remote relay mode or sign into the official Wisle Cloud service, Wisle connects by default to the project's hosted endpoints (`relay.whaleisle.net:443`, `https://wisle.net/mobile`, and `https://wisle.net`), or you can switch to direct LAN mode or your own self-hosted server endpoint.
   - Phone pairing connects to the desktop. Explicit cloud execution (`cloud-sandbox`), session copies, and handoffs can send the selected conversation history, attachments, or workspace files to the selected server.
   - **Live Cloud Sharing (Plane A, on by default for the first verified personal account, configurable under Settings → Account):** When enabled on a signed-in desktop device, Wisle exposes local conversations, workspaces, and Whale Bots to your other signed-in devices strictly while that computer is online via an outbound Account Hub tunnel, with **zero cloud disk persistence** of conversation transcripts, workspace files, or Bot snapshots. The gateway holds only an ephemeral in-memory catalog index cleared immediately when you disable sharing or suspend the device (or after a short network-disconnect grace window). Per-directory and per-Bot **"Keep local only"** exclusions as well as real-time `.env` / `.kube` secret-file barriers are enforced locally on the source device. Turning off Live Cloud Sharing revokes live peer access immediately without affecting explicit `cloud-sandbox` assets or local files.
   - **Account Profile & Extensions Sync (Plane B, separate opt-in, off by default):** Independent from Live Cloud Sharing, enabling Account Profile Sync stores lightweight versioned documents in your verified personal Account Hub space for portable appearance/shell preferences (including custom wallpaper blobs offloaded to your personal Account Hub Drive), OS-partitioned keybindings, `$DSH_HOME/AGENTS.md` and `$DSH_HOME/skills/` (subject to a 1 MiB/file cap and secret-scanning barrier; excluding `~/.agents`, `~/.claude`, `~/.codex`, and repository-local files), allowlisted declarative plugin manifests (excluding `node_modules/`, local `file:`/`link:` plugins, and never auto-syncing elevated `plugin-capabilities.json` grants), sanitized `${ENV_VAR}` MCP definitions (excluding `mcp-oauth/*` tokens and caches), and model routing policies. Machine-specific paths, ports, local credentials, and window coordinates are automatically excluded.
   - **Sharing models when switching environments.** If you choose to share and remember a destination, Wisle copies eligible model settings and API keys to that personal cloud space or another device you own. That destination can use the keys. Later switches can sync new or changed keys. Turning off model sync for the destination stops future transfers. Delete existing copies on the receiving device or server.
   - **Model Credential Sync (separate opt-in, off by default):**
     - **Mode A (Server Envelope-Encrypted Broker):** Stores an envelope-encrypted copy (per-record DEK wrapped by server KMS/KEK with AES-256-GCM) on the selected server so synced OAuth tokens and API keys can power cloud sandboxes, centralized OAuth refresh, and on-demand desktop unseal. Locally cached unsealed API keys are sealed via OS keychain (`safeStorage`) or kept strictly in volatile RAM when keychain encryption is unavailable, and are wiped immediately on sign-out, revocation, device tombstone, or account switch. Disabling cloud sync for a credential deletes only the cloud copy (`revokeUpstream: false`).
     - **Mode B (Optional Zero-Knowledge E2EE Vault):** Encrypts BYOK credentials client-side using `scrypt` + HKDF-SHA256 + AES-256-GCM (with Recovery Key and X25519 device-to-device handoff) so the server stores only opaque ciphertext and cannot use those keys for server-side cloud sandbox execution. Derived Vault Keys are sealed locally via OS keychain (`safeStorage`) or held strictly in RAM and wiped immediately on sign-out, device tombstone, or account switch.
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
- **手机与云端**：手机配对连接桌面。显式云端执行（`cloud-sandbox`）、复制会话和接力可能将选定的会话、附件或工作区文件发送到所选的官方云或自建服务器。
  - **云端共享（平面 A，首次连接已验证的个人账号时默认开启，可在「设置 → 账号」关闭）**：开启后仅在本机在线时通过出站 Account Hub 隧道向同账号其他设备实时穿透共享对话、目录与大肥鱼，**云端零对话/文件/Bot 快照落盘**（网关仅保留随断连/休眠/关闭即销的纯内存索引）；源端本地强制执行「设为仅本地」硬排除与 `.env`/`.kube` 实时敏感文件屏障；关闭共享不影响显式 `cloud-sandbox` 资产。
  - **账号配置与扩展同步（平面 B，独立可选、默认关闭）**：与云端共享互不干扰，开启后仅向已校验的个人 Account Hub 空间同步便携外观偏好、OS 分区快捷键、`$DSH_HOME` 全局技能与 `AGENTS.md`（过密钥扫描，不触碰 `~/.agents`/`~/.claude`/`~/.codex` 与仓库内文件）、白名单插件声明式清单（不同步 `node_modules` 与高危能力授权）、`${ENV_VAR}` 脱敏 MCP 与模型路由，自动排除本机路径、端口与本地凭据。
  - **模型凭据同步（独立可选、默认关闭）**：Mode A 在所选服务器保存服务端信封加密副本（支持云沙箱、集中式 OAuth 刷新与按需解封，本机离线缓存仅通过 OS Keychain 密封或在不可用时纯内存降级，登出/吊销/切号即时擦除，取消同步不吊销上游密钥）；可选 Mode B 零知识 E2EE 保险库在客户端以 `scrypt` + HKDF-SHA256 + AES-256-GCM 加密（支持 Recovery Key 与 X25519 设备交接），服务端仅存不透明密文且不用于云沙箱执行。
  - **切换环境时提供本机模型**。选择「提供并记住」后，鲸屿会把可同步的模型配置和 API 密钥复制到所选的个人云端空间或本人的另一台设备。该目标可以使用这些密钥。再次切换到该目标时，新增或变更的密钥也可能自动同步。关闭该目标的模型同步可停止后续传输，已有副本需要在接收设备或服务器上删除。
- **其他联网功能**：插件市场、在线壁纸和 Magpie 下载按需访问对应服务。上游 DSH 在用户提交消息反馈时发送反馈和相关会话记录；使用官方 DeepSeek API 时默认附带会话日志，可在通用设置中关闭。
