<div align="center">

<img src="assets/icon.png" width="84" height="84" alt="Wisle（鲸屿）" />

# Wisle

<p>
  <strong>鲸屿</strong> · 基于 <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness（DSH）</a> 的开源社区桌面客户端<br />
  在同一窗口使用兼容的 DSH 插件和技能，编辑文件、查看 Git 差异，或把任务交给大肥鱼队友。
</p>

<p>
  <a href="README.md">English</a> ·
  <strong>简体中文</strong> ·
  <a href="#下载安装">下载安装</a> ·
  <a href="#界面预览">界面预览</a> ·
  <a href="#从源码运行">从源码运行</a> ·
  <a href="https://github.com/ChisaAlter/Wisle/releases/latest">更新说明</a> ·
  <a href="https://github.com/ChisaAlter/Wisle/issues">问题反馈</a>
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
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/v0.3.17/zh/hero-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/images/v0.3.17/zh/hero-light.png" />
  <img src="docs/images/v0.3.17/zh/hero-light.png" width="100%" alt="Wisle 0.3.17 主工作台：左侧大肥鱼队友与工作区，中间对话与代码高亮，右侧实时 Git 差异面板" />
</picture>

<p>
  <sub>社区独立维护，非 DeepSeek 官方产品。本地工作无需登录鲸屿云账号。</sub>
</p>

</div>

---

## 核心特性

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>一体化开发工作台</strong><br />
      在对话旁直接浏览编辑工作区文件、审阅实时 Git 差异、切换分支并一键提交。底部内嵌终端抽屉，网页与 Whale UI 产物支持悬浮预览，并支持将 SSH 远程目录挂载为工作区。
    </td>
    <td width="50%" valign="top">
      <strong>DSH 插件与技能</strong><br />
      在「设置 → 市场」浏览、安装和更新社区插件。已有 DSH 环境的用户可从启动器导入技能、MCP 服务配置和部分设置，并选择要重新安装的插件。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>大肥鱼队友与多智能体</strong><br />
      为不同工作创建常驻队友，分别管理对话、记忆和工作区。可以在群聊中协作、接入消息渠道，也可按需启用 ACP 外部智能体。
    </td>
    <td width="50%" valign="top">
      <strong>模型选择与订阅登录</strong><br />
      使用 ChatGPT 订阅、DeepSeek 账号或自定义 API，按需配置识图模型。在输入框旁切换模型与推理档位。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>主题与审批浮窗</strong><br />
      切换明暗主题、壁纸与玻璃效果。窗口最小化后，审批请求会显示在不抢焦点的浮窗中，也可以回到原会话处理。
    </td>
    <td width="50%" valign="top">
      <strong>启动器、Wisle Cloud 与手机远程</strong><br />
      启动器管理版本、增量更新、下载线路和 Magpie 组件。手机可通过局域网或 WebRTC 连接桌面。使用云端协作时，可选择官方云或自建服务器。
    </td>
  </tr>
</table>

---

