# dsh-continuous-mode — Desktop Fork Deltas

Upstream: [KaFuuChino2006/dsh-continuous-mode](https://github.com/KaFuuChino2006/dsh-continuous-mode) `v1.13.2` (MIT).

## Wisle First-Party Integration Changes

1. **Orthogonal decoupling**:
   - Removed forced `reasoningEffort` boosting/re-applying/restoring (`status().reasoningBoosted` remains `false` for wire compatibility).
   - Removed `agentTeams` from hard `inject` and removed forced `agentTeams.setEnabled(agent, true/false)`. The plugin optionally reads `ctx.get('agentTeams')?.isEnabled(agent)` and appends shared-board guidance only when the user already enabled Agent Teams.
2. **Wisle native 4-row model menu UI (`client.js`)**:
   - Replaced the custom reasoning slider, Canvas crystal tube, `MutationObserver` DOM folding, and bottom pause strip with a single native `34px` `role="switch"` menu row (`∞ 持续模式` + Wisle Switch tokens).
   - Preserves native `模型` / `推理等级` / `智能体团队协作` rows untouched.
   - Uses `--dsw-alias-*` / `--dsh-*` tokens, `body[data-ds-dark-theme]` / `[data-dsh-theme]` scoping, and removes all disallowed `font-weight: 650` declarations.
   - `conversation.input.model.label` preserves the native model name/badge and appends a subtle `∞ 持续` / `∞ 复核` marker only while enabled in trigger placement.
3. **Companion exclusion**:
   - Excluded `contrib/dsh-task-reliability` (conflicts with Wisle's `/task`, `dsh-task-control`, `vendor/dsh-shared`, and DSH native `llm-retry` / `goal-round-driver` / `repeat-tool-reminder`) and `preview.png`.
   - Retained `Symbol.for('dsh.continuous-mode.ownership.v1')` for external companion interoperability; defaulted profile lookup to `'web'` with neutral `inspectCompanion()` messaging when absent.
4. **Packaging, security, and Windows reliability hardening**:
   - Declared `peerDependencies: { "@deepseek-ai/schemastery": "^3.18.2" }` so `stageDesktopPluginRuntime` links Schemastery in packaged builds.
   - Explicitly registered `/continuous-mode/api-v2` with `auth: 'required'` and enforced `peer.principal.kind === 'owner'` when peer context is supplied.
   - Added bounded retry + `.tmp` cleanup for Windows `rename()` in state persistence (`lib/state-io.js`).
   - Fixed Windows `cleanupReviewer` race by releasing and awaiting reviewer cleanup before `stopAfterReview` on failure/error paths, tracking cleanup promises in `cleanupTasks`, and passing `{ recursive: true, force: true, maxRetries: 5, retryDelay: 50 }` to `rm()`.
   - Optionally integrates with `ctx.get('desktopTaskAdmission')` to guard review/rework launches and register active blind-review runs against desktop quit/update locks.
   - Split server logic into `lib/{policies,verdict,state-io,reviewer}.js` to satisfy Wisle ESLint complexity and file-size budgets.
