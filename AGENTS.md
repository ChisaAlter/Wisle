# Wisle

Electron desktop shell under `src/`, `mobile/`, and `scripts/` wrapping provenance-pinned `vendor/deepseek-harness`.

## Validation

- `npm run setup`: bootstrap dependencies and `.githooks` pre-commit hooks
- `npm run check`: local `tools` CI parity (lint, docs, guards, vendor, generated, unused, tool tests, mutation, typecheck)
- `npm test`: product behavior tests
- `npm run package:mobile-spa`: verify/package mobile SPA bundle

See [CONTRIBUTING.md](CONTRIBUTING.md) for PR guidelines.
