# Wave 3 Renderer 切页主线程精确归因报告（Profiler 侦察）

> 作者：scout ｜ 日期：2026-12-18 ｜ 基线：HEAD `cc518659c4f` + Wave 1–2 工作区改动
> 本报告只做测量与归因，未改任何产品代码。测量脚本只**新增**了诊断能力；预算值、预算判定逻辑和 `desktop-session-perf-budgets.json` 都没动。

## 0. 结论速览（TL;DR）

1. **warm 切页的 59–89ms LongTask 是同一个任务**：点击之后，React 在**同步 lane**（store 走 `useSyncExternalStore` 发布，处理放在 microtask 里，不能分片）里完成整棵会话树的 render + commit，期间还触发一次**强制同步样式+布局**。这次强制布局在不同场景由两处源头之一触发（谁先读布局谁买单）：
   - `ui-chat/TurnNavigator.tsx`：轨道居中时 `virtualizer.scrollBy → element.scrollTo`，在 commit 期或其后的 rAF→setTimeout 里执行。warm_160 点击任务内耗时 **29.7ms**；painted 之后的 DOMTimer 任务里还有一次 **43.7ms**（ScrollLayer 33ms）。
   - `ui-conversation/input/editor/resident-editor.ts`：切换草稿时 `setEditorState(...)` 只带了 `HISTORY_MERGE_TAG`，Lexical 于是执行 `updateDOMSelection → scrollIntoViewIfNeeded → getBoundingClientRect`。耗时：cold_4 **32.9ms**、warm_30 **24.9ms**、new_blank **24.6ms**、cold_160 **18.4ms**。
2. **RecalcStyle 超标不是某一条 class 变化引起的大面积失效**：click 任务内只重算了 65 个元素，但每个约 100µs；整个窗口累计约 1000 个元素。CDP 的 `RecalcStyleDuration` 和 `LayoutDuration` 两项相加（60.7+12.9）≈ trace 里 UpdateLayoutTree+Layout 的总和（33.3+39.8ms）。根因有三层：
   - **新 DOM 首次样式/布局**：每次切页约 400–620 个元素被替换；
   - **全局"祖先回溯"选择器**：`client/web/src/base.css` 的 `:where(html:not([data-windows-titlebar]) *)`、`:where([data-window-drag],[data-window-drag-controls]) :is(button,…)`，在 selector-stats 里排第 1、第 2；
   - **`:has()` / 兄弟 `:has()` 规则**：在 ConversationRoot、ChatView、MessageIconActions 里。deep trace 中 "Affected by :has()" 的重算事件有 1093 次，失效集挂在 `_root/_body/_scrollBody/_viewArea/_composerSeat/flowItem` 上。
   - 另外，Layout 的根节点每次都是 document（`partialLayout:false`，1400–2100 个布局对象），新内容的首排约 12–26ms。
3. **每次切页约 830 节点 / 约 200 监听器全是"重挂载"，不是泄漏**：
   - strict-session 槽位按设计 `key={sessionGenerationKeyOf(binding)}` 逐会话重挂载（`ui-renderer/src/client/scoped-slots.tsx:1090`、`:961`）。涉及：**ChatFlow 内容**约 65–75%、**ConversationSessionHeader** 65 个元素、**composer 药丸**约 42、**TurnNavigator 刻度** 26–72、SessionTabItem 11、Rightbar SessionView 4。
   - 监听器约 60% 来自 React 对每个带 `onClick` 的元素设置的 `onclick=noop`（已 hook 实测：→160 切页 112 次，其中 TurnMark 72）。其余约 40% 是 `addEventListener`（58 次，其中 `useMinimalMode` 往 document 上挂的 `dsh:render-mode` 占 24 次）。
4. **cold_switch_160 的 host→renderer 排队（约 79–90ms）就是点击长任务本身**：
   - readOpen 在点击后 **+2ms** 就发出，Host +15ms 回包；
   - 但主线程被 **75ms 的点击任务**（同步渲染"打开中"外壳约 40ms + Lexical 强制布局 18ms + 点击处理 7.7ms）占住，随后又插入两个渲染帧/调度任务（约 26ms），WS 消息直到 **+101.6ms** 才被派发；
   - 回包处理本身又是一个 **96ms 同步渲染任务**，之后两帧（30ms + 28ms，含 16ms 布局和 321 个元素 16ms 样式）才 paint。
