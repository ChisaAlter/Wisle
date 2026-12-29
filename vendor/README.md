# Wisle bundled modules

Use this index to find the code that owns a desktop feature. [provenance.json](provenance.json) records the origin, build inputs and consistency checks for each tree. The [DSH compatibility guide](../CONTRIBUTING.en.md#dsh-ecosystem-compatibility) applies to desktop integration changes.

| Tree | Desktop role | Source or integration notes |
| --- | --- | --- |
| `chisacode-remote/` | Phone pairing and remote daemon | [Desktop changes](chisacode-remote/DESKTOP-FORK.md) · [AGPL distribution](chisacode-remote/AGPL-SHIPPING.md) |
| `deepseek-harness/` | DSH host, CLI and Web UI | [Pinned revision](harness-upstream.json) · [Sync steps](deepseek-harness/DESKTOP-FORK.md#upstream-sync-steps) · [GUI contracts](deepseek-harness/DESKTOP-FORK.md#gui-contract-invariants) · [Runtime layout](deepseek-harness/DESKTOP-FORK.md#runtime-instance-layout) · [Fork checks](../src/shared/harness-desktop-forks.js) |
| `dsh-acp/` | ACP coding agents and Agent Teams | [Source at the repository root](../dsh-acp/) · [Desktop registration](../src/main/dsh-acp-agents-desktop.js) |
| `dsh-cloud-v2/` | Cloud v2 execution target switcher, transfer UX, and account settings | [Plugin](dsh-cloud-v2/README.md) · [Client source](dsh-cloud-v2/src/client/) · [Client build](../scripts/build-dsh-cloud-v2-client.mjs) |
| `dsh-continuous-mode/` | Persistent quality mode with independent read-only review | [Desktop changes](dsh-continuous-mode/DESKTOP-FORK.md) · [Desktop registration](../src/main/dsh-continuous-mode-desktop.js) |
| `dsh-deepseek-tools/` | Speech synthesis, transcription and OCR | [Model tools](dsh-deepseek-tools/README.md) |
| `dsh-engineering-policy/` | Engineering guidance for coding presets | [Plugin](dsh-engineering-policy/lib/) · [Desktop registration](../src/main/dsh-engineering-policy-desktop.js) |
| `dsh-im/` | Messaging channels in the Remote panel | [Desktop changes](dsh-im/DESKTOP-FORK.md) · [Notices](dsh-im/THIRD_PARTY_NOTICES.md) |
| `dsh-pad/` | Scratch pads, bundled as a prebuilt snapshot | [Upstream package](dsh-pad/README.md) |
| `dsh-platform-session/` | Embedded DeepSeek Platform session bridge | [Host service](dsh-platform-session/README.md) |
| `dsh-remote/` | SSH machines, remote workspaces and file mirrors | [Desktop changes](dsh-remote/DESKTOP-FORK.md) |
| `dsh-shared/` | Shared host utilities for plugins | [ES modules](dsh-shared/lib/) |
| `dsh-task-control/` | Work inspection and admission during quit and update | [Control API](dsh-task-control/README.md) · [Integration](dsh-task-control/DESKTOP-FORK.md) |
| `dsh-usage-panel/` | Usage statistics in Settings | [Vendoring notes](dsh-usage-panel/VENDOR.md) |
| `dsh-whale/` | Whale Bots, the personal assistant and task tools | [Runtime](dsh-whale/README.md) · [Client source](dsh-whale/src/client/) · [Client build](../scripts/build-dsh-whale-client.mjs) |
| `dshmarket/` | Attribution only. Wisle supplies its own marketplace. | [Origin and replacement](dshmarket/DESKTOP-FORK.md) |

Run `npm run check:vendor` from the repository root to check the registrations and tracked artifacts. For an intentional update to a rebuild-derived registration, `node scripts/check-vendor-provenance.mjs --record <dir>` runs the registered build before recording the result. Edit sources, not generated bundles.
