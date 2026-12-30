# Wisle Design Guidelines / 设计规范

Wisle 桌面端与内置前端界面的统一视觉与交互规范。所有表面（桌面主壳、会话工作区、输入框、侧栏、设置页、大肥鱼面板与弹窗）共用同一套语义 token 与视觉原则，详见 [design-platform.css](vendor/deepseek-harness/packages/client/ui-theme/src/styles/design-platform.css) 与 [base.css](vendor/deepseek-harness/packages/client/ui-theme/src/styles/base.css)。

---

## 1. Visual Theme & Atmosphere / 视觉基调

Wisle 的界面追求**克制、清透、安静、有秩序感**的桌面工作台气质：界面退后一步，让对话内容、代码与任务成为视觉主角。

- **Light 浅色基调**沿用 DSH 官方白色画布（`#ffffff`）、浅灰侧栏与顶栏（`#f9fafb`）、正文（`#0f1115`）和品牌蓝（`#4176e6`）。
- **Dark 深色基调**沿用 DSH 官方中性深灰画布（`#151517`）、侧栏与顶栏（`#1b1b1c`）、正文（`#f9fafb`）和品牌蓝（`#7aaaff`）。输入框与用户消息使用 `#2c2c2e`。
- **Material & Motion 材质与动效**：支持 Solid（无特效高清晰）、Acrylic / Crystal（原生毛玻璃）与 Minimal（极简无阴影降级）；动效遵循统一物理缓动曲线（`--ds-ease-spring-smooth: cubic-bezier(0.22, 1, 0.36, 1)`，`--ds-duration-panel: 220ms`），并完全响应 `prefers-reduced-motion: reduce`。

---

## 2. Core Design Principles / 核心设计原则

### 2.1 克制原则 · Visual Restraint（不要用力过猛）

**设计的时候不要用力过猛。** 任何交互反馈（`hover`、`focus`、`selected`、`active`）都必须保持冷静、克制、与元素层级成比例，做到「一眼能感知状态变化，但绝不抢戏、不刺眼、不打断专注」。

- **反馈服务于理解与操作，而非炫技**：优先使用细微的明度过渡、柔和的环境阴影和克制的中性细描边（hairline border）传达状态，避免高饱和色粗边框、厚重发光外环（glow ring）、大面积强投影或过度的装饰性 chrome。
- **主工作面保持安静**：聊天输入框（composer）、工作区画布、侧栏列表与面板卡片是高频长时注视区域，其聚焦/选中态应温润自然，禁止使用刺眼的亮蓝粗框或霓虹光晕。
- **零布局抖动**：容器级交互状态（如输入框聚焦）只通过光学阴影与中性细描边建立悬浮层级，禁止使用 `transform: translateY(...)` 或改变边框宽度引发文字亚像素抖动、布局偏移或弹出层（popover）层叠上下文异常。
- **强调色（Accent）克制使用**：主品牌蓝（`--dsw-alias-state-business-primary`）保留给明确的主行动按钮（如发送按钮）、文本选区、链接与键盘导航焦点环，不用于大面积包裹主要容器。

### 2.2 光学对称 · Vertical Symmetry

紧凑单行控件（顶栏、页签栏、胶囊/pill、按钮、工具条）须保证上下视觉留白均衡：补偿 `1px` 边框/描边偏移；在 SF Pro / Segoe UI / Inter 字体下不得出现 `padding-top > padding-bottom`（由 `scripts/check-regression-guards.mjs` 守卫）。

### 2.3 输入框工具栏与弹出菜单交互 · Composer Controls & Menu Triggers