5. **new_session_reuse_blank 的 LongTask 是 ensureBlank 回包任务（99ms）**：Lexical 强制布局 24.6ms、`SessionEntry` 9.4ms、cordis 会话 store 物化（`storeOf/createMaterializedBinding`）7.7ms、`readSidebarLayout`（zod 解析）7ms，其余是全树同步 render（侧栏 WorkspaceBrowser/FlatList/SessionRow 等无关组件也被重渲染）。
6. **根治方向（按收益排序）**：
   - ① 切页零强制布局（TurnNavigator、Lexical 两处）；
   - ② warm 切页改为**会话视图驻留（LRU 2–3 个，content-visibility:hidden 切换）**，同时让 header/composer 等 strict-session 槽位支持"重绑定、不重挂载"；
   - ③ 重内容渲染脱离同步 lane（`useDeferredValue`/transition + 回包发布让出主线程）；
   - ④ 清理 base.css 祖先回溯选择器和 `:has()` 规则；
   - ⑤ TurnMark 改用事件委托 + 节点池，`useMinimalMode` 改为模块级单监听。

## 1. 方法与产物

### 1.1 构建与基线复现
- `corepack pnpm --dir vendor/deepseek-harness run build:artifacts`：产物都是最新的，构建通过（PATH 里没有 pnpm，改用 corepack）。
- 基线：`node scripts/measure-desktop-session-switch.mjs --profile final --out <scratch>/wave3-baseline`，24 项超标，结构与 Wave2 v6 一致。节点增量完全相同（+1007/+1120/+1133/+619/+1034/+169），时间整体高 10–40%，属于本机噪声。修改脚本后用门禁路径复测 `wave3-baseline-2`：仍是 24 项超标，gate 正常 exit 1。

| 场景 | Wave2 v6 painted | 本次基线 painted | 本次 LongTask |
| --- | ---: | ---: | --- |
| warm_switch_30 | 80.1 | 99.7 | 1 / 78 |
| warm_switch_160 | 80.3 | 117.8 | 1 / 89 |
| new_session_reuse_blank | 84.6 | 126.6 | 1 / 89 |
| cold_switch_160 | 246.9 | 281.0 | 2 / 168 |

### 1.2 测量脚本新增的诊断能力（仅新增；预算与判定逻辑零改动）
文件：[measure-desktop-session-switch.mjs](../../../scripts/measure-desktop-session-switch.mjs)

| 开关 | 作用 | 开销 |
| --- | --- | --- |
| `--trace-scenario a,b` / `--diag` (全部) | 对指定场景录 CDP Tracing（devtools.timeline/frame/user_timing/toplevel/v8.execute）+ 原始 CPU profile；在页面打 `diag:click-start/click-sync-end/content-ready/painted` 与 `diag:ws-send:<endpoint>` 标记；产出 `<out>/diag/<scenario>.{trace.json,cpuprofile,diag.json}`（diag.json 内含长任务分解、UpdateLayoutTree/Layout 明细、WS message 派发、nav trace、时钟对齐） | 轻，时间接近 gate |
| `--diag-deep` | 追加 `invalidationTracking` + JS 栈，以及页面 hook：MutationObserver 按 **React fiber 组件链 + DOM 签名**归因增删节点、class token 增减和属性变化；拦截 `addEventListener/removeEventListener`（带调用栈）和 React `onclick` 属性赋值；结束时通过 `[[FunctionLocation]]` 输出 `fn-locations.json` | 重：时间膨胀 5–10 倍，只用于归因 |
| `--diag-selector-stats` | 追加 `disabled-by-default-blink.debug`，按选择器汇总 `SelectorStats`（耗时/尝试/命中） | 重 |

必须配合 `--out` 使用。启用后 stderr 会打印警告：诊断运行的数据不能用作预算数值。

离线分析脚本（scratch，非仓库）：`analyze.mjs`（source map 符号化、按长任务/组件聚合、DOM 和监听器归因）、`stacks.mjs`（指定叶子函数的调用栈）、`styles.cjs`、`layouts.cjs`。