## 界面预览

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/v0.3.17/zh/showcase-project.png" width="100%" alt="Wisle 0.3.17 Project 工作台：顶部轻量毛玻璃胶囊、两栏协作与右侧线程/资料/记忆三段抽屉" /><br />
      <strong>Project 协作工作台（v0.3.17 截图）</strong><br />
      <sub>这是早期 Project 视图。现在可从关联队友的「概览」查看旧记录并继续未完任务。</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/v0.3.17/zh/showcase-bots.png" width="100%" alt="Wisle 0.3.17 大肥鱼队友工作台：左侧多队友列表，右侧概览/连接器/对话/文件面板" /><br />
      <strong>大肥鱼队友工作台</strong><br />
      <sub>多位常驻队友各自拥有独立工作区、长期记忆、巡视计划与连接器面板。</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/v0.3.17/zh/showcase-models.png" width="100%" alt="Wisle 0.3.17 重设计的模型设置页：支持 ChatGPT 订阅登录、DeepSeek 账号、DeepSeek API 与识图模型" /><br />
      <strong>重设计的模型设置页</strong><br />
      <sub>支持 ChatGPT 订阅直接登录、DeepSeek 内置目录、自定义模型提供商与独立识图模型。</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/v0.3.17/zh/showcase-approval.png" width="100%" alt="Wisle 0.3.17 最小化审批浮窗（浅色工具审批与深色计划审阅）及任务栏、托盘同步角标" /><br />
      <strong>最小化审批浮窗与图标角标</strong><br />
      <sub>不抢焦点处理后台工具审批与计划审阅，支持队列翻页、直接决策或跳转原会话。</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/v0.3.17/zh/showcase-appearance.png" width="100%" alt="Wisle 0.3.17 外观设置：深浅色模式、极简模式与 DeepSeek、Codex、Claude、午夜等多套双色皮肤" /><br />
      <strong>多主题皮肤与原生玻璃材质</strong><br />
      <sub>多套明暗配对皮肤、壁纸图库、40% 默认玻璃透明度与 Windows 11 原生窗口毛玻璃。</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/v0.3.17/zh/showcase-ecosystem.png" width="100%" alt="Wisle 0.3.17 桌面启动器与手机远程海天画布扫码连接页" /><br />
      <strong>Wisle 启动器与手机远程</strong><br />
      <sub>启动器统一管理版本、CNB / GitHub 线路与 Magpie 组件；手机端扫码建立端到端加密连接。</sub>
    </td>
  </tr>
</table>

---

## 下载安装

