---
description: "在经典布局与标签页布局中，通过标题栏或快捷键控制终端抽屉与右侧栏。"
kind: "package-reference"
---
# @deepseek-ai/dsh-client-ui-titlebar

[English](README.md) | 中文

## 概述

经典布局和标签页布局都可以从标题栏打开或关闭终端抽屉与右侧栏。即使在设置中隐藏按钮，仍可使用对应的快捷键。在窄屏 Web 界面中，可以从右侧栏内收起面板。

## 面板控件

经典布局与标签页布局通过 `shell.titlebar.trailing`（`panel-toggles`，顺序 40）显示终端抽屉和右侧栏按钮。它们位于会话面板图标右侧。窗口变窄时，工作区操作收进菜单，面板按钮仍可直接使用。界面设置 `ui-titlebar.terminalToggle` 与 `surfacesToggle`（默认 true）隐藏对应按钮。`Ctrl+\`` 与 `Ctrl+\\` 仍可切换面板。注册方式见[插槽指南](../ui-slots/README.zh.md)。

两个按钮的按下状态分别由 `terminalDrawer` 和 `rightbarShown` 决定。`useWorkspaces` 报告没有工作区时，终端开关为 disabled。经典布局的空白首页仍可使用右侧栏开关。Ctrl/Cmd+` 切换终端抽屉，Ctrl/Cmd+\\ 切换右侧栏。右侧栏快捷键在 input、textarea、contenteditable 或 Ghostty 终端窗格（`[data-terminal-pane]`）内不抢键；终端抽屉快捷键只对终端之外的文本输入让位，因此焦点在终端窗格内（含 Ghostty 的隐藏 input textarea）时仍可切换——`ui-user-terminal` 在 `beforeKey` 中拒收该组合键并让其冒泡到这里。在支持该组合键的 Web 平台，Ctrl/Cmd+Shift+Backslash 会拆分当前聚焦的窗格，右栏保持展开。

`PanelTogglesProps` 组合标题栏尾簇 owner share、全局 `useWorkspaces` 钩子、注入的切换回调，以及 `titlebar` 文案 seat。这里没有插件 store。

`/client` 导出表层只包含插件主体（`apply`／`inject`）及约定类型；PanelToggles 仍由 slot 注册封装在包内。

## 模型体验

无。标题栏开关只写入布局面板几何；这里没有任何内容进入模型请求。

#### KV Cache 影响

无；该包（package）既不组装也不发送提供方请求。

## 已知限制与暂缓事项

- **Git 是同级标题栏条目**：本包不渲染 Git 操作；后续 `ui-git` 条目占用 `order: 20`。

不发布运行时 invariant companion；本包不拥有独立的持久事件关系，UI 或服务行为由聚焦的包测试覆盖。
