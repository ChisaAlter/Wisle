# Desktop fork of `@xmanrui/dsh-im`

Wisle bundles a fork of [@xmanrui/dsh-im](https://github.com/xmanrui/dsh-im) under the [MIT license](LICENSE). The [vendor registry](../provenance.json) records the upstream version and build inputs.

## Desktop-only patch

In Wisle, [Channels](plugin-src/client/index.js) registers `settings.remote.tab` as `channels` under Settings → Remote. The tab uses the shared settings controls and omits the upstream plugin-store header, external links and version banner.

Channel starts receive the scoped `webServer` through `ctx.extend({ webServer })`. Channel failures include the `code`, `message` and `details` required by DSH. The [host tests](host-plugin.test.mjs) cover registration and error delivery. Office reports a missing hook only after HTTP 404 and shows the latest test result independently of the background heartbeat.

## Shared whale routing and background tasks

The nine chat channels use the resident whale default. Persisted binding metadata distinguishes manual bindings from `whale-auto/auto` plus the originating preset. Verified manual non-whale bindings and explicit non-whale presets do not read whale/desktop settings; malformed settings still fail visibly on whale/default routes. Manual non-whale bindings survive policy changes; obsolete automatic bindings stop applying when whale/IM is disabled or a different preset is selected. Unclassified legacy whale bindings require an explicit `/new` or `/session` when shared routing is off, while history is preserved. AI Office retains its separate Job Sessions.

The first background task adapter is Feishu: `plugin-src/host/channels/feishu/whale-tasks.mjs`. It accepts explicit `/task` from a desktop-authorized individual, reads attached or same-author quoted files in the original chat, and records stable ingress identity in `whaleTasks`. It does not create a second task state machine. The runtime registers a destination-bound sender that rechecks bot/account incarnation, task owner, access, switches and preset after asynchronous validation and immediately before SDK dispatch, using the task service's revision/hold admission. All management actions require current original-route authorization; status uses this guarded sender, and a denied command cannot fall through to an ordinary model read. Already admitted provider requests remain in flight and their receipts are retained. The task outbox owns retries/unknown; no recent-sender fallback or file delivery is used. Rebuild `lib/index.js` after these source edits. See [Feishu task delivery](../dsh-whale/README.md#飞书后台回传) for usage and [validation](../dsh-whale/README.md#验证入口与边界) for test scope.

## Load contract

1. `scripts/setup-harness.js` / `after-pack.js` must `installPluginRuntimeDeps` then `assertVendoredPluginRuntimeDeps` for `dsh-im` (fail closed).
2. The [desktop loader](../../src/main/dsh-im-desktop.js) mounts the plugin with `desktop-dsh-im.patch.yml` while enabled. Skipping user plugins does not normally skip this built-in. Disabling it or recovering from a failure attributed to it removes the overlay without deleting channel data.
3. Cordis insert uses package name `@xmanrui/dsh-im` with a junction from profile `node_modules` → `vendor/dsh-im` (Loader rejects directory `file://`).
4. Marketplace installs of `@xmanrui/dsh-im` are `DROPPED`.

## Upgrade

1. Replace the vendored source from the selected upstream package and reapply the desktop changes above.
2. From the desktop repository root, run `node scripts/check-vendor-provenance.mjs --record dsh-im` to build both faces with the desktop’s pinned esbuild.
3. Update the upstream version in [provenance.json](../provenance.json) and verify with `node scripts/check-vendor-provenance.mjs --only dsh-im`.
4. Confirm `missingRuntimeFiles(vendor/dsh-im)` is empty.