| 平台 | 版本 | GitHub Releases | 国内镜像（CNB） |
| --- | --- | --- | --- |
| **Windows 10 / 11**（x64） | `v0.3.17` | [Wisle-Setup-0.3.17.exe](https://github.com/ChisaAlter/Wisle/releases/download/v0.3.17/Wisle-Setup-0.3.17.exe) | [CNB 下载](https://cnb.cool/ayasealter/WhaleIsle/-/releases/download/v0.3.17/Wisle-Setup-0.3.17.exe) |
| **macOS 14+**（Apple Silicon） | `v0.3.17` | [Wisle-0.3.17-mac-arm64.dmg](https://github.com/ChisaAlter/Wisle/releases/download/v0.3.17/Wisle-0.3.17-mac-arm64.dmg) | [CNB 下载](https://cnb.cool/ayasealter/WhaleIsle/-/releases/download/v0.3.17/Wisle-0.3.17-mac-arm64.dmg) |
| **Android 8.0+**（独立发布） | `v0.3.11` | [Whale-Isle-0.3.11-android.apk](https://github.com/ChisaAlter/Wisle/releases/download/android-v0.3.11/Whale-Isle-0.3.11-android.apk) | [CNB 下载](https://cnb.cool/ayasealter/WhaleIsle/-/releases/download/android-v0.3.11/Whale-Isle-0.3.11-android.apk) |

> [!NOTE]
> `v0.3.17` 及此前的桌面安装包未签名。校验下载文件请对照发布页的 `SHA512SUMS.txt`。macOS 首次启动时，右键点按应用并选择「打开」。Windows 原生窗口毛玻璃需要 Windows 11 22H2 或更高版本。

### 快速开始

1. 安装并打开鲸屿。已有 DSH 配置的用户可先在完整桌面版启动器中选择「导入」。
2. 打开 **设置 → 模型** 登录 ChatGPT 订阅或配置模型 API 服务，模型调用费用由所选服务商收取。
3. 选择工作区，确认输入框旁的模型，发送「请概括这个项目的目录结构，不要修改文件」。普通对话中选择的模型也会用于新会话。
4. 如需手机接入，从左下角账号菜单打开 **远程**，或进入 **设置 → 远程 → 手机配对**。开启配对后，用 App 扫码关联设备，或用相机扫码打开网页版。

---

## 快捷键与常见问题

<details>
<summary><strong>常用快捷键</strong></summary>

| 快捷键 | 功能 |
| --- | --- |
| `Ctrl+N` / `Cmd+N` | 新建会话 |
| `Ctrl+\` / `Cmd+\` | 展开或收起右侧工作台栏 |
| `` Ctrl+` `` / `` Cmd+` `` | 展开或收起底部终端抽屉 |
| `Ctrl+,` / `Cmd+,` | 打开设置 |
| `Esc` | 关闭弹窗或静默收起审批浮窗（不拒绝审批） |

</details>

<details>
<summary><strong>常见问题（FAQ）</strong></summary>

- **软件是否收费？**
  桌面客户端按 MIT 许可证开源，可免费使用。模型调用和云端算力的费用取决于所选服务和套餐。
- **数据保存在哪里，从旧版升级会丢失吗？**
  鲸屿使用独立的[本地数据目录](PRIVACY.md#local-data-storage)，不与原生 DSH 共用 `~/.dsh`。从旧版 Whale Isle 覆盖升级可沿用已有资料。升级队友工作库前，会在原库旁保存一份经校验的快照。

  从原生 DSH 导入时，可分别选择会话、附件、技能、MCP、Web 或旧版模型与主题设置。默认保留同名项；只同步所选模型引用的密钥，不复制账号登录状态或工作区文件。附件按目录合并，包括未勾选会话的附件。
- **刷新或重启后，未发送的图片还在吗？**
  在桌面普通会话中，附件全部上传后，刷新同一窗口可恢复草稿。完全退出后，请用原本的本地配置和 DSH 服务地址打开会话。只有整组附件都是已上传的图片才能恢复，混有其他文件时需要重新添加整组附件。

  读不到某张图片时仍可打字。点「重试」重新读取，或点「移除这张」保留其余图片。恢复结束后由你发送。
- **能继续使用原来的 DSH 插件吗？**
  先将插件支持的版本与[鲸屿使用的 DSH 版本](vendor/harness-upstream.json)对照，再确认运行环境。鲸屿基于 `dsh web`，仅支持终端界面的插件不一定有桌面入口。SSH 远程工作区等功能已内置，无需重复安装。

  **插件 → 发现** 使用 DSH 原生目录，**设置 → 市场** 使用桌面社区目录，两边的条目可能不同。要管理已装插件，可从 **设置 → 插件管理 → 打开插件管理** 进入。市场详情中的「刷新桌面声明」只更新集成声明；更改插件代码后选「重启 DSH」。

  启动器按清单重装可用插件，默认保留已装版本，不复制 `node_modules` 或本地链接。要接入外部智能体，请在 **设置 → 内置功能** 开启 ACP，再到 **设置 → Agent** 配置实例。「允许作为子代理」需要单独开启。
- **怎样让大肥鱼接着做？**
  从队友的 **对话 → 收编普通会话为船员** 关联已有会话，历史、模型、工具和权限不变。勾选共享后，从下一轮读取团队约定；解除关联停止后续读取，已读内容留在历史中。

  打开队友主对话，进入 **工作台 → 概览** 处理待拍板问题和待验收工作。报告可以接受或退回补充；代码先查看改动和验证结果，再决定是否批准合入。

  要接续旧 Project，先在 **队友设置 → 关联项目** 选择标有「旧项目」的条目。回到 **工作台 → 概览 → 旧项目记录（只读）**，展开未完任务，点「继续这项任务」。队友会收到一条带来源的工作项。再次打开时点「查看工作项」即可，原记录保持不变。
- **本机、手机远程和云端有什么区别？**
  本机会话由电脑运行，不需要登录鲸屿云。手机配对后操作的是所选电脑，可以访问它的大肥鱼队友。云端会话由所选空间的节点运行，使用该节点的插件。挂载本机工作区时，电脑仍需在线。
- **怎样连接云端空间？**
  在电脑上登录鲸屿云，或从 **设置 → 账号 → 添加外部云端** 连接自建节点，再为新会话选择目标。如果节点启用了手机网页版，可直接打开该节点的 `/mobile/`，登录并选择个人或团队空间，无需配对电脑。

  只提供会话目录的节点可查看历史。发送消息或委派只读报告，需要节点提供相应的执行能力。复制会话会生成独立副本，不同步后续改动，也不转移执行权。
- **切换环境时会把本机的模型密钥发过去吗？**
  首次切换到支持同步的个人空间或本人设备时，先核对目标和供应商。选择「暂不提供」可跳过同步。选择「提供并记住」会把可同步的模型配置和 API 密钥交给该目标，以后切换到它时会自动同步。连接自建服务前，请确认服务地址可信。

  在 **设置 → 账号** 中找到对应空间或设备，关闭模型同步即可停止后续同步。已经复制到目标的密钥需要在目标上单独删除。
- **在手机上确认操作时要核对什么？**
  打开待处理请求，核对空间、会话和操作目标，再回答问题或选择「允许一次」「拒绝」。只读成员只能查看。切换空间后，请求仍留在原空间。

  首次打开远程终端时，如果需要登记会话目录，请先核对路径。提交 Git 更改会使用每个勾选文件的完整工作区内容，包括未暂存的改动。
- **手机「自动化」的定时任务在哪里运行？**
  由配对电脑的远程服务调用 Claude 执行，和桌面 DSH 分开调度。「创建后立即运行一次」默认关闭，五段 Cron 表达式使用 UTC。
- **和官方 `dsh web` 有什么区别？**
  鲸屿沿用 DSH 的会话和插件机制，在桌面上集成了文件编辑、Git、终端和审批浮窗。普通对话无需启用大肥鱼或云端协作。
- **如何升级？**
  更新中心在后台检查并下载新版，自动选择增量或完整包并支持断点续传；准备就绪后在 **设置 → 关于**、系统托盘或启动器点击「安装并重启」。更新下载支持在设置中单独配置 HTTP 代理。

</details>

---

## 从源码运行

准备 Git 和 [.nvmrc](.nvmrc) 指定的 Node.js 版本（支持范围见 [package.json](package.json) 的 `engines`）。源码与安装版共用单实例锁，启动前请退出安装版及其托盘进程。

```shell
git clone https://github.com/ChisaAlter/Wisle.git
cd Wisle
npm run setup
npm start
```

<details>
<summary><strong>仓库目录结构</strong></summary>

| 目录 | 职责 |
| --- | --- |
| `src/main`、`src/preload`、`src/renderer` | Electron 主进程、沙箱预加载、启动器、启动页与审批浮窗 |
| `src/whale-ui` | Whale UI 交互页面运行时与组件库 |
| [`vendor/`](vendor/README.md) | DSH、内置插件及其来源和构建方式 |
| `dsh-acp` | ACP 与 Agent Teams 适配 |
| `mobile/` | 原生 Android 客户端与移动端远程网页 |
| `scripts/` | 构建、校验、打包与发布脚本 |
| `docs/images/` | 本页使用的界面截图 |

</details>

---

## 代码签名与隐私政策

Free code signing provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org).

- [代码签名政策](CODE_SIGNING_POLICY.md)：签名范围、[团队与审批职责](CODE_SIGNING_POLICY.md#team-roles-and-approval-workflow)和下载验证。
- [隐私政策](PRIVACY.md)：本地存储、默认网络请求及可选的外部服务。

---

## 文档与社区

- [贡献指南与 DSH 兼容要求](CONTRIBUTING.md)
- [移动网页验证](tools/mobile-web-qa/README.md)

<div align="center">
  <img src="assets/wechat-group.png" width="168" alt="Wisle（鲸屿）微信交流群二维码" /><br />
  <sub>扫码加入 Wisle（鲸屿）社区交流群</sub>
  <br /><br />
  <sub>
    致谢 <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> ·
    <a href="https://github.com/yetone/magpie">yetone / Magpie</a> ·
    <a href="https://linux.do">Linux.do</a> 社区 ·
    <a href="LICENSE">MIT License</a>
  </sub>
</div>
