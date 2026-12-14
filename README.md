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
      <sub>Two-column workspace with a Threads / Library / Memory drawer, instructions, and pinned shared memory.</sub>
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
| **Windows 10 / 11** (x64) | `v0.3.17` | [Wisle-Setup-0.3.17.exe](https://github.com/ChisaAlter/Wisle/releases/download/v0.3.17/Wisle-Setup-0.3.17.exe) | [CNB](https://cnb.cool/ayasealter/WhaleIsle/-/releases/download/v0.3.17/Wisle-Setup-0.3.17.exe) |
| **macOS 14+** (Apple Silicon) | `v0.3.17` | [Wisle-0.3.17-mac-arm64.dmg](https://github.com/ChisaAlter/Wisle/releases/download/v0.3.17/Wisle-0.3.17-mac-arm64.dmg) | [CNB](https://cnb.cool/ayasealter/WhaleIsle/-/releases/download/v0.3.17/Wisle-0.3.17-mac-arm64.dmg) |
| **Android 8.0+** (separate release) | `v0.3.11` | [Whale-Isle-0.3.11-android.apk](https://github.com/ChisaAlter/Wisle/releases/download/android-v0.3.11/Whale-Isle-0.3.11-android.apk) | [CNB](https://cnb.cool/ayasealter/WhaleIsle/-/releases/download/android-v0.3.11/Whale-Isle-0.3.11-android.apk) |

> [!NOTE]
> Desktop installers through `v0.3.17` are unsigned. Check the download against `SHA512SUMS.txt` on the release page. On first launch on macOS, right-click the app and choose Open. Native window acrylic requires Windows 11 22H2 or later.

### Quick start

1. Install and open Wisle. If you already use DSH, you can start with **Import** in the full desktop launcher.
2. Open **Settings → Models** to sign in with ChatGPT or configure your API provider. Model usage is billed by your chosen provider.
3. Pick a local folder or mount an SSH remote workspace, then start a new conversation.
4. Manage Whale Bots and external ACP agents under **Settings → Built-in features**. To pair a phone, open **Remote** from the account menu at the bottom left, enable it, and scan the QR code.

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
  Wisle uses its own [local data directory](PRIVACY.md#local-data-storage), separate from the upstream `~/.dsh` directory. In-place upgrades from Whale Isle preserve sessions and settings.
- **Can I keep using my DSH plugins?**
  Compare the [DSH version used by Wisle](vendor/harness-upstream.json) with the versions and environments your plugin supports. Wisle runs `dsh web`, so a terminal-only plugin may have no desktop entry point. SSH workspaces and some other features are already bundled.

  The launcher reads the original DSH directory without changing it and reinstalls selected plugins from supported sources. It does not copy `node_modules` or automatically reinstall locally linked plugins.
- **Where does my work run when I use my phone or the cloud?**
  Pairing a phone connects you to your desktop. Work stays in its original environment. For cloud execution, sign in to Wisle Cloud or your own server and choose a target for a new session. A cloud sandbox does not automatically inherit local plugins. Your computer needs to stay online if you use its worktree.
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
