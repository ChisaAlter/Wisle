<div align="center">

<img src="assets/icon.png" width="84" height="84" alt="Wisle" />

# Wisle

<p>
  An open-source community desktop client built on <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness (DSH)</a><br />
  Use compatible DSH plugins and skills, edit files, review Git diffs, and delegate work to Whale Bots in one window.
</p>

<p>
  <strong>English</strong> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="#download">Download</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#run-from-source">Run from source</a> ·
  <a href="https://github.com/ChisaAlter/Wisle/releases/latest">Release notes</a> ·
  <a href="https://github.com/ChisaAlter/Wisle/issues">Issues</a>
</p>

<p>
  <a href="https://github.com/ChisaAlter/Wisle/releases/latest"><img src="https://img.shields.io/github/v/release/ChisaAlter/Wisle?style=flat-square&color=4176E6&label=Release" alt="Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/ChisaAlter/Wisle?style=flat-square&color=64748B&label=License" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/Windows-x64-0A66C2?style=flat-square" alt="Windows x64" />
  <img src="https://img.shields.io/badge/macOS-Apple%20Silicon-1F2937?style=flat-square" alt="macOS Apple Silicon" />
  <img src="https://img.shields.io/badge/Android-8.0%2B-22C55E?style=flat-square" alt="Android 8.0+" />
</p>

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/v0.3.17/en/hero-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/images/v0.3.17/en/hero-light.png" />
  <img src="docs/images/v0.3.17/en/hero-light.png" width="100%" alt="Wisle 0.3.17 workbench showing Whale Bots, workspaces, syntax-highlighted conversation, and live Git diff panel" />
</picture>

<p>
  <sub>Community maintained, not an official DeepSeek product. Local work does not require a Wisle Cloud account.</sub>
</p>

</div>

---

## Features

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>All-in-one code workbench</strong><br />
      Browse and edit workspace files, inspect live Git diffs, switch branches, and commit right beside the conversation. Includes an integrated terminal drawer, floating Whale UI previews, and SSH remote workspaces.
    </td>
    <td width="50%" valign="top">
      <strong>DSH plugins and skills</strong><br />
      Browse, install, and update community plugins in Settings → Marketplace. The launcher can import skills, MCP server configurations, and selected settings from an existing DSH setup and reinstall selected plugins from supported sources.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>Whale Bots and Agent Teams</strong><br />
      Create long-running teammates with their own conversations, memory, and workspaces. Collaborate in group chats, connect messaging channels, or enable external agents through ACP.
    </td>
    <td width="50%" valign="top">
      <strong>Model selection and subscription sign-in</strong><br />
      Use your ChatGPT subscription, DeepSeek account, or custom API. Configure a vision model and switch models or reasoning effort from the composer.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>Themes and approval popups</strong><br />
      Choose light and dark themes, wallpapers, and glass effects. When Wisle is minimized, review requests in a popup that keeps focus on your current window, or return to the original conversation.
    </td>
    <td width="50%" valign="top">
      <strong>Launcher, Wisle Cloud, and mobile access</strong><br />
      The launcher manages versions, delta updates, download sources, and Magpie. Connect your phone over LAN or WebRTC. For cloud collaboration, choose the hosted service or a self-hosted server.
    </td>
  </tr>
</table>

---

## Screenshots

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/v0.3.17/en/showcase-project.png" width="100%" alt="Wisle 0.3.17 Project workbench showing frosted top pills, two-column layout, and the Threads / Library / Memory drawer" /><br />
      <strong>Project team workbench (v0.3.17 screenshot)</strong><br />
      <sub>Earlier Project view. Open the linked teammate’s Home tab to read past records and continue unfinished tasks.</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/v0.3.17/en/showcase-bots.png" width="100%" alt="Wisle 0.3.17 Whale Bots workbench showing resident teammates in the sidebar and Home / Connectors / Chats / Files panel" /><br />
      <strong>Whale Bots teammates</strong><br />
      <sub>Resident teammates with dedicated home chats, long-term memory, scheduled look-arounds, and connectors.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/v0.3.17/en/showcase-models.png" width="100%" alt="Wisle 0.3.17 redesigned Models settings page with ChatGPT subscription sign-in, DeepSeek Account, API providers, and Vision model" /><br />
      <strong>Redesigned Models settings</strong><br />
      <sub>Sign in with ChatGPT subscription credits, configure DeepSeek or custom API providers, and pick a vision model.</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/v0.3.17/en/showcase-approval.png" width="100%" alt="Wisle 0.3.17 minimized approval popup in light and dark themes with taskbar and tray badges" /><br />
      <strong>Minimized approval popup and badges</strong><br />
      <sub>Approve, deny, or review plans without stealing focus, with queue paging and one-click session jump.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/v0.3.17/en/showcase-appearance.png" width="100%" alt="Wisle 0.3.17 Appearance settings showing minimal mode, color schemes, and paired DeepSeek, Codex, Claude, and Midnight themes" /><br />
      <strong>Themes and native window materials</strong><br />
      <sub>Paired light and dark themes, wallpaper gallery, 40% default glass opacity, and Windows 11 acrylic.</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/v0.3.17/en/showcase-ecosystem.png" width="100%" alt="Wisle 0.3.17 desktop launcher and mobile remote QR connection screen" /><br />
      <strong>Wisle Launcher and mobile remote</strong><br />
      <sub>Manage versions, GitHub / CNB routes, and Magpie from the launcher; pair your phone with one scan.</sub>
    </td>
  </tr>
