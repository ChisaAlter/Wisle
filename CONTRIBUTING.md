# 贡献指南

中文 | [English](CONTRIBUTING.en.md)

从[源码启动说明](README.zh-CN.md#从源码运行)开始。首次运行 `npm run setup` 会安装本地 `pre-commit` 钩子；只需启用钩子时可运行 `npm run hooks:install`。

根目录依赖一律使用 npm，只维护 `package-lock.json`。pnpm 是 `vendor/deepseek-harness`、`src/whale-ui` 和桌面插件运行时的内部工具；前两者各自维护 lockfile，插件 profile 在运行时生成自己的 lockfile。不要用 pnpm 安装根目录依赖，也不要提交根级 pnpm lockfile。

## DSH 生态兼容

鲸屿是 DeepSeek Harness（DSH）的桌面客户端。支持相应 DSH 版本和 Web 环境的通用插件，应能用同一份插件包在鲸屿完成原来的操作。本地会话不应依赖鲸屿云登录或大肥鱼队友。

- **保留扩展入口。** 优先使用 DSH 的 Cordis 服务、事件和界面扩展位。改侧栏、输入框或设置页时，保留第三方插件的操作入口。兼容问题优先在宿主适配层解决，只有桌面专属功能才应依赖桌面接口。
- **保留用户选择。** 导入、重载和升级要保留配置和启停状态，不改写原生 DSH 目录。已内置的功能不要重复加载同类插件。本地安装不代表云端也可用。
- **比较同一操作。** 升级 DSH 或修改扩展入口时，对照[上游版本记录](vendor/harness-upstream.json)核实实际运行的 DSH 版本。在同版本的原生 `dsh web` 和鲸屿中，用各自独立的配置运行同一份插件。例如，修改菜单后从菜单执行命令；修改加载逻辑后重启并调用工具。报告差异时注明插件版本、运行环境和结果。

## 验证与提交

使用工作分支提出 PR，说明需求、改动和验证结果，由维护者决定是否合入 main。PR、`merge_group`、`main` 提交与手动 `workflow_dispatch` 均由两条独立门禁验证：`Core CI`（`Core Gate`，Ubuntu：静态门禁、Launcher UI 与 Whale UI 检查、Harness 分片、`linux-unit` 桌面单元测试、Web E2E、Android）与 `Windows CI`（`Windows Gate`，Windows：原生脚本契约、W0/W1 Harness、以及并行拆分的 `windows-unit` 2 分片、`windows-electron-qa` 与 `windows-packaging`）。`main` 推送通过 `resolve-ci-base-sha.mjs` 自动选择最近一次绿色运行的提交作为增量基线（无可用绿色基线时 fail-closed 回退全量）；手动 `workflow_dispatch` 触发全量验证（`Windows CI` 可选 `include_packaging`）。完整全平台矩阵与覆盖审计在 `Nightly CI` 定期运行。Harness 分片只调度 `wisle-shipped` 测试归属下的套件（Windows 只跑 W0/W1 子集），Web E2E 运行 `ci-core.yml` 桌面 Web 合成清单中的文件；为随附包新增测试目录或新增桌面 Web E2E 时，须同步确认规划器归属与 `ci-core.yml` 清单已收录。本地只做改动相关的检查；影响界面、安装或数据时，还要核对真实操作结果。

- **本地钩子分层**：`pre-commit` 仅检查已暂存内容（合并冲突标记、敏感信息扫描、暂存区 ESLint），保持秒级反馈；可选的 `pre-push` 钩子可通过 `WISLE_PRE_PUSH=1` 或 `node scripts/install-hooks.mjs --enable-pre-push` 启用（执行 `docs:check`、`check:guards`、`check:generated`），设置 `WISLE_SKIP_PRE_PUSH=1` 或 `WISLE_PRE_PUSH=0` 可临时跳过。CI 的 `Core CI` 仍强制执行完整门禁。
- `npm run check` 对应 `Core CI` 的 `tools` 检查；`npm test` 覆盖产品行为，`npm run test:tools` 覆盖工具。
- checkJs 类型基线的消减、配额与收紧流程见[类型基线消减计划](docs/maintenance/typecheck-baseline.md)；收紧后的基线与源码修复同批提交。
- 改动 `.github/workflows/` 或 `.github/actions/` 时，`Core CI` 的 `workflow-lint` 任务会执行 `actionlint` 和 `zizmor --offline --config .github/zizmor.yml .github/workflows .github/actions`。本地也可按需运行这两项检查。
- 文档改动运行 `npm run docs:check`。改动[移动网页](tools/mobile-web-qa/README.md)或[内置模块](vendor/README.md)时，按对应说明选择检查。
- 仅在计划发版时，在同一个 PR 更新版本和发布说明。main 的 `Core Gate` 与 `Windows Gate` 均通过后，由维护者先在 main 手动触发 `Build Release Candidate`（生成不可变候选清单），再触发 `Release` 分发。`primary` 候选构建在构建前会校验 `package.json` 版本严格高于最新已发布桌面 tag，漏 bump 或非更新版本直接失败；`Release` 发布前同样 fail-closed 校验版本新旧，只有同一源提交已发布 Release 的重复触发才幂等跳过且不覆盖产物（`macos-supplement` 候选用于补发已发布版本的 Mac 包，不要求版本高于最新 tag）。

## 文档归属

每项说明只维护一处，其他页面链接过去。用户操作写在 [README](README.zh-CN.md)，贡献约定写在本页，模块细节写在模块目录。中英文入口同步更新。版本和构建要求引用配置文件，历史发布说明只描述对应版本。

通过 [Bug 模板](.github/ISSUE_TEMPLATE/bug_report.yml)报告问题。请勿公开凭据或用户私人数据。贡献按本仓库的 [MIT 许可证](LICENSE)发布。