- **次级工具控件静息态无框**：输入框底部工具栏的次级动作与选择器（如 `+` 菜单按钮、权限/模式选择、模型选择等）静息态保持透明无描边、自然融入输入框，仅主行动按钮（如发送/停止）保留实心填充；仅在 `hover` / `active` / 展开态（`aria-expanded="true"`）使用统一克制的柔和浅底（`--dsw-alias-interactive-bg-hover` / `--dsw-alias-interactive-bg-active`）并保留 `:focus-visible` 键盘焦点环；禁止在任何主题或背景材质（含 Solid 纯色背景）下给这些次级控件套静息态实心底色或边框/内描边。
- **弹出菜单触发器支持二次点击收回**：点击触发按钮展开弹出菜单或浮层后，再次点击同一触发按钮必须立即收回，且 `aria-expanded` 与实际开闭状态保持严格同步，不得因编辑区聚焦、outside-click 竞态或异步状态追踪提前清掉触发源而无法收回。
- **严禁在带文字/图标标签的触发器旁添加装饰性上下小箭头（`^` / `v` / `▾` / `IconChevronUp` / `IconChevronDown`）**：凡本身已具备文字或「图标 + 文字」标签、用于呼出菜单/浮层/选择器的按钮、胶囊（pill）、标签芯片（chip）及工具栏/输入框/顶栏触发器（如运行环境切换 `本机`、模型选择、权限模式、智能体预设、工作区选择、分支选择、文件切换、排序/来源筛选、缩放比例、模板能力芯片、线路切换等），**严禁**在尾部追加 `^` / `v` / `▾` 类下拉/上拉小箭头；交互可点击性由 `hover` / `active` / `aria-expanded="true"` 柔和浅底与 `:focus-visible` 焦点环表达。仅允许以下四类功能性符号作为明确例外：
  1. **无文字标签的纯图标按钮**（箭头本身是唯一视觉符号，如 SplitButton 右侧独立下拉按钮 `+ | ▾`、会话标签溢出按钮、滚动到底部、查找上下匹配、数值步进器、最小化按钮）。
  2. **结构化展开/折叠指示器与树节点**（目录树、折叠行 `DisclosureRow` / `PanelFold`、日志过程折叠、设置项详情展开）。
  3. **向右钻取导航箭头**（列表项进入子级/子菜单的 `>` / `IconChevronRight`）。
  4. **标准带边框表单 `<select>` / 组合框**（设置表单内带框原生/自定义下拉框，与无框工具栏/胶囊触发器区分）。

### 2.4 架构红线 · Architectural Redlines

- **跨模式顶栏/侧栏 SSOT**：Tabs 与 Classic 模式共享单一几何与画布事实源（`--dsh-desktop-topbar-height: 40px`、`--dsh-sidebar-top-control-size: 28px`、`--dsh-sidebar-top-control-gap: 6px`、Electron 主进程顶栏 40 / 按钮 28 / macOS 红绿灯 `y=13`），严禁按布局模式分叉高度、坐标或侧栏底色。
- **主题专属 CSS 严格限定家族作用域**：主题专属颜色/渐变/品牌 token 规则禁止使用裸 `:not([data-dsh-skin])`，必须显式限定 `html[data-dsh-theme='<familyId>']`（如 DeepSeek 块须限定 `[data-dsh-theme='deepseek']`），防止级联污染派生配色主题。
- **禁止修改审计算法掩盖视觉异常**：不得通过放宽阈值、跳过 Classic 分支或改写几何/表面审计算法来掩盖真实视觉/布局缺陷，所有异常必须根因修复。
- **侧栏商业化文案、信息架构与来源标记一致性**：
  - 严禁把内部工程分桶策略直接做成侧栏生造分区暴露给用户（如按 0 会话拆分出的 `Remote folders (n)` / `远程目录 (n)`）；纯远程空目录不占用主侧栏分组，仅通过新建/工作区选择器访问。
  - 严禁使用否定式或工程实现术语命名常规用户功能区（如 `No workspace folder` / `无工作目录`），未关联目录的对话全端统一命名为 `通用对话` / `General`。
  - 远端/云端来源标记在目录行与下属会话行保持一致，禁止目录显示云端图标而其下属远端会话隐藏云端图标。

### 2.5 商业化文案硬规则 · Production Copy Standard

所有界面文案与功能一律按**商业化正式生产发布**标准交付，追求高度简洁克制；中英文（`zh` / `en`）locale 执行同一套规则，不得中文收敛而英文残留探针式标签（反之亦然）。