## 2. warm_switch_160 / warm_switch_30 / warm_thrash

### 2.1 帧组成（轻量 trace，painted=124ms，LongTask 88ms）
| 相对点击 | 任务 | 时长 | 组成 |
| ---: | --- | ---: | --- |
| 0 | 点击任务（**唯一 LongTask**） | 88.7 | click 处理 2.6；React 同步 render+commit（RunMicrotasks 85）；commit 内 `TurnNavigatorRail` 的 `scrollBy→scrollTo` **29.7**（强制 UpdateLayoutTree 7.0ms/65 元素 + Layout 22.1ms/53 脏，共 1533 对象，根节点为 document） |
| 88 | 第 1 帧 | 23.8 | style 5.8ms/81 元素、Paint 82 次共 8.6、virtualizer `onChange→flushSync` 1.7 |
| 112 | React scheduler | 5.6 | passive/默认 lane |
| 118 | 第 2 帧 | 9.6 | 到 painted=123.7 |
| 132（paint 后） | DOMTimer | 43.8 | `TurnNavigatorRail` 的 follow effect（`rAF→setTimeout→scrollToIndex→scrollBy`）：scrollTo 43.1（ScrollLayer 33.2 + Layout 6 + style 3.7） |
| 176 | 帧 | 30.9 | rail scroll/scrollend 处理里 `observeElementOffset` 读 `scrollTop` 强制布局 14.2 + flushSync 4.9 |

warm_switch_30 与 thrash 是同一形态：点击任务 86–98ms，强制布局分别来自 Lexical `getBoundingClientRect`（24.9ms）或 TurnNavigator `scrollTo`（31.8ms）。

### 2.2 Top 自耗时 / 组件（点击任务，200µs 采样）
- 自耗时：`scrollTo`（TurnNavigator）29.7、react-dom 内部约 15、cordis `get` 约 3.4、`appendChild/removeChild` 约 3。轻量模式下 DOM 变更本身很便宜，deep 模式里的 removeChild/appendChild 数百 ms 是 hook 造成的膨胀。
- render 阶段**分散在约 60 个组件、每个约 0.5–1.4ms**：ConversationContent、SessionRow、ChatNodeSeat、SessionEntry、UserText、TranscriptHeightIndex、ToolRow、SidebarSessionView、GroupMembers、InputBar、Menu、WorkspaceBrowser、FlatList、SessionScheduleCatalog、AssistantText、MessageIconActions、HeroTargetSelector、ConversationSessionHeader，另有 markdown 解析（fromMarkdown/micromark）约 5ms。
- 结论：问题不在某一个函数慢，而是**一次点击同步重建/重渲染了整棵树**。其中包括侧栏行、工作区浏览器这类和切页无关的组件（订阅粒度过粗）。

