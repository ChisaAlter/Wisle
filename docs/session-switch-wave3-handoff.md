# Wisle 会话切换性能重设计 — Wave 3 交接文档（供 Wave 3.5 接力）

- **当前分支与基线提交**：`feat/session-switch-perf-wave1-3`（已推送至远端，主提交 `4629a288956`）
- **本会话**：`478932ab-87d8-41cb-a9f0-46f58b38b54e`（Wave 3：Renderer 渲染收口与 `--profile final` 专项）
- **前置会话**：
  - Wave 1：`f440f43a-a98a-496a-a117-e1a1ad1a6aa4`（设计基底：`deep_session_perf_redesign_plan.md`）
  - Wave 2：`6d1772c9-75d7-4a50-b0c4-117262f8ca2a`（最终基线：`scratch/wave2b-final-v6/summary.md`）
- **工作区**：仓库根目录（`feat/session-switch-perf-wave1-3`，工作区已干净提交）
- **仓内诊断与实测产物（`docs/perf/wave3/` 仅保留精简报告）**：
  - Wave 3 侦察归因报告：[docs/perf/wave3/profile-report.md](perf/wave3/profile-report.md)
  - Wave 3 基线报告：[baseline/summary.md](perf/wave3/baseline/summary.md)（`docs/perf/wave3/baseline/report.json` 与 `docs/perf/wave3/baseline-2/` 已移出仓外不入仓）
  - Wave 3 最终实机报告：[final/summary.md](perf/wave3/final/summary.md)（`docs/perf/wave3/final/report.json` 已移出仓外不入仓）
  - 6 轮迭代逐 Pass 报告与诊断摘要：`docs/perf/wave3/passes/pass1..pass6/`、`pass1-diag/`、`pass2-diag/`、`pass3-light/`（原始采样产物已移出仓外不入仓）
  - Chrome DevTools 可载入 Trace / CPUProfile / 样式失效归因：`docs/perf/wave3/traces/{diag-light,diag-deep,diag-sel}/`（含 7 场景 `.trace.json` + `.cpuprofile` + `.diag.json`，原始采样产物已移出仓外不入仓）

---

## 1. 工作区铁律（接力必守）

1. **严禁**回滚无关修改；当前分支基于 `cc518659c4f` 切出，合入 `main` 前按常规流程处理与 `origin/main` 领先提交的对齐。
2. **严禁弱化** `scripts/desktop-session-perf-budgets.json` 或 `scripts/measure-desktop-session-switch.mjs` 中的任何 `--profile final` 预算与判定逻辑。
3. **本机 Windows 构建命令**：`pnpm` 不在默认 PATH，须用 `corepack pnpm --dir vendor/deepseek-harness run build:artifacts`（`vendor/dsh-cloud` 单独用 `node scripts/build.mjs` + `node --test tests/*.test.mjs`）。
4. **插件纯净度约束**：`packages/client/*` 禁止跨插件值导入（如 `ui-chat` 不可值导入 `ui-renderer`），跨插件能力必须经 Cordis 服务（如 `ctx.slots.FreezeScopeBinding`）注入。
5. **所有 `vendor/deepseek-harness/` 新增/改动文件**必须登记至 `src/shared/harness-desktop-forks-client.js` 或 `src/shared/harness-desktop-forks-files.js`，保证 `node scripts/check-regression-guards.mjs` 与 `npm run check:vendor` exit 0。

---

## 2. 当前门禁状态（交接时全部已验证通过）

- `corepack pnpm --dir vendor/deepseek-harness run build:artifacts`：**8/8 PASS**（430 client artifacts）
- `node scripts/check-regression-guards.mjs` + `node scripts/check-project-guards.mjs`：**exit 0**（22 desktop packages, 26 composition rows, 1137 fork markers）
- `npm run check:vendor`：**exit 0**（provenance and artifact consistency verified）
- `npm run docs:check`（`verify-md-links.mjs`）& ESLint pre-commit：**exit 0**
- `vendor/dsh-cloud`：`node scripts/build.mjs` 成功，`node --test tests/*.test.mjs` **75/75 PASS**
- 各包定向 Vitest 均全绿（`ui-slots`、`ui-renderer`、`ui-chat`、`ui-conversation`、`ui-session`、`ui-workspace`、`ui-sidebar-right`、`ui-session-panel`、`ui-open-in-app`、`ui-primitives`、`ui-brand-official`、`web`、`session-controller`）
- 临时大体积 trace 已回收（无残留 `measure.lock` 与 Electron 进程）

