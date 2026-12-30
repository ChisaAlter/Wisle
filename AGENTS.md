# Wisle (`src/`, `mobile/`, `scripts/`, `vendor/deepseek-harness`)

- `npm run setup`, `check`, `typecheck:whale-ui` (post `prepare:whale-ui`), `test` ([PRs](CONTRIBUTING.md))
- Android: `bash gradlew :protocol:test :app:testDebugUnitTest :app:lintRelease :app:assembleRelease`
- UI ([DESIGN.md](DESIGN.md)): `pt<=pb` symmetry; cross-mode topbar/sidebar SSOT; theme CSS in `[data-dsh-theme]` (no bare `:not([data-dsh-skin])`); never weaken audits; production copy only—no demo/debug/status-probe labels