### 2.3 RecalcStyle（≤8ms 预算）组成与失效源
- **指标口径**：CDP 的 `RecalcStyleDuration`（60.7）+ `LayoutDuration`（12.9）≈ trace 的 UpdateLayoutTree（19 次，33.3ms）+ Layout（8 次，39.8ms）。所以要压 RecalcStyle，就得同时压"样式重算元素数 × 单元素成本"和"强制/重复布局"。
- **单元素成本高（约 100µs/元素）**：selector-stats（warm_160，约 984 次元素匹配）耗时排序：
  1. `:where(html:not([data-windows-titlebar]) *)` → [base.css:57](../../../vendor/deepseek-harness/packages/client/web/src/base.css#L57)（每个元素都要回溯到 html）
  2. `:where([data-window-drag],[data-window-drag-controls]) :is(button,a,…[tabindex],[role=…]…):where(:not([data-window-drag-exclude] *))` → [base.css:100-108](../../../vendor/deepseek-harness/packages/client/web/src/base.css#L100-L108)（祖先回溯 ×2）
  3. `::highlight(dsh-chat-find-active)` → ChatView.module.css:122
  4. `:is(.column,[data-slot="conversation.chat.flow"]) > :not(…):not(.flowItem:is(:empty,:has(> …:empty))) ~ …` 一组兄弟/`:has` 规则 → [ChatView.module.css:136-310](../../../vendor/deepseek-harness/packages/client/ui-chat/src/client/chat/ChatView.module.css#L136-L310)
  5. `.root:has([data-composer-entering]) .header > :is(.titleRow,.tabs)` / `… [data-chat-flow]` → [ConversationRoot.module.css:1034-1035](../../../vendor/deepseek-harness/packages/client/ui-conversation/src/client/skeleton/ConversationRoot.module.css#L1034-L1035)
  6. `html[data-platform]:not([data-windows-titlebar]) body > :not(#root,…)` → base.css:85
  7. `[class*='previewCard']` → ui-theme/src/styles/gradient-shadow-text.css:85（子串属性选择器，无法 fast-reject）
- **`:has()` 失效风暴（deep invalidationTracking）**：
  - "Affected by :has()" 的 StyleRecalc 1093 次；
  - `ScheduleStyleInvalidationTracking pseudo :has` 落在 `_1T_WXq_root/_body/_viewArea/_scrollBody/_composerSeat` 各约 182–198 次，`b_OabG_flowItem` 100 次（每次插入/删除都要沿祖先重新评估）；
  - 对应规则：ConversationRoot 的 `.root:has([data-conversation-composer-overlay])`（:988）、`.root:has([data-composer-entering]) …`（:1034）、`.scrollBody:not(:has(…)):not(:has([data-chat-flow]))`（:1294-1306）、`.composerSeat:has(…)`（:1064/:1070/:1389）、`.viewArea:has(> … > *)`（:894）；ChatView 的 `[data-conversation-scroll]:has(.root)`、`:has(.root[data-chat-following-tail])`（:59/:64）、`.flowItem:is(:empty,:has(…))`（:258 等）；MessageIconActions 的 `:is([data-chat-flow-kind=user|steering]):has(~ …)`（:49-113，兄弟 `:has` 导致所有 user 消息的 `.action` 被失效）。
- **每次 Layout 都以 document 为根**（`partialLayout:false`，53 脏/1533 总，22ms）：主要是新插入 transcript 内容（CJK 文本、shiki 代码 168 行）的首次排版。只要切页要换掉内容 DOM，这部分省不掉，**只有驻留（复用已排版 DOM）能消除**。

### 2.4 约 830 DOM 节点 / 约 200 监听器的来源（deep，→160 一次切页；"元素"不含文本节点，Nodes 指标约为它的 2.5 倍）
| 来源（组件链） | 增加元素 | 源码 |
| --- | ---: | --- |
| ChatFlow 内容：`ChatGroupSeat`(117) + `ChatNodeSeat`(99–109) + `CodeBlock/FenceCodeBlock` shiki 行(168+23) | 约 410–470 | [ChatFlow.tsx](../../../vendor/deepseek-harness/packages/client/ui-chat/src/client/chat/ChatFlow.tsx)、ChatGroupSeat.tsx、ChatNodeSeat.tsx、ui-primitives/src/markdown/CodeBlock.tsx、FenceBlocks.tsx；位于 `ContextualEntry>SessionEntry`（strict session 槽位）下 |
| `TurnMark` ×26–72（刻度按 turn 号做 key，换会话后区间全换） | 26–72 | [TurnNavigator.tsx:52-79,259-277](../../../vendor/deepseek-harness/packages/client/ui-chat/src/client/chat/TurnNavigator.tsx#L52-L79) |
| `ConversationSessionHeader` 整个 `<header>` 替换 | 65 | [ConversationSession.tsx:306](../../../vendor/deepseek-harness/packages/client/ui-conversation/src/client/skeleton/ConversationSession.tsx#L306)（另有 `WorkspaceTools key={sessionId}` :399）；经 `StrictSessionEntry` 重挂载 |
| composer 药丸：PermissionSelect 12、HeroTargetSelector 10（SessionMaybe）、ModelSelect 8、UsagePill 7、ActivityPill 5、FeedbackDialog/SessionPanel probe | 约 44 | ui-permission-presets/PermissionSelect.tsx、ui-model-selection/ModelSelect.tsx、ui-chat/StatsPills.tsx、ui-session-panel/SessionPanel.tsx、ui-message-feedback/FeedbackDialog.tsx |
| `SessionTabItem`（标签条） | 11 | ui-workspace/src/client/SessionTabBar.tsx |
| Rightbar `SessionView` | 4 | ui-sidebar-right（RightbarRoot） |

**重挂载机制**：[scoped-slots.tsx:1071-1106](../../../vendor/deepseek-harness/packages/client/ui-renderer/src/client/scoped-slots.tsx#L1071-L1106) 的 `StrictSessionEntry` 和 :955-968 的 session factory，都用 `key={sessionGenerationKeyOf(binding)}` 逐会话重挂载。

**监听器**（warm_thrash_4，→160）：
- React `onclick=noop` 共 **112**：TurnMark 72、`.ii2aeq_action` 5、ghost button 5、fileLink 4、disclosure row 4…；
- `addEventListener` 共 **58**：
  - `dsh:render-mode`@document ×24，来源 [ui-primitives/src/client/reduced-effects.ts:13](../../../vendor/deepseek-harness/packages/client/ui-primitives/src/client/reduced-effects.ts#L13)，每个 CodeBlock/装饰原语一份；
  - `beforematch` ×11–14（ui-chat/searchable-hidden.ts）；
  - document `keydown/copy/pointerdown` ×2（ui-chat/use-transcript-commands.ts、use-chat-viewport.ts）；
  - document/window drag/drop ×5（ui-attachment/drop-events.ts，随 composer 重挂载）；
  - `AbortSignal abort` ×3（session-controller `waitForOpen`）；
  - git toolbar transition ×3（ui-git/GitActionsControl.tsx `watchLabelRoom`）；
  - composerStack animationend/cancel ×2（ConversationContent.tsx:406-423 的 deps 含 sessionId）。
- 合计约 170，与 `JSEventListeners` 增量 200–215 吻合（其余是 React 非委托事件和 ResizeObserver 回调对象）。

**thrash"增长"的本质**：旧子树被卸载但还没被 GC，新子树已挂上。只要切页仍要"卸载 + 新建"，增长≤5%（10 次切页 ≤ 约 450 节点）就不可能达成。根治只能是**驻留复用**。

## 3. 59–61ms LongTask 的组成（baseline warm_switch_30/160，本机 78–89ms）
都是**点击任务**本身：click 处理（约 3ms）→ microtask 里 React **SyncLane** render（约 35–45ms，分散在约 60 个组件）→ commit（DOM 变更约 3ms）→ commit/passive 里第一次布局读取触发**强制 style+layout**（TurnNavigator `scrollTo` 29.7 或 Lexical `getBoundingClientRect` 24.9）→ 任务结束。

new_session_reuse_blank 的 LongTask 见 §5。

## 4. cold_switch_160

### 4.1 点击 → `session/readOpen` 发出
- 发出时刻 **+2.0ms**（nav trace `clientRequestSentAt`）。在 click 处理内完成：`onClick→guardedOpen→openSession→replaceMain→runRetentionTransaction→ClientSessions.retain→attachOpening→waitForOpen`，click 处理合计 7.7ms。**发请求本身不是瓶颈**。

### 4.2 回包为何在 Renderer 排队 79–90ms
| 相对点击 | 主线程 | 时长 |
| ---: | --- | ---: |
| 0 → 75 | **点击任务**：click 7.7 + React 同步渲染"打开中"外壳（约 40ms；SessionEntry、ConversationMainPanel、WorkspaceBrowser、InputBar、SlotOutlet…）+ Lexical `getBoundingClientRect` 强制布局 **18.4**（style 6.1/65 元素 + layout 12/53 脏）+ MinorGC 3.7 | 75.7 |
| +10 / +15 | Host 收到 / 发出（Host 合计约 3ms） | — |
| 75 → 87 | 渲染帧（长任务之后 Blink 先排渲染机会） | 11.5 |
| 87 → 93 | React scheduler 任务 | 6.1 |
| 93 → 101 | 渲染帧 | 8.0 |
| **101.6** | WS 消息任务 `PostDispatchNextMessageFromPipe` 派发 → nav `rendererRecv=+105` | — |

即 h2r ≈ 点击长任务剩余（约 60ms）+ 插入的 2 帧和 1 个调度任务（约 26ms）。

### 4.3 回包处理与首帧 paint
- **101.6 → 199**：一个 **96–98ms 同步渲染任务**。路径是 `replaceFromOpening→installWindow→acceptEventChange→publish→notifySubscribers`，之后 SyncLane 渲染整个 160 轮窗口。render 占 69ms：SessionEntry 4.6、ChatView 3.6、ScopedSlotContent/SlotOutlet 6.2、ChatNodeSeat 2.4，markdown 解析约 8ms；**无关组件也被重渲染**：PinSessionRowButton、WorkspaceBrowser、GitActions、CommitDialog、PeakValleyRow、Modal、FlatList。content-ready=197。
- **202 → 233**：帧 1，30.5ms（style 5.9/64 元素、**layout 16.0**/76 脏，共 1547 对象、paint 3.7）。
- 234 → 250：React scheduler 14ms（延后的 markdown/默认 lane）。
- **250 → 278**：帧 2，28.2ms（**style 15.9ms/321 元素**、layout 1.4、scroll 处理 2.0），painted=271。
- cold_switch_4 更重：点击任务 138ms（Lexical 强制布局 32.9）→ 回包任务 173ms → 帧内 Layout **58.5ms**（首切离开 hero，大量首次挂载与首排）。

## 5. new_session_reuse_blank 的 LongTask 组成
- 点击任务只有 5ms，ensureBlank RTT 17ms。**LongTask 是 +18.8ms 开始的回包任务（99.5ms）**，组成如下：
  - Lexical 强制布局 **24.6ms**（同 §0-1）；
  - React 同步 render 约 50ms：SessionEntry 自身 9.4ms，以及 WorkspaceBrowser、Menu、SidebarSessionView、SettingsRoot、SessionNodeItem、FlatList、Modal、SessionInputShell、HoverCard 等；
  - cordis 会话 store 物化 `storeOf/createMaterializedBinding/shellFor` **7.7ms**；
  - `readSidebarLayout`（ui-sidebar-right/persistence.ts:77，zod `envelope.parse` 加 memoizer 首次建 schema）**7ms**；
  - `transactRetention/flushRetentionTx/publishMain` 约 12ms。
- 之后两帧共约 22ms，painted 约 145。

## 6. 根治建议与文件所有权划分（作者之间文件不重叠）

> 原则：不加兜底、不降预算；每个作者只改自己清单里的文件，验证只跑 `--profile final` 和自己负责场景的 `--trace-scenario`。

### 作者 A：ui-chat 驻留视图 + TurnNavigator + 聊天 CSS（收益最大）
**文件**：`packages/client/ui-chat/src/client/chat/{ResidentChatView.tsx, ChatView.tsx, ChatFlow.tsx, TurnNavigator.tsx, TurnNavigator.module.css, ChatView.module.css, MessageIconActions.module.css, use-chat-scroll.ts, use-chat-viewport.ts, use-transcript-commands.ts, searchable-hidden.ts}`
1. **会话视图驻留 LRU（2–3 个最近会话）**：ResidentChatView/ChatView 为最近会话各保留一份 flow 子树（每份有自己的 session scope），非活动的那份用 `content-visibility:hidden` + `inert` 隐藏。warm 切页只切换属性，不卸载也不新建，于是 0 节点/0 监听器增长，复用已排版的 DOM，样式只重算切换根。直接解决 warm_30/160 的 painted、RecalcStyle、LongTask，以及 thrash 的 p95、DOM 和监听器增长。注意保持各会话自己的滚动位置；`use-chat-scroll` 不能在切换时读布局。
2. **TurnNavigator 零强制布局、零重建**：
   - 去掉 commit 期、follow effect 里的 `scrollBy/scrollTo`。轨道居中改为在 ResizeObserver 回调或 rAF 写阶段直接设置 `scrollTop`，只写不读（初次放置已有先例 :147-155）；切会话用 `instant`，不走 smooth；
   - 刻度改用**事件委托**：容器上只挂一个 click/pointermove/focus 处理，按 `data-index` 分发，消除每个 TurnMark 的 5 个 handler 和 React `onclick` 陷阱；
   - key 改为可视槽位号（节点池复用），换会话只更新属性；
   - 去掉 scroll/scrollend 处理里读 `scrollTop` 造成的强制布局（`observeElementOffset` 的 readOffset 推迟到 rAF）。
3. **CSS `:has()` 清理**：`[data-conversation-scroll]:has(.root…)`、`.flowItem:is(:empty,:has(…))` 以及兄弟 `~`/`:nth-last-child(2 of …:has…)` 链，改为由 ChatFlow 在渲染时写入 `data-first/data-last/data-empty/data-has-later-user` 等属性；MessageIconActions 的 `:has(~ …)` 改为 `data-has-later-user`。
4. ChatFlow 冷渲染：对重内容使用 `useDeferredValue(sessionId)` 或分片渲染，外壳先 paint；markdown 解析结果按 node key 缓存。

### 作者 B：ui-conversation 外壳 / 编辑器 / 骨架 CSS
**文件**：`packages/client/ui-conversation/src/client/input/editor/{resident-editor.ts, runtime.ts}`、`skeleton/{ConversationSession.tsx, ConversationContent.tsx, DefaultConversationViews.tsx, ConversationRoot.module.css}`
1. **Lexical 切换零强制布局**：`bind()` 里的 `setEditorState(parsed, …)`（resident-editor.ts:153）和 `restoreSnapshot`（:210）的 tag 改为 `[HISTORY_MERGE_TAG, SKIP_DOM_SELECTION_TAG, SKIP_SCROLL_INTO_VIEW_TAG]`。若需要保留 DOM 选区，在下一帧 rAF 里由已聚焦路径单独恢复，且不触发 scrollIntoView。预计一次性消除 cold/new/warm_30 点击任务里 18–33ms 的强制布局。
2. Header 不随会话重挂载：去掉 `WorkspaceTools key={sessionId}`（ConversationSession.tsx:399），把会话相关的本地 state 改为在 effect 中按 sessionId 重置。header 槽位按作者 C 提供的"驻留重绑定"能力 opt-in。
3. `ConversationContent.tsx:406-423` 的 animation 监听器 deps 去掉 sessionId，挂一次即可。
4. `DefaultConversationViews.tsx`：把传给驻留视图的 sessionId 包成 `useDeferredValue`，让重内容走可让出的 lane（与作者 A 约定接口：只传 deferred id，A 负责驻留缓存）。
5. ConversationRoot.module.css 的 `:has()` 改为 React 写入的根属性：`data-composer-entering`（已有 dataset，直接把选择器改为 `.root[data-composer-entering]`，由写入点写到 root）、`data-has-composer-overlay`、`data-has-approval`、`data-has-trigger-menu`、`data-has-session-body`。去掉 `.scrollBody:not(:has([data-chat-flow]))`。

### 作者 C：ui-renderer 槽位驻留重绑定 + composer 药丸
**文件**：`packages/client/ui-renderer/src/client/scoped-slots.tsx`（以及 ui-slots 对应的 contract 类型文件，如需新增 `residency` 声明）、`ui-model-selection/src/client/ModelSelect.tsx`、`ui-permission-presets/src/client/PermissionSelect.tsx`、`ui-chat/src/client/chat/StatsPills.tsx`（UsagePill/ActivityPill，**作者 A 不碰此文件**）、`ui-session-panel/src/client/SessionPanel.tsx`、`ui-message-feedback/src/client/FeedbackDialog.tsx`，以及这些插件 apply 文件里的 opt-in 声明
1. 为 strict-session 槽位和 factory 增加 opt-in 的"驻留重绑定"：binding 变化时不改 key，通过 context 下发新 binding，组件自行重订阅；未 opt-in 的条目保持现有隔离语义。
2. 让上述药丸组件满足切会话安全（本地 state 在 effect 中按 sessionId 重置），然后 opt-in。预计每次切页少约 44 个元素和十余个监听器，同时省掉对应的 render 成本。

### 作者 D：全局样式 + 侧栏/标签/右栏渲染扇出
**文件**：`packages/client/web/src/base.css`、`ui-theme/src/styles/gradient-shadow-text.css`、`ui-primitives/src/client/reduced-effects.ts`、`ui-workspace/src/client/{SessionTabBar.tsx, rows/WorkspaceBrowser.tsx, rows/Rows.tsx}`、`ui-sidebar-right/src/client/{persistence.ts, stores.ts}`、`ui-attachment/src/client/drop-events.ts`、`ui-git/src/client/GitActionsControl.tsx`
1. base.css：去掉通配的 `:where(html:not([data-windows-titlebar]) *) { app-region: initial }`。只在 `[data-window-drag]` 子树内声明 no-drag，交互控件的选择器限定为 `[data-window-drag] :is(...)`，避免对全部 ~1000 个元素做祖先回溯。需要用 ui-theme 的 app-region gate 回归拖拽区。
2. `[class*='previewCard']` 改为显式 class 或 data 属性。
3. `useMinimalMode`：模块级只挂一个 document 监听，加 `useSyncExternalStore`，消除每次切页 24 个 document 监听。
4. 侧栏/标签订阅收窄：SessionRow、WorkspaceBrowser、FlatList、PinSessionRowButton 只订阅自己那一行的 selected/摘要；SessionTabItem 切换 active 时不重挂载（key 稳定）。
5. `readSidebarLayout`：zod schema 模块级预建，并做按 sessionId 的内存缓存，避免每次开会话都重新 parse localStorage。
6. drop-events、GitActionsControl 的监听不随会话重挂载（挂在驻留根上）。

### 作者 E：会话切换调度（session-controller client / ui-session / ui-workspace navigation）
**文件**：`packages/api/session-controller/src/client/sessions/session.ts`（及同目录 opening/reference 相关文件）、`packages/client/ui-session/src/client/index.ts`、`packages/client/ui-workspace/src/client/{navigation.ts, recent-views.ts}`
1. 冷切点击路径只做三件事：发 readOpen、高亮行、发布轻量的 "opening" 状态；其余（retention 事务、recent views 同步）推迟到 idle 或 rAF 后。
2. 回包处理（`replaceFromOpening/installWindow/acceptEventChange/publish`）合并成**一次** store 通知。通知放在独立任务里（MessageChannel/rAF 写阶段），不要在 WS message 任务内同步触发全树 SyncLane 渲染，让渲染帧和后续消息能穿插。配合作者 B 的 `useDeferredValue`，冷切预计能拆成 ≤50ms 的分片。
3. new_blank：`ensureBlank` 回包后 cordis store 物化（`storeOf/createMaterializedBinding`）改为预热：在空闲时为"复用空白会话"预先物化。

**预期**（逐项相加，以本机基线估算）：
- warm：点击任务从约 88 降到约 15–25ms（去掉强制布局约 30，驻留后 render 只剩外壳）。painted ≤50、RecalcStyle ≤8 可期，LongTask 归零；
- thrash：增长约 0%；
- cold_160：点击任务约 20ms，h2r <20，回包分片后 painted 约 120–150；
- new_blank：去掉 24.6+7+7.7 后约 60ms 以内。

**验证**：每个作者先用 `--trace-scenario <自己的场景>` 轻量模式确认强制布局和长任务已消失；需要归因时再加 `--diag-deep`；最后由协调者跑一次 `--profile final`。

## 7. 产物与回收
- 报告：本文件（仓内仅保留 `docs/perf/wave3/profile-report.md`、`docs/perf/wave3/baseline/summary.md`、`docs/perf/wave3/final/summary.md` 与 `docs/session-switch-wave3-handoff.md`）。
- 仓外原始采样产物（已移出仓外，不入仓）：`docs/perf/wave3/traces/`（`diag-light`、`diag-deep`、`diag-sel`）、`docs/perf/wave3/passes/`、`docs/perf/wave3/baseline-2/`、`docs/perf/wave3/baseline/report.json`、`docs/perf/wave3/final/report.json` 及 `scratch/wave3-profile/` 下的原始 `.report.json` / `.diag.json` / `.cpuprofile` / `.trace.json` / `light-*.txt` / `deep-*.txt` 与分析脚本 `analyze.mjs/stacks.mjs/styles.cjs/layouts.cjs`。
- 已回收：deep/selector-stats 的大体积 trace（每个 30–100MB）和 diag-run1 整个目录（已被 diag-deep 取代）。测量锁每次结束都已删除，测量脚本自身的临时 userData 已清理。
