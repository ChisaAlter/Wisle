# 贡献指南

中文 | [English](CONTRIBUTING.en.md)

使用工作分支提出 PR，在描述中说明需求、变化和相关验证。由维护者确认合入 main。开发 CI 自动运行；需要发版时在同一个 PR 更新版本与发布说明，main 检查成功后自动分发。

首次开发可运行 `npm run setup` 初始化环境并自动启用 `.githooks` pre-commit 钩子（也可单独运行 `npm run hooks:install`）。本地运行与改动相关的已有检查：`npm run check` 对应完整的 `tools` CI 工具链检查，`npm test` 是产品行为测试，`npm run test:tools` 是工具测试。改动 `mobile/web` 时，可本地运行 `node --test "mobile/web/**/*.test.js"` 与 `npm run package:mobile-spa` 验证模块版本戳、构建归档与 SHA-256 清单（无需接触 VPS）；线上发布由 `.github/workflows/deploy-mobile-spa.yml`（调用 `npm run deploy:mobile-spa` 与一次性服务器配置片段 `deploy/nginx/dshd-app.conf`）完成。改动 `.github/workflows/` 或 `.github/actions/` 时，可在本地按需运行 `actionlint` 与 `zizmor --offline --config .github/zizmor.yml .github/workflows .github/actions`（CI 的 `workflow-lint` 任务会自动校验）。真实 UI、安装或数据行为按本次影响实际观察，不要求在本机复制整个 CI，也不要求填写候选验收或签字记录。

Bug 请提供版本、复现步骤和相关日志。不要公开提交凭据或用户私人数据。贡献按本仓库 MIT 许可证发布。
