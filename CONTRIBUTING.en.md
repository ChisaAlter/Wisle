# Contributing

[中文](CONTRIBUTING.md) | English

Use a work branch and PR. Explain the requested behavior, the changes and relevant validation. The maintainer decides whether to merge. Development CI runs automatically; bump the version and update release notes in the PR when a release is intended. Successful main CI then publishes its installers.

Run `npm run setup` once to bootstrap local dependencies and install `.githooks` pre-commit hooks (or `npm run hooks:install` directly). Use relevant existing checks locally: `npm run check` provides full `tools` CI parity; `npm test` covers product behavior; `npm run test:tools` covers tooling. For `mobile/web` changes, run `node --test "mobile/web/**/*.test.js"` and `npm run package:mobile-spa` locally to verify asset/module stamps, the release archive, and SHA-256 manifests without touching the VPS; production deploys run through `.github/workflows/deploy-mobile-spa.yml` (`npm run deploy:mobile-spa` with one-time Nginx snippet `deploy/nginx/dshd-app.conf`). When editing `.github/workflows/` or `.github/actions/`, you can optionally run `actionlint` and `zizmor --offline --config .github/zizmor.yml .github/workflows .github/actions` locally (CI enforces both in the `workflow-lint` job). Observe actual UI, installation or data operations when affected. There is no requirement to reproduce the entire CI matrix locally, submit an acceptance certificate or sign a candidate record.

Bug reports should include the version, reproduction and relevant logs. Do not submit credentials or private user data. Contributions use this repository's MIT license.
