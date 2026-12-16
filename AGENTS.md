# Wisle (`src/`, `mobile/`, `scripts/`, `vendor/deepseek-harness`)

- `npm run setup`, `npm run check`, `npm run typecheck:whale-ui` (after `prepare:whale-ui`), `npm test` ([DSH compatibility & PRs](CONTRIBUTING.md))
- mobile/android: `bash gradlew :protocol:test :app:testDebugUnitTest :app:lintRelease :app:assembleRelease`
- UI ([DESIGN.md](DESIGN.md)): restrained states (floating shadow, no loud rings); equal top/bottom clearance in single-line controls (offset 1px rings; padding-top <= padding-bottom)