</table>

---

## Download

| Platform | Version | GitHub Releases | CNB mirror |
| --- | --- | --- | --- |
| **Windows 10 / 11** (x64) | Latest stable | [GitHub Releases](https://github.com/ChisaAlter/Wisle/releases/latest) | [CNB](https://cnb.cool/ayasealter/WhaleIsle/-/releases/latest) |
| **macOS 14+** (Apple Silicon) | Latest stable | [GitHub Releases](https://github.com/ChisaAlter/Wisle/releases/latest) | [CNB](https://cnb.cool/ayasealter/WhaleIsle/-/releases/latest) |
| **Android 8.0+** (separate release) | `v0.3.11` | [Whale-Isle-0.3.11-android.apk](https://github.com/ChisaAlter/Wisle/releases/download/android-v0.3.11/Whale-Isle-0.3.11-android.apk) | [CNB](https://cnb.cool/ayasealter/WhaleIsle/-/releases/download/android-v0.3.11/Whale-Isle-0.3.11-android.apk) |

> [!NOTE]
> Desktop links above always open the latest published release page on GitHub and CNB (`Wisle-Setup-<version>.exe` and `Wisle-<version>-mac-arm64.dmg`). Verify downloads against `SHA512SUMS.txt` and GitHub artifact attestations on that page; signing details are in [CODE_SIGNING_POLICY.md](CODE_SIGNING_POLICY.md) and each release's notes. On first launch on macOS, right-click the app and choose Open. Native window acrylic requires Windows 11 22H2 or later.

### Quick start

1. Install and open Wisle. If you already use DSH, you can start with **Import** in the full desktop launcher.
2. Open **Settings → Models** to sign in with ChatGPT or configure your API provider. Model usage is billed by your chosen provider.
3. Choose a workspace, check the model next to the composer and ask, “Summarize this project’s folder structure without editing any files.” The model you choose also becomes the default for new chats.
4. To pair a phone, open **Remote** from the account menu at the bottom left, or go to **Settings → Remote → Pair phone**. Start pairing, then scan with the app to link the device or with your camera to open the web client.

---

## Shortcuts and FAQ

<details>
<summary><strong>Common shortcuts</strong></summary>

| Shortcut | Action |
| --- | --- |
| `Ctrl+N` / `Cmd+N` | New session |
| `Ctrl+\` / `Cmd+\` | Toggle right workbench sidebar |
| `` Ctrl+` `` / `` Cmd+` `` | Toggle bottom terminal drawer |
| `Ctrl+,` / `Cmd+,` | Open settings |
| `Esc` | Close dialog or snooze the approval popup without rejecting |

</details>

<details>
<summary><strong>Frequently asked questions</strong></summary>

- **Does Wisle cost money?**
  The desktop client is free and open source under the MIT license. Model providers and cloud services may charge for usage according to your plan.
- **Where is my data stored, and do upgrades keep it?**
  Wisle uses its own [local data directory](PRIVACY.md#local-data-storage), separate from the upstream `~/.dsh` directory. In-place upgrades from Whale Isle retain your data. Wisle saves a verified snapshot beside the teammate database before upgrading its schema.

  When importing from DSH, choose sessions, attachments, skills, MCP servers, and Web or legacy model and theme settings separately. The importer keeps existing items by default and moves only keys referenced by the selected models. Account sessions and workspace files stay behind. Attachments merge as a directory, including those of unselected sessions.
- **Will my unsent images survive a reload or restart?**
  In a regular desktop chat, reloading the same window restores the draft once all uploads finish. After a full restart, reopen the chat with the same local profile and DSH server address. Wisle restores a set of uploaded images. If the set included other files, add all the attachments again.

  If an image cannot be read, keep typing. Choose **Retry** to fetch it again or **Remove this image** to keep the others. You decide when to send the recovered draft.
- **Can I keep using my DSH plugins?**
  Compare the [DSH version used by Wisle](vendor/harness-upstream.json) with the versions and environments your plugin supports. Wisle runs `dsh web`, so a terminal-only plugin may have no desktop entry point. SSH workspaces and some other features are already bundled.

  **Plugins → Discover** uses the DSH catalog. **Settings → Marketplace** uses a separate community catalog. Manage installed plugins in **Settings → Plugins → Open Plugins**. **Refresh desktop manifest** refreshes integration declarations only. Choose **Restart DSH** to load code changes.

  The launcher reinstalls selected packages, keeps installed versions by default, and skips `node_modules` and local links. Enable external ACP agents in **Settings → Built-in features**, then configure an instance in **Settings → Agent**. Allowing other models to delegate to it is a separate permission.
- **How can a teammate pick up existing work?**
  Choose **Chats → Adopt session…** on the teammate. The original history, model, tools, and permissions stay intact. Sharing team conventions starts on the next turn. Unlinking stops further reads but leaves earlier messages in place.

  In the teammate’s main chat, open **Workbench → Home** to answer questions and review submissions. Accept reports or request revisions. For code, inspect the diff and checks before approving a merge.

  For an older Project, select it in **Teammate settings → Linked project**. Return to **Workbench → Home → Previous project history (read-only)**, expand an unfinished task and choose **Continue this task**. This notifies the teammate and creates one linked work item, leaving the original intact. Next time, use **Open item**.
- **Where does my work run when I use my phone or the cloud?**
  Local chats run on your computer without a Wisle Cloud account. A paired phone controls the computer you select, including its Whale Bots. A cloud chat runs on the selected space’s node and uses its plugins. Keep your computer online when you mount a local worktree.
- **How do I connect to a cloud space?**
  On desktop, sign in to Wisle Cloud or connect through **Settings → Account → Add external cloud**, then choose a target for a new chat. If your node serves the mobile web client, open its `/mobile/` page on your phone and sign in to a personal or team space. No desktop pairing is required.

  A catalog-only node displays chat history. Sending messages and delegating read-only reports each require a runner with the corresponding capability. Copying a session creates an independent copy without syncing later changes or transferring control.
- **Does switching environments send my model API keys?**
  When prompted, check the personal space or device and the providers listed. You can skip sharing. If you grant ongoing access, Wisle copies eligible model settings and API keys to that destination and syncs changes on future switches. Verify the server address before sharing with a self-hosted service.

  To stop future syncs, turn off model sync for that space or device under **Settings → Account**. To delete previously copied keys, remove them on the destination device or server.
- **What should I check before approving an action on my phone?**
  Check the space, chat and target before answering a question or choosing **Allow once** or **Reject**. Viewers can only read requests. Switching spaces leaves requests in the original space.

  If the remote terminal asks you to register the chat directory, check its path first. Git commits include the full working copy of each selected file, including unstaged changes.
- **Where do mobile Automation schedules run?**
  The remote service on your paired computer runs them with Claude, separately from desktop DSH schedules. **Run once on creation** is off by default. Five-field cron expressions use UTC.
- **How is it different from the official `dsh web`?**
  Wisle uses DSH sessions and plugins and adds desktop file editing, Git controls, a terminal, and approval popups. Regular chats do not require Whale Bots or cloud collaboration.
- **How do I update?**
  The update center checks and downloads releases in the background, picks incremental or full packages automatically, and resumes interrupted transfers. Click Install and restart from **Settings → About**, the tray menu, or the launcher. You can also configure a dedicated HTTP proxy for update downloads.

</details>

---

## Run from source

Use Git and the Node.js version in [.nvmrc](.nvmrc). See `engines` in [package.json](package.json) for the supported range. Quit the installed app, including its tray process, before starting from source. Both use the same single-instance lock.

```shell
git clone https://github.com/ChisaAlter/Wisle.git
cd Wisle
npm run setup
npm start
```

<details>
<summary><strong>Repository layout</strong></summary>

| Path | Responsibility |
| --- | --- |
| `src/main`, `src/preload`, `src/renderer` | Electron main process, sandboxed preloads, launcher, boot page, and approval popup |
| `src/whale-ui` | Whale UI interactive page runtime and component library |
| [`vendor/`](vendor/README.md) | DSH, bundled plugins, sources, and build instructions |
| `dsh-acp` | ACP and Agent Teams integration |
| `mobile/` | Native Android client and mobile web SPA |
| `scripts/` | Build, verification, packaging, and release scripts |
| `docs/images/` | Screenshots for this page |

</details>

---

## Code signing and privacy

Free code signing provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org).

- [Code signing policy](CODE_SIGNING_POLICY.md): signed artifacts, [team roles and approval workflow](CODE_SIGNING_POLICY.md#team-roles-and-approval-workflow), and download verification.
- [Privacy policy](PRIVACY.md): local storage, background requests, and optional services.

---

## Documentation and community

- [Contributing and DSH compatibility](CONTRIBUTING.en.md)
- [Mobile web QA](tools/mobile-web-qa/README.md)

<div align="center">
  <img src="assets/wechat-group.png" width="168" alt="Wisle WeChat community QR code" /><br />
  <sub>Scan to join the Wisle WeChat community</sub>
  <br /><br />
  <sub>
    Thanks to <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> ·
    <a href="https://github.com/yetone/magpie">yetone / Magpie</a> ·
    <a href="https://linux.do">Linux.do</a> ·
    <a href="LICENSE">MIT License</a>
  </sub>
</div>