- **严禁 demo / 调试 / 测试性质文本**：禁止在界面（含菜单项、`label` 行、设置弹层、tooltip、徽标、aria-label 中可见解释句）出现 `demo` / `mock` / `debug` / `test` / `TODO` 标记、内部 UUID 或未封装的原始错误栈。
- **严禁状态探针与计数直拼**：禁止把开关状态或在线计数直接拼成说明标签，例如 `云端共享已开启` / `Cloud sharing on`、`其他在线设备：1` / `Other devices online: 1`、以及泛化的「`XX已开启`」状态句或「`标签：${count}`」计数句。开关状态交给开关控件本身表达；在线/同步状态优先融入克制的视觉信号（如头像右下角小尺寸在线状态点、语义色 token `--dsw-alias-state-success-primary` / `-warn-primary` / `-error-primary`）或不占额外行。
- **严禁英文状态码 / 内部枚举直出**：`auth_expired`、`restoring`、`reconnecting`、`linkState` 等内部枚举值必须经过 `zh` / `en` 成对用户文案映射；未知值回退到通用克制文案（如 `状态暂不可用` / `Status unavailable`），不得把原始 code 拼进可见文本。
- **信息层级对齐成熟商业产品**（Linear / Raycast / Cursor）：账号菜单等紧凑浮层以「身份（头像 + 名称，必要时真实邮箱副行）→ 分隔线 → 简洁图标操作项（仅异常时追加可操作的重连/登录项）」为主；状态补充说明放 `title` / `aria-label`（同样须简洁、本地化、无探针腔），不在正文堆解释性废话。
- **窄回归守卫规则规划**：随账号菜单整改同步在现有 `scripts/check-regression-guards.mjs` 设计不变量门禁中增加生产 UI 文案窄扫描（测试与 fixture 文件除外；守卫用例归入 `scripts/check-regression-guards.test.mjs`，不新造框架），按中英文同一规则集拦截：独立短状态标签 `…已开启`、共享探针短语（`云端共享已开启` / `Cloud sharing on` / `Cloud sharing enabled`）、在线设备计数标签（`其他在线设备` / `Other devices online`）、以及直接写入 `text` / `label` 或 JSX 可见文本的 snake_case 内部状态码。组件测试同步断言菜单不再渲染上述条目。为避免在菜单整改合入前误伤主干存量代码，该扫描须与菜单源码清理同 PR 启用。

---

## 3. Focus & Floating Elevation / 聚焦与悬浮阴影规范

对于聊天输入框（`[data-dsh-composer]`、`InputBar`、`.dsh-bots-group-composer`）等**承载输入与复合操作的抬升表面**，聚焦（`:focus-within`）应呈现**「被选中之后仿佛悬浮起来的阴影效果」**（floating / lifted elevation shadow），而不是高饱和彩色粗框或发光光环。

### 3.1 分层阴影结构（Matched-Slot 3-Tier Elevation Ladder）

采用三层方向性投影 + 克制中性细描边，且 **rest → hover → focus 三态保持完全一致的 shadow 槽位数量**，保证 CSS `box-shadow` 1-to-1 平滑插值、不跳变：

1. **Slot 1 — Hairline Rim（中性细描边）**：`0 0 0 0.5px` / `1px <neutral-border>`，三态仅做极克制的透明度/线宽微调（绝不用高饱和强调色）。
2. **Slot 2 — Tight Contact Shadow（紧贴接触影）**：小 Y 偏移 + 负扩散（spread），稳固表面边缘与画布的贴合锚点。
3. **Slot 3 — Mid Key Shadow（中层主投影）**：适度向下偏移与扩散，明确传达抬升高度。
4. **Slot 4 — Wide Diffused Ambient Shadow（宽柔环境悬浮影）**：静息态为 `0` 透明度占位，在 hover 与 focus 时柔和展开，营造轻盈「浮起」的立体感。
5. **Inner Light（内光，独立变量 `--dsh-composer-*-inner-light`）— Top Bevel Highlight（顶部微光斜边，仅 Dark / Glass 模式）**：`inset 0 1px 0 <soft-highlight>`，让深色或毛玻璃表面在抬升时自然捕捉环境顶光，清晰区分层级而不依赖亮色外框。

### 3.2 过渡与无障碍约束

