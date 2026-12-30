---
description: "Control the terminal drawer and right sidebar from the titlebar or keyboard in classic and tabbed layouts."
kind: "package-reference"
---
# @deepseek-ai/dsh-client-ui-titlebar

English | [中文](README.zh.md)

## Summary

Toggle the terminal drawer and right sidebar from the titlebar in classic and tabbed layouts. You can hide either button in settings and still use its keyboard shortcut. On narrow Web screens, use the sidebar’s own close button.

## Panel controls

Classic and tabbed layouts render the terminal drawer and right sidebar controls from `shell.titlebar.trailing` (`panel-toggles`, order 40). They follow the Session panel and stay visible when the workspace actions move into the narrow header menu. Interface Settings `ui-titlebar.terminalToggle` and `surfacesToggle` (default true) hide the matching buttons. `Ctrl+\`` and `Ctrl+\\` still toggle the panels. See the [slot registration guide](../ui-slots/README.md).

The pressed states follow `terminalDrawer` and `rightbarShown`. The terminal toggle is disabled when `useWorkspaces` reports no workspace. The classic layout keeps the sidebar toggle on the blank home. Ctrl/Cmd+` toggles the terminal drawer and Ctrl/Cmd+\\ toggles the surfaces column. The surfaces shortcut yields to inputs, textareas, contenteditables, and Ghostty terminal panes (`[data-terminal-pane]`). The terminal-drawer shortcut yields only to text entry outside the terminal, so it still toggles while focus is inside a terminal pane (Ghostty's hidden input textarea included — `ui-user-terminal` refuses the chord in `beforeKey` and lets it bubble here). On supported Web platforms, Ctrl/Cmd+Shift+Backslash splits the focused pane and leaves the right sidebar open.

`PanelTogglesProps` composes the titlebar trailing owner share, the global `useWorkspaces` hook, injected toggle callbacks, and the `titlebar` locale seat. There is no plugin store.

The `/client` exports are the plugin body (`apply`/`inject`) plus the contract types only; PanelToggles remains package-internal behind the slot registration.

## Model Experience

None, as the titlebar toggles only write layout panel geometry; nothing here reaches a model request.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

- **Git is a sibling titlebar entry** — this package does not render Git actions; a later `ui-git` entry occupies `order: 20`.

No runtime invariant companion is published; this package owns no independent durable event relationship, and focused package tests cover its UI or service behavior.
