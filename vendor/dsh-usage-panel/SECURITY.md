# Security Policy

## Reporting a vulnerability

Please use this repository's private vulnerability-reporting form under the GitHub **Security** tab when it is available. If it is unavailable, open a minimal issue asking the maintainer for a private contact channel; do not include exploit details in that issue.

请优先通过 GitHub **Security** 页面中的私密漏洞报告功能联系维护者。如果该入口不可用，请只创建一个不含利用细节的简短 issue，请求私下沟通渠道。

Never include DeepSeek API keys, session contents, raw logs, or unredacted usage data in a report.

报告中不要附带 DeepSeek API key、会话内容、原始日志或未脱敏用量数据。

## Scope

Security fixes target the latest version on the default branch.

Usage scans read local session logs. The desktop [repair action](VENDOR.md#session-logs) requires user initiation and applies to failed sessions from the current scan. The plugin keeps RPC on loopback and makes no outbound network calls.

Report unauthorized log changes, disclosure of session contents or access outside the local RPC boundary through the private channel above.

## Supported versions

Only the latest released version on npm (`dsh-usage-panel@latest`)
receives security fixes. Older versions may receive fixes at the
maintainer's discretion.

仅最新发布的 npm 版本（`dsh-usage-panel@latest`）接收安全修复。旧版本是否修复由维护者酌情决定。