- **过渡曲线**：`transition: box-shadow var(--ds-duration-panel) var(--ds-ease-spring-smooth)`（`220ms cubic-bezier(0.22, 1, 0.36, 1)`），`prefers-reduced-motion: reduce` 下自动归零。
- **禁止容器位移**：不使用 `transform: translateY(...)` 模拟抬升，避免影响内部 portal 弹窗定位与字体渲染清晰度。
- **键盘无障碍与输入模态区分**：普通按钮、链接、页签沿用 [focus.css](vendor/deepseek-harness/packages/client/ui-theme/src/styles/focus.css) 的 `:focus-visible` 键盘焦点环（指针点击时自动抑制）；复合输入框聚焦通过悬浮阴影 + 文本光标 + 微调中性细描边提供清晰可辨的焦点反馈；在关闭阴影的极简模式（[minimal.css](vendor/deepseek-harness/packages/client/ui-theme/src/styles/minimal.css)）下降级为中性边框加粗（`1px` → `1.5px var(--dsh-composer-border-hover, var(--dsw-alias-border-l4))`），同样不使用刺眼亮蓝外框。

### 3.3 规范 Token 配方（Canonical Recipes）

以下数值与 [design-platform.css](vendor/deepseek-harness/packages/client/ui-theme/src/styles/design-platform.css) 实现保持单一事实来源同步：

#### Base Light

```css
/* Rest */
--dsh-composer-border: rgba(17, 20, 26, 0.055);
--dsh-composer-border-hover: rgba(17, 20, 26, 0.095);
--dsh-composer-shadow:
  0 0 0 1px var(--dsh-composer-border, rgba(17, 20, 26, 0.055)),
  0 1px 3px -1px rgb(var(--dsh-shadow-rgb) / 0.025),
  0 4px 20px -4px rgb(var(--dsh-shadow-rgb) / 0.045),
  0 10px 24px -12px rgb(var(--dsh-shadow-rgb) / 0);
--dsh-composer-inner-light: inset 0 0 12px 1px rgba(255, 255, 255, 0.28);

/* Hover */
--dsh-composer-hover-shadow:
  0 0 0 1px rgba(17, 20, 26, 0.075),
  0 2px 5px -1px rgb(var(--dsh-shadow-rgb) / 0.055),
  0 7px 18px -4px rgb(var(--dsh-shadow-rgb) / 0.08),
  0 14px 30px -12px rgb(var(--dsh-shadow-rgb) / 0.045);
--dsh-composer-hover-inner-light: inset 0 0 12px 1px rgba(255, 255, 255, 0.34);

/* Focus (floating elevation) */
--dsh-composer-focus-shadow:
  0 0 0 1px rgba(17, 20, 26, 0.095),
  0 3px 8px -2px rgb(var(--dsh-shadow-rgb) / 0.065),
  0 11px 26px -6px rgb(var(--dsh-shadow-rgb) / 0.095),
  0 20px 44px -12px rgb(var(--dsh-shadow-rgb) / 0.085);
--dsh-composer-focus-inner-light: inset 0 0 12px 1px rgba(255, 255, 255, 0.40);
```

#### Base Dark

```css
/* Rest */
--dsh-composer-border: var(--dsw-alias-border-l1);
--dsh-composer-border-hover: var(--dsw-alias-border-l2);
--dsh-composer-shadow:
  0 0 0 0.5px var(--dsh-composer-border, var(--dsw-alias-border-l1)),
  0 1px 3px -1px rgb(0 0 0 / 0.24),
  0 4px 18px -2px rgb(0 0 0 / 0.32),
  0 12px 30px -12px rgb(0 0 0 / 0);
--dsh-composer-inner-light:
  inset 0 1px 0 var(--dsh-frame-ring-highlight),
  inset 0 0 12px 1px rgba(255, 255, 255, 0.25);

/* Hover */
--dsh-composer-hover-shadow:
  0 0 0 0.5px var(--dsw-alias-border-l2),
  0 3px 7px -2px rgb(0 0 0 / 0.30),
  0 10px 24px -6px rgb(0 0 0 / 0.42),
  0 16px 38px -14px rgb(0 0 0 / 0.22);
--dsh-composer-hover-inner-light:
  inset 0 1px 0 rgba(255, 255, 255, 0.09),
  inset 0 0 12px 1px rgba(255, 255, 255, 0.28);

/* Focus (floating elevation + top bevel highlight + frosted inner rim) */
--dsh-composer-focus-shadow:
  0 0 0 1px var(--dsw-alias-border-l2),
  0 4px 10px -2px rgb(0 0 0 / 0.34),
  0 14px 32px -8px rgb(0 0 0 / 0.50),
  0 22px 48px -14px rgb(0 0 0 / 0.40);
--dsh-composer-focus-inner-light:
  inset 0 1px 0 rgba(255, 255, 255, 0.13),
  inset 0 0 12px 1px rgba(255, 255, 255, 0.30);
```

