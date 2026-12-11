# Wisle

Electron desktop shell (`src/`, `mobile/`, `scripts/`) wrapping provenance-pinned `vendor/deepseek-harness`.

## Validation

- `npm run setup`: bootstrap dependencies and `.githooks` hooks
- `npm run check`: local `tools` CI parity (lint, docs, guards, vendor, generated, unused, tools, mutation, typecheck)
- `npm test`: product behavior tests
- `npm run package:mobile-spa`: package mobile SPA bundle

See [CONTRIBUTING.md](CONTRIBUTING.md) for PR guidelines.
