# 贡献指南

中文 | [English](CONTRIBUTING.en.md)

从[源码启动说明](README.zh-CN.md#从源码运行)开始。首次运行 `npm run setup` 会安装本地 pre-commit 钩子；只需启用钩子时可运行 `npm run hooks:install`。

## DSH 生态兼容

鲸屿是 DeepSeek Harness（DSH）的桌面客户端。支持相应 DSH 版本和 Web 环境的通用插件，应能用同一份插件包在鲸屿完成原来的操作。本地会话不应依赖鲸屿云登录或大肥鱼队友。

- **保留扩展入口。** 优先使用 DSH 的 Cordis 服务、事件和界面扩展位。改侧栏、输入框或设置页时，保留第三方插件的操作入口。兼容问题优先在宿主适配层解决，只有桌面专属功能才应依赖桌面接口。
- **保留用户选择。** 导入、重载和升级要保留配置和启停状态，不改写原生 DSH 目录。已内置的功能不要重复加载同类插件。本地安装不代表云端也可用。
- **比较同一操作。** 升级 DSH 或修改扩展入口时，对照[上游版本记录](vendor/harness-upstream.json)核实实际运行的 DSH 版本。在同版本的原生 `dsh web` 和鲸屿中，用各自独立的配置运行同一份插件。例如，修改菜单后从菜单执行命令；修改加载逻辑后重启并调用工具。报告差异时注明插件版本、运行环境和结果。

## 验证与提交

使用工作分支提出 PR，说明需求、改动和验证结果，由维护者决定是否合入 main。开发 CI 自动运行。本地只做改动相关的检查；影响界面、安装或数据时，还要核对真实操作结果。

- `npm run check` 对应 CI 的 `tools` 检查；`npm test` 覆盖产品行为，`npm run test:tools` 覆盖工具。
- 改动 `.github/workflows/` 或 `.github/actions/` 时，CI 的 `workflow-lint` 任务会执行 `actionlint` 和 `zizmor --offline --config .github/zizmor.yml .github/workflows .github/actions`。本地也可按需运行这两项检查。
- 文档改动运行 `npm run docs:check`。改动[移动网页](tools/mobile-web-qa/README.md)或[内置模块](vendor/README.md)时，按对应说明选择检查。
- 仅在计划发版时，在同一个 PR 更新版本和发布说明。main 检查成功后，由维护者手动触发 Release workflow 分发。

## 文档归属

每项说明只维护一处，其他页面链接过去。用户操作写在 [README](README.zh-CN.md)，贡献约定写在本页，模块细节写在模块目录。中英文入口同步更新。版本和构建要求引用配置文件，历史发布说明只描述对应版本。

通过 [Bug 模板](.github/ISSUE_TEMPLATE/bug_report.yml)报告问题。请勿公开凭据或用户私人数据。贡献按本仓库的 [MIT 许可证](LICENSE)发布。