#### 其他主题族与消费端约定

- **Solid Light / Dark（DSH 默认配色）**（[design-platform.css](vendor/deepseek-harness/packages/client/ui-theme/src/styles/design-platform.css)）、**Derived Families**（[derive.ts](vendor/deepseek-harness/packages/client/ui-theme/src/derive.ts)）、**Codex / Claude 内置皮肤**（[builtin-families.ts](vendor/deepseek-harness/packages/client/ui-theme/src/builtin-families.ts)）与 **Optical / Glass 材质**（[optical-material.ts](vendor/deepseek-harness/packages/client/ui-theme/src/optical-material.ts)）均复用同一套 3 层方向性悬浮阶梯（Dark / Glass 的内光保留 `inset 0 1px 0` 顶部高光）。
- **主输入框消费端**（[InputBar.module.css](vendor/deepseek-harness/packages/client/ui-conversation/src/client/skeleton/InputBar.module.css)）：`.card:not(.cardWorkspaceTrigger):focus-within` 将 `--dsh-composer-shadow` 与 `--dsh-composer-hover-shadow` 映射至 `var(--dsh-composer-focus-shadow, var(--dsw-elevation-prominent))`。
- **大肥鱼群聊输入框**（[bots-panels.css](vendor/dsh-whale/src/client/styles/bots-panels.css)）：`.dsh-bots-group-composer` 直接复用 `--dsh-composer-hover-shadow` 与 `--dsh-composer-focus-shadow`。
- **描边由模糊层自己画**：表面把 `backdrop-filter` 放在 `::before` 上时，描边与投影也写在同一个 `::before` 上；留在宿主上会被模糊层盖掉圆弧处的抗锯齿像素，弧线比直边细。因此 `--dsh-composer-*-shadow` 只含描边与外投影（画在模糊层上），`inset` 内光放在 `--dsh-composer-*-inner-light`（画在模糊层下）。宿主必须裁剪内容（`overflow: hidden / auto`）时画不出外描边，才保留在宿主上。
- **1x 屏的 1px 描边**：`--dsh-composer-rim-feather`（[gradient-shadow-text.css](vendor/deepseek-harness/packages/client/ui-theme/src/styles/gradient-shadow-text.css)）在外侧补半像素同色淡边，让圆弧连续；高分屏不启用。
- **极简无阴影降级**（[minimal.css](vendor/deepseek-harness/packages/client/ui-theme/src/styles/minimal.css)）：`[data-composer-card]:focus-within` 从 `1px` 中性边框平滑过渡到 `1.5px` 中性 `--dsh-composer-border-hover`（回退 `--dsw-alias-border-l4`），不画蓝色粗框。

### 3.4 阴影几何与单描边卫生（Shadow Geometry & Single-Stroke Hygiene）

- **禁止透明边框内缩 + 外阴影**：需要水平内缩且带有外 `box-shadow` 的行、导航项与卡片（如侧栏会话行、面板入口、大肥鱼卡片）必须使用 `margin-inline` 实现内缩，禁止使用 `border-inline: ... solid transparent` + `background-clip: padding-box`（否则外阴影画在 border-box 外沿，与被裁切到 padding-box 的底色脱节，在左右边缘形成悬浮黑线）。
- **禁止父容器贴边硬切阴影**：承载选中态或悬浮态外阴影的列表、折叠容器与标签栏（使用 `overflow: hidden` 或 `clip-path: inset(...)` 时），在展开/可见态须保留足够的阴影溢出空间（padding 或负向 `clip-path` 留白），避免模糊阴影被贴边切出硬边线。
- **禁止双重/三重描边叠加**：单个元素只保留一层边界表达，不得同时叠画 CSS `border`、`box-shadow` 描边层（如 `--dsw-elevation-stroke` 或 `0 0 0 1px`）与 `:focus-visible` `outline` 造成双色、加粗黑边或蓝边。

---

## 4. Anti-Patterns / 禁止做法（What NOT to Do）

