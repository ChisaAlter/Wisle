# Wisle

Electron desktop shell under `src/`, `mobile/`, and `scripts/` wrapping provenance-pinned `vendor/deepseek-harness`.

## Validation

- `npm run setup`: bootstrap deps and `.githooks` hooks
- `npm run check`: `tools` CI parity (lint, docs, guards, vendor, generated, unused, tests, mutation, typecheck)
- `npm run typecheck:whale-ui`: Whale UI typecheck (after `npm run prepare:whale-ui`)
- `npm test`: product behavior tests

See [CONTRIBUTING.md](CONTRIBUTING.md) for PR guidelines.
