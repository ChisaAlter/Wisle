# dsh-cloud-v2

First-party thin declarative Cordis UI plugin for Wisle Cloud v2.

## Architecture

- Consumes the privilege-split `window.shell.cloudV2` preload bridge (zero tokens or secrets in renderer).
- Installs the unified `EnvironmentRegistry` (`src/shared/env-client`) on `globalThis.__DSH_ENV_REGISTRY__`, `globalThis.__DSH_TRANSPORT__`, and `globalThis.__DSH_FILE_UPLOAD__`.
- Enforces atomic UI hydration invariants (I1–I5) via `awaitHydrated()` (`src/shared/env-client/hydration-barrier.js`) before opening the verified destination. The environment control reflects progress and the resulting location.
- The Workspace Controller merges live target rows, archives and pins when it applies each local follow frame, including on streams opened before cloud sign-in. Disconnect removes the target's contribution. Unloading the plugin releases the projection.
- On desktop reload, a saved remote selection waits for the first live or offline catalog. Local browsing stays available. Navigation, sign-out, a failed probe or the catalog timeout ends the wait without waking a sleeping runtime.
- Ordinary drafts show the target switcher beside the workspace (`conversation.hero.options`), without a status dot. Active sessions and Whale teammates keep their composer dock trigger (`conversation.composer.dock.leading`) and transfer controls.
- Provides the commercial Settings section (`账号`), in-flow session errors and recovery actions (`conversation.input.dock`), explicit transfer decisions (`shell.overlay`), and tab/sidebar target badges. Workspace and General groups show a blue cloud for peer devices and cloud targets, with the actual target name on hover and for screen readers. Local rows reserve no badge space.
- The account menu stays above its launcher. Long device lists scroll beneath the sharing controls and use the same desktop and laptop icons as account settings. Sign-in, account details, and connection retries have distinct recovery icons. An invalid external cloud address keeps one error outline that thickens on focus.

## Build & Tests

- Build client bundle: `npm run prepare:dsh-cloud-v2-client -- --force --no-minify`
- Run tests: `node --test "vendor/dsh-cloud-v2/tests/**/*.test.mjs"`