| 禁止做法（Don't） | 原因 | 正确做法（Do） |
| --- | --- | --- |
| 给输入框聚焦加高饱和亮蓝粗框（如 `0 0 0 1.5px var(--dsw-alias-state-business-primary)`） | 用力过猛、边界生硬、持续吸引视觉注意力 | 保持 `1px` 中性/微冷灰细描边，仅做小幅透明度加深 |
| 给输入框或大卡片加厚重彩色发光光环（如 `0 0 0 3.5px / 4.5px rgba(37, 99, 235, 0.16~0.25)`） | 像表单报错或过度强调的广告条，破坏安静工作台气质 | 使用多层柔光方向性悬浮阴影（contact + key + diffused ambient） |
| 在极简模式用 `!important` 强制 `outline: 2px solid <blue>` 包裹输入框 | 覆盖主题层级并产生刺眼蓝框 | 仅用 `1.5px` 中性 `--dsh-composer-border-hover` 提示聚焦 |
| rest / hover / focus 三态 `box-shadow` 数量不一致 | 浏览器无法逐层插值，导致聚焦时阴影突然闪烁或跳变 | 保持相同槽位数（静息态用 `alpha = 0` 占位） |
| 用 `transform: translateY(-2px)` 做输入框聚焦上浮 | 引起文字发虚、布局抖动及内部弹窗定位偏移 | 纯光学阴影抬升，保持容器几何位置稳定 |
| 浅色模式堆叠过高不透明度的脏黑投影，或深色模式只加黑影不加顶边微光 | 浅色显脏笨重；深色暗上加暗、缺乏清晰抬升边缘 | 浅色保持低 alpha 冷蓝灰影；深色配 `inset 0 1px 0` 柔光顶边 |
| 在带外 `box-shadow` 的元素上用 `border-inline: ... solid transparent` + `background-clip: padding-box` 做内缩 | 外阴影绘制在 border-box 外沿、与 padding-box 底块脱节，左右出现悬空黑线 | 使用 `margin-inline` 实现内缩，让外阴影紧贴卡片可视边缘 |
| 在列表、折叠区或标签栏上贴边使用 `overflow: hidden` / `clip-path: inset(0)` 裁切子项外阴影 | 柔和模糊阴影被父容器边界生硬切断，形成暗边或残缺投影 | 在展开/可见态预留阴影溢出空间（padding 或负向 `clip-path` 留白），仅在收起动画态裁切 |
| 在同一元素上同时叠画 CSS `border`、`box-shadow` 描边层（如 `--dsw-elevation-stroke`、`0 0 0 1px`）与 `:focus-visible` `outline` | 产生双重/三重加粗边线、双色描边或视觉脏边 | 统一单一描边来源（如 `border: 0` 配 `--dsw-elevation-stroke`，或单层 `border` + 克制底色/阴影） |
| 在任何主题或背景材质（含 Solid）下给输入框底部次级控件（`+`、模式、模型选择）加静息态实心底色或描边框 | 整排选项被生硬圈起、视觉沉重杂乱，削弱主行动按钮层级 | 静息态透明无描边融入输入框，仅在 hover / active / `aria-expanded="true"` 显示柔和浅底并保留 `:focus-visible` |
| 弹出菜单触发器无法二次点击收回，或因编辑区聚焦/异步状态追踪提前清掉触发源与 `aria-expanded` | 再次点击同一触发器反复重开而非收回，破坏交互直觉与无障碍状态同步 | 保持触发源及 `aria-expanded` 与实际开闭态严格同步，再次点击同一触发器立即收回菜单 |
| 在带文字或「图标 + 文字」标签的菜单/浮层触发器、胶囊（pill）或芯片（chip）尾部添加装饰性上下小箭头（`^` / `v` / `▾` / `IconChevronUp` / `IconChevronDown`） | 制造冗余视觉噪声，破坏输入框、工具栏与顶栏的安静克制气质 | 省略尾部小箭头，仅通过 `hover` / `active` / `aria-expanded="true"` 柔和浅底与 `:focus-visible` 焦点环传达可点击性（纯图标按钮、折叠/树节点、右钻取箭头与带框表单 `<select>` 除外） |
| 在账号菜单/弹层用 `label` 行直拼 `云端共享已开启`、`其他在线设备：1`（英文同理） | 像 demo / 联调探针面板，把内部状态与计数裸露给用户，破坏商业产品信任感 | 在线/共享状态融入头像状态点或不占位；菜单仅保留身份与必要操作入口，异常时提供单条可操作恢复项 |
| 把 `auth_expired` 等英文状态枚举或 `demo`/`debug` 标记直接渲染为界面文本 | 内部实现细节泄漏，中英文 locale 不一致 | 统一映射为简洁的 `zh` / `en` 用户文案，未知枚举回退到通用本地化提示 |

