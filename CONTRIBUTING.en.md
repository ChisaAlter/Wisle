# Contributing

[中文](CONTRIBUTING.md) | English

Start with [Run from source](README.md#run-from-source). The initial `npm run setup` installs the local `pre-commit` hook. To install just the hooks, run `npm run hooks:install`.

Use npm for root dependencies and keep `package-lock.json` as their only lockfile. The pnpm executable is an internal tool for `vendor/deepseek-harness`, `src/whale-ui`, and the desktop plugin runtime; the first two keep their own lockfiles, and plugin profiles generate theirs at runtime. Do not use pnpm to install root dependencies or commit root-level pnpm lockfiles.

## DSH ecosystem compatibility

Wisle is a desktop client for DeepSeek Harness (DSH). Plugins that support the relevant DSH version and Web environment should work in Wisle without a separate desktop edition. Local sessions must not depend on Wisle Cloud sign-in or Whale Bots.

- **Keep extension points usable.** Prefer DSH's Cordis services, events, and UI slots. Preserve plugin actions when changing the sidebar, composer, or settings. Prefer fixes in the host adapter. Require desktop APIs only for desktop-specific features.
- **Respect user choices.** Preserve configuration and enablement choices during imports, reloads, and upgrades. Leave the upstream DSH home untouched. Avoid loading a second copy of a bundled plugin. Local installation does not imply availability in a cloud runtime.
- **Compare the same action.** When upgrading DSH or changing extension points, check the runtime against the [upstream pin](vendor/harness-upstream.json). Use separate profiles and the same plugin package in Wisle and a matching upstream `dsh web`. For a menu change, invoke a command from the menu. For a loader change, restart and call the tool. Include the plugin version, environment, and observed results when reporting differences.

## Validation and pull requests

Open a PR from a work branch. Explain the requested behavior, changes, and validation. Maintainers decide whether to merge into main. PRs, `merge_group`, `main` commits, and manual `workflow_dispatch` runs are verified by two independent gates: `Core CI` (`Core Gate` on Ubuntu: static checks, Launcher UI and Whale UI checks, sharded Harness tests, `linux-unit` desktop unit tests, Web E2E, Android) and `Windows CI` (`Windows Gate` on Windows: native script contracts, W0/W1 Harness, plus parallel `windows-unit` (2 shards), `windows-electron-qa`, and `windows-packaging`). Pushes to `main` resolve the incremental base from the last green run on `main` via `resolve-ci-base-sha.mjs` (failing closed to full validation when unavailable), and manual `workflow_dispatch` forces full validation (`Windows CI` supports optional `include_packaging`). Full cross-platform matrices and impact-analysis coverage audits run in `Nightly CI`. Harness shards schedule only suites in the `wisle-shipped` scope (W0/W1 subset on Windows), and Web E2E runs the files in `ci-core.yml`'s desktop web composition list; when adding a test directory for a shipped package or a new desktop Web E2E file, verify both the planner scope and the `ci-core.yml` list include it. Run relevant checks locally and observe actual UI, installation, or data operations when affected.

- **Local hook layering:** `pre-commit` runs fast checks against staged blobs only (conflict markers, high-confidence secret scan, staged ESLint). Optional `pre-push` early feedback (`docs:check`, `check:guards`, `check:generated`) can be enabled with `WISLE_PRE_PUSH=1` or `node scripts/install-hooks.mjs --enable-pre-push` (skip with `WISLE_SKIP_PRE_PUSH=1` or `WISLE_PRE_PUSH=0`). `Core CI` always enforces the full check suite.
- `npm run check` matches the `Core CI` `tools` checks. `npm test` covers product behavior and `npm run test:tools` covers tooling.
- Follow the [checkJs type baseline reduction plan](docs/maintenance/typecheck-baseline.md) for reduction rules, quotas, and ratchet updates; commit the tightened baseline together with the source fixes.
- For changes to `.github/workflows/` or `.github/actions/`, `Core CI` runs `actionlint` and `zizmor --offline --config .github/zizmor.yml .github/workflows .github/actions` in the `workflow-lint` job. You can also run both checks locally.
- Run `npm run docs:check` for documentation changes. For [mobile web](tools/mobile-web-qa/README.md) or [bundled modules](vendor/README.md), choose checks from the corresponding guide.
- Only bump the version and update release notes in the same PR when a release is intended. After `Core Gate` and `Windows Gate` pass on `main`, a maintainer manually dispatches `Build Release Candidate` to produce the immutable candidate manifest and then dispatches `Release` to publish the installers. `primary` candidate builds first verify that `package.json` is strictly newer than the latest published desktop tag, failing fast on a missed bump; `Release` enforces the same fail-closed version check before publishing and only skips idempotently without overwriting assets when re-running the same commit's already-published release (`macos-supplement` candidates intentionally target an already published version to add its Mac installer).

## Where documentation belongs

Keep one source for each fact and link to it elsewhere. Put user instructions in the [README](README.md), contribution guidelines here, and module details alongside the module. Update the English and Chinese entry points together. Link to configuration for versions and build requirements. Keep release notes specific to the version they describe.

Use the [bug report template](.github/ISSUE_TEMPLATE/bug_report.yml) to report problems. Do not publish credentials or private user data. Contributions use the repository's [MIT license](LICENSE).