---

## 3. 实机指标演进（Wave 2 `v6` → Wave 3 `wave3-final`）

**超标项：24 项 → 8 项（16 项转绿，全部 Wave 2 绿灯零回退）**

| 场景 | 指标 | Wave 2 (`v6`) | Wave 3 (`wave3-final`) | `--profile final` 预算 | 状态 |
| --- | --- | ---: | ---: | ---: | --- |
| `cold_switch_30` | painted / LT / RTT | 248.6 / 2 / 135.4 | **146.1 / 0 / 37.1** | ≤150 / 0 / ≤70 | **PASS** |
| `cold_switch_80` | painted / LT / RTT | 212.9 / 1 / 109.8 | **138.9 / 0 / 29.8** | ≤150 / 0 / ≤70 | **PASS** |
| `cold_switch_160` | painted / LT / RTT | 246.9 / 2 / 117.0 | **126.8 / 0 / 36.7** | ≤150 / 0 / ≤70 | **PASS** |
| `cold_switch_4` | painted / LT / RTT | 373.8 / 3 / 168.0 | 240.5 / 1 (82ms) / **39.0** | ≤150 / 0 / ≤70 | RTT PASS，余 2 项 |
| `warm_switch_30` | painted / Recalc / LT / ΔNodes | 80.1 / 40.2 / 1 / +619 | 65.0 / 9.3 / **0** / **+2** | ≤50 / ≤8 / 0 | LT PASS，余 2 项 |
| `warm_switch_160` | painted / Recalc / LT / ΔNodes | 80.3 / 47.7 / 1 / +1034 | 61.3 / 8.7 / **0** / **+2** | ≤50 / ≤8 / 0 | LT PASS，余 2 项 |
| `new_session_reuse_blank` | painted / LT / WS | 84.6 / 1 / 0 | 109.2 / **0** / **0** | ≤67 / 0 / 0 | LT/WS PASS，余 1 项 |
| `warm_thrash_10` | p95 / DOM% / Lis% / LT | 132.1 / +70.77% / +75.96% / 10 | 76.0 / **-11.28%** / **-8.62%** / **0** | ≤50 / ≤5% / ≤5% / 0 | 增长/LT PASS，余 1 项 |

> **关键观测**：
> - 未 GC 稳定斜率（Pass 6）：`warm_thrash_10` **DOM = `0.3%`（`+2` 节点/次，仅 `<title>`）**、**Listeners = `0%`（`0` 个/次）**。
> - `wave3-final` 跑测时宿主机 CPU 占用达 **79%–88%**（`hostTotal` 从空闲 2.3ms 涨至 5.3ms）；Wave 3.5 开工第一步建议在低负载下先复跑一次 `node scripts/measure-desktop-session-switch.mjs --profile final --out <scratch>/wave35-baseline` 校准真实空闲基线。

---

## 4. Wave 3 已落地改动总览

### A. 测量诊断能力（仅新增开关，预算零改动）
- `scripts/measure-desktop-session-switch.mjs` & `scripts/measure-desktop-session-switch-diag.mjs`：新增 `--trace-scenario <name[,name]>` / `--diag`（轻量 trace + cpuprofile）、`--diag-deep`（样式失效追踪 + React fiber DOM/监听器归因）、`--diag-selector-stats`，并拆分诊断与报告模块满足仓库 `max-lines`/`complexity` 守卫。

### B. 槽位驻留重绑定与零重建（`ui-slots` / `ui-renderer` / 插件 / `dsh-cloud`）
- `ui-slots/src/index.ts`、`ui-renderer/src/client/{scoped-slots.tsx, bindings.tsx, registry.ts, index.ts}`：新增 `residency: 'rebind'`（strict-session / session-maybe / factory 切会话不改 key、经 context 重绑、错误边界按代际复位）与 `ctx.slots.FreezeScopeBinding({ frozen, matchKey })`。
- 已接入 `residency: 'rebind'`：`conversation.session.header`、`ModelSelect`、`PermissionSelect`、`UsagePill`/`ActivityPill`、`SessionPanel`、`FeedbackDialog`、`SessionOpenInAppAction`、`ExpandButton`、`SidebarRight`（配合 `session-views.ts` + `RightbarRoot.tsx` 稳定 `slotKey` 原地移交）、`vendor/dsh-cloud` `HeroTargetSelector`。