---

## 5. Tokens, Typography & Radii / 色彩、排版与圆角速览

- **Color Tokens**：静态原色与 Light / Dark 语义变量唯一源为 [design-platform.css](vendor/deepseek-harness/packages/client/ui-theme/src/styles/design-platform.css)；无法直接引入 `ui-theme` 的宿主壳层通过 `npm run generate:tokens` 生成镜像 [dsh-webui-tokens.css](src/shared/dsh-webui-tokens.css)，禁止手写散落色值。
- **Typography**：正文默认系统无衬线栈（`-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif`），代码使用等宽栈（`'SF Mono', 'JetBrains Mono', 'Fira Code', Consolas, ...`），品牌字标使用 `Montserrat`。字重按角色区分，不在常规内容滥用粗体；中间字重（如 Figma `510`）统一归整为 `500`。
- **Radii & Shell Geometry**：遵守统一的同心圆壳层几何与圆角尺度（[base.css](vendor/deepseek-harness/packages/client/ui-theme/src/styles/base.css)）：
  - **Windows / macOS / Linux** 常态窗口统一使用外框圆角 `20px`、工作区 inset `6px`、工作区圆角 `14px`（Windows 与 macOS/Linux 一致采用透明窗 + CSS 自绘 `20px` 外轮廓）。最大化或全屏时窗口外框圆角 `0px`，工作区 inset `6px`，工作区圆角收敛为 `8px`。
  - **顶部会话标签** 各平台统一使用 `6px` 圆角（`--dsh-tab-radius: var(--dsw-radius-compact)`）。标签与工作区均采用 `corner-shape: round`，激活标签与下方工作区共用同一背景色事实源（`--dsh-chrome-tab-active-bg` 始终对齐 `--dsh-workspace-surface-bg`，并搭配与工作区一致的 `0.5px` 内描边与渐变磨砂），侧栏选中会话保持独立平面底色。未选中与悬停态按工作区底色单调插值（透明壁纸模式悬停保留柔和交互底色），确保任意主题与材质下均满足 `顶栏 < 未选中 < 悬停 < 激活 === 工作区`。普通会话在标签标题前和侧栏卡片第二行显示运行位置，队友在头像右下角显示位置角标。
  - **组件尺度**：输入框 `--dsw-radius-composer: 20px`，炫光外框 `--dsw-radius-composer-frame: 24px`，弹出层 `12px`，控件/行 `8px`，徽章 `4px`。最小交互目标 `24px`，触控目标 `44px`。

---

## 6. Canonical Reference Map / 规范与实现索引

- 主题与语义 Token 源：[design-platform.css](vendor/deepseek-harness/packages/client/ui-theme/src/styles/design-platform.css)、[base.css](vendor/deepseek-harness/packages/client/ui-theme/src/styles/base.css)、[focus.css](vendor/deepseek-harness/packages/client/ui-theme/src/styles/focus.css)、[material.css](vendor/deepseek-harness/packages/client/ui-theme/src/styles/material.css)、[minimal.css](vendor/deepseek-harness/packages/client/ui-theme/src/styles/minimal.css)
- 派生主题与光学材质：[derive.ts](vendor/deepseek-harness/packages/client/ui-theme/src/derive.ts)、[builtin-families.ts](vendor/deepseek-harness/packages/client/ui-theme/src/builtin-families.ts)、[optical-material.ts](vendor/deepseek-harness/packages/client/ui-theme/src/optical-material.ts)
- 输入框聚焦样式消费端：[InputBar.module.css](vendor/deepseek-harness/packages/client/ui-conversation/src/client/skeleton/InputBar.module.css)、[bots-panels.css](vendor/dsh-whale/src/client/styles/bots-panels.css)
- 宿主壳层 Token 镜像：[dsh-webui-tokens.css](src/shared/dsh-webui-tokens.css)
- 远程伴侣（ChisaCode Remote）子项目独立设计文档：[vendor/chisacode-remote/docs/design.md](vendor/chisacode-remote/docs/design.md)
