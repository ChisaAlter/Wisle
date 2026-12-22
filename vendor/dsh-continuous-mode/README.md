# dsh-continuous-mode

Wisle 第一方内置的「持续模式 / 持续质量模式」插件（基于上游 [KaFuuChino2006/dsh-continuous-mode](https://github.com/KaFuuChino2006/dsh-continuous-mode) v1.13.2，MIT 许可）。

## 核心能力

- **原生模型菜单纯开关**：在 Wisle 模型菜单中平级新增「`∞ 持续模式`」原生 Switch 开关，完整保留原生「模型」「推理等级」「智能体团队协作」行；开启态在输入框模型触发器上显示克制的 `∞ 持续` / `∞ 复核` 标识。
- **正交解耦设计**：持续模式专注管理自主 Goal 立项、多轮持续工作与独立质量复核，不篡改用户自选的推理等级，也不强制代开/关闭智能体团队协作（仅当用户已开启团队协作时附带共享任务板配合指引）。
- **AI 自主立项与多轮深耕**：默认由用户手动开启（可在 **设置 → 插件 → dsh-continuous-mode** 启用 `autoEnable` 允许 AI 在复杂任务中按需自主开启）。开启后由 AI 自行判断是否需要立项并撰写原生 Goal，由 DSH 原生 `goal-round-driver` 驱动多轮持续推进。
- **全新上下文只读盲审**：工作 Goal 完成后，通过 DSH `agents.create`（`setup(ctx, child)`）创建独立只读沙箱 reviewer（`subagent/descriptor` v3、`sandbox/mode = read-only`、`approval/policy = never`、`subagent/catalog` 登记），将阻塞缺陷与可选改进/创新建议分离；阻塞项自动建整改 Goal，终局结论直送主 Agent；任何复核异常均 fail-closed 安全关闭。
- **外部避让钩子**：保留 `Symbol.for('dsh.continuous-mode.ownership.v1')` 进程内归属登记，不内置 `contrib/dsh-task-reliability`。

## 桌面端集成说明

详见 [DESKTOP-FORK.md](DESKTOP-FORK.md)。