### C. `ui-chat` 4 槽位 LRU 驻留 + TurnNavigator + 冷分片
- `ResidentChatView.tsx` & `ChatView.module.css`：`MAX_RESIDENT_SESSIONS = 4`，非活动槽位 `position: absolute; inset: 0; overflow: hidden; content-visibility: hidden; contain: strict; pointer-events: none; z-index: -1` + `inert` + `FreezeScopeBinding`；空白会话不占/不淘汰槽位、超限淘汰延后至 idle；剥离 `sessionId`/`active` 修复 `{...props}` 破坏 `memo`；`.residentHost` `contain: style`、`.flowItem` `contain: layout style`。
- `ChatView.tsx`、`ChatFlow.tsx`、`ChatNodeSeat.tsx`、`RunningStatus.tsx`：全量清除 `:has()`；冷挂载首帧 1 块 + 逐帧 `+2` `rAF + startTransition`；冷首帧延后 `TurnNavigator`/`ChatAside` 1 帧。
- `TurnNavigator.tsx`：零 `scrollBy`/`scrollTo` 强排、事件委托、节点池、隐藏态（`!active || height <= 0`）冻结 `ResizeObserver` 保活 117 个 `TurnMark`。
- `use-transcript-commands.ts`、`searchable-hidden.ts`、`use-chat-scroll.ts`、`use-chat-viewport.ts`：模块级 `Document` 单组持久监听（消除切页 6 个 `document` 监听器增删）。

### D. `ui-conversation` 编辑器零强排 + 骨架驻留 + `:has()` 清零
- `resident-editor.ts` & `runtime.ts`：去掉 `installEditorStateSilently` 外层 `editor.update` 包裹，直接 `setEditorState(state, { tag: SKIP_DOM_SELECTION_TAG })`（彻底消除 Lexical `jr()` 10–49ms 强排）；新增 `emptyRevBySession` 空到空切换 0 `toJSON()` / 0 `importDetachedSnapshot` / 0 DOM 变更。
- `ConversationSession.tsx`、`ConversationContent.tsx`、`DefaultConversationViews.tsx`、`InputBar.tsx`、`surface-geometry.ts`、`ConversationRoot.module.css`、`InputBar.module.css`：取消 `WorkspaceTools` 的 `key={sessionId}`；保留 `singleRowLeft`/`singleRowTrailing`/`dockTrailing`/`heroChrome` 挂载隐藏；清零两份 CSS 全部 `:has()`；移除 `DefaultConversationViews`/`ConversationSession`/`InputBar` 中 `MutationObserver` 的 `sessionId` 依赖；避免 Hero 态改写 `[data-conversation-scroll]` 的 `--dsh-composer-height`。

### E. 全局样式、监听器收敛、冷切调度与空闲预热
- `web/src/base.css`、`web/src/boot.ts`、`web/src/window-drag/recall.ts`：优化 app-region 级联层；修复 `boot.ts` 硬编码 80ms 强排覆盖至 450ms。
- `ui-theme/src/styles/gradient-shadow-text.css`、`ui-primitives/src/{reduced-effects.ts, markdown/parse.ts, markdown/highlight-jobs.ts}`、`ui-attachment/src/client/drop-events.ts`、`ui-git/src/client/GitActionsControl.tsx`、`ui-sidebar-right/src/client/persistence.ts`、`ui-brand-official/src/client/home-whale/renderer.ts`：单监听收敛、去 Zod JIT 缓存、启动空闲预热 DirectWrite 字体/Markdown JIT/Shiki Worker、`home-whale` 隐藏即停并延后 120ms resize。
- `ui-workspace/src/client/{SessionTabBar.tsx, SessionTabBar.module.css, rows/WorkspaceBrowser.tsx, rows/Rows.tsx, rows/Rows.module.css, rows/WorkspaceBrowser.module.css, session-actions/PinSession.tsx, recent-views.ts, navigation.ts}`：按行布尔订阅、去 140ms 选中过渡与 200ms 标签入场动画、清零 `:has()`、`deferSync` 延迟淘汰、空闲 `blankPrewarm` 预物化、`ensureBlank` 回包 `nextMacrotask()` 拆分（严守 `wsOpenCount = 0`）。
- `session-controller/src/client/sessions/{notifier.ts, session.ts, service.ts}` & `ui-session/src/client/index.ts`：首包合并至 `MessageChannel` 宏任务；冷切延迟交接并拆分 Task 1 物化与 Task 2 `publish`；已 `open` 会话免建 `AbortController` 监听（消除 6 个/次 `AbortSignal` 监听）。

---

## 5. 剩余 8 项 `--profile final` 超标与 Wave 3.5 精准攻关路线

1. **`warm_switch_30/160`（`paintedMs = 65.0 / 61.3ms` vs 50，`RecalcStyle = 9.3 / 8.7ms` vs 8）与 `warm_thrash_10`（`p95 = 76.0ms` vs 50）**
   - **现状**：DOM 增删与监听器增长已实质归零（`Nodes Δ = +2`，`Listeners = 0`），但同步点击到 `T_ack` 仍需 `32–35ms`（导致渲染跨出 1 个 vsync，落入 61–65ms），且 `RecalcStyle` 仍有 6 次（8.7–9.3ms）。
   - **切入点**：
     - 对 `warm_switch_160` 跑轻量 `--trace-scenario warm_switch_160`，定位那 `32ms` React 同步 commit 中的剩余大头组件（重点查 `ConversationSession` / `InputBar` / `SessionTabBar` / `ScopedSlot` 的 `rebind` hooks 重订阅扇出）——把 `T_ack` 压到 `≤ 18ms`，`paintedMs` 即自然落入单 vsync（`~35–45ms`）；
     - 核查那 6 次 `RecalcStyle`（trace 内仅见 2 次 `2.5ms`，其余 4 次发生在 settle 窗口内，查清是什么在 paint 后仍触发布局/样式重算，压到 `≤ 6ms`）。
   - **避坑**：**不要**把 `.residentSlotHidden` 的 `content-visibility: hidden` 改成 `visibility: hidden`（Pass 4 已实证会导致 4 槽位全量重算样式，`RecalcStyle` 翻倍到 17ms）。

2. **`cold_switch_4`（`paintedMs = 240.5ms` vs 150，`LongTasks = 1 (82ms)` vs 0）**
   - **现状**：`cold_30/80/160` 已全部 100% 全绿，唯独首个冷切 `cold_switch_4`（从初始 Hero blank 切入首个非空会话）仍有 1 条 82ms LongTask 与 `RecalcStyle = 106.3ms`。
   - **切入点**：
     - 跑 `--trace-scenario cold_switch_4` 确认 82ms LongTask 与 `106.3ms RecalcStyle` 的精确组成（排查 `ui-primitives` 空闲预热是否在 `cold_switch_4` 前已完成、以及首次从 `heroChrome` 切换至 `active` 时 `headerBlank` / `dockTrailing` / 首个 `ResidentChatView` 挂载的同步开销）；
     - 若首个 `ChatFlow` 条目本身含多代码块，考虑在首次冷切时进一步拆分首屏重组件或提前在 boot 空闲期预热 `ChatView` 依赖模块。

3. **`new_session_reuse_blank`（`paintedMs = 109.2ms` vs 67；`LongTasks = 0` 与 `wsOpenCount = 0` 已绿）**
   - **现状**：`ensureBlank` RTT 仅 `13.1ms`，但 `T_ack = 69.2ms`、`paintedMs = 109.2ms`（`RecalcStyle = 21 / 23.3ms`，`Nodes Δ = +78`）。
   - **切入点**：
     - 跑 `--trace-scenario new_session_reuse_blank --diag-deep` 定位剩余 `+78` 节点（约 25–30 个元素，含新建 tab / 侧栏行 / 某槽位重建）与 `21` 次 `RecalcStyle` 来源；
     - **避坑**：不要用不经 `ensureBlank` 水合的乐观 `replaceMain`（Pass 4 已实证会触发 `session/readOpen` 导致 `wsOpenCount = 1` 回归）；如要零等待切换，必须确认目标空白会话已满足 `session.openState === 'open'` 或零连接约束。

4. **最终收尾项**
   - 8 项清零、`--profile final` exit 0 后，执行 100 次混合切换压测核验 `inputRemounts = 0`、`wrongTarget = 0` 及 Post-GC 零泄漏；
   - 复跑 `build:artifacts` (8/8) + `node scripts/check-regression-guards.mjs` + `npm run check:vendor`。
