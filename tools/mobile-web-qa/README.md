# Mobile web QA

Use these tools for the [remote web client](../../mobile/web/). Run commands from the repository root after [source setup](../../README.md#run-from-source). The fixture exercises the browser UI with a simulated daemon. It does not pair a phone or test a live relay.

## Preview and browser checks

For manual checks, start the loopback server and open the URL it prints. Port `0` requests a free port. The prefix tests deployments under a subdirectory.

```shell
node tools/mobile-web-qa/server.mjs --port 0 --prefix /dshd/
```

For automated checks, the runner starts its own fixture and uses an installed Chrome or Edge. Set `CHROME_PATH` or `PLAYWRIGHT_CORE_PATH` to select an existing installation. Add `--screenshots DIR` to keep screenshots; otherwise the runner removes them on exit.

```shell
node tools/mobile-web-qa/run-qa.mjs --port 0 --prefix /dshd/
node --test tools/mobile-web-qa/server.test.mjs tools/mobile-web-qa/runtime-assets.test.mjs
```

The Node tests cover the fixture and asset checks. The ZIP test uses `jar` from `JAVA_HOME` or `PATH`.

## Web asset bundles

[The asset tool](runtime-assets.mjs) follows the HTML, CSS, and JavaScript imports, including literal dynamic imports. Use explicit relative paths and file extensions. Runtime-computed URLs are not discovered automatically.

```shell
node tools/mobile-web-qa/runtime-assets.mjs manifest
node tools/mobile-web-qa/runtime-assets.mjs stage --output DIR
node tools/mobile-web-qa/runtime-assets.mjs audit --extracted DIR
```

Use a dedicated output directory: staging replaces its contents. Audit compares the files and embedded manifest with the selected source. Use `--apk FILE` instead of `--extracted DIR` only for an archive that embeds this web bundle. Add `--report FILE` to retain a JSON report.

## Native Android app

The [Android build](../../mobile/android/app/build.gradle.kts) packages the Whale UI viewer through `syncWhaleUiAssets`, not the remote web client. Run `npm run prepare:whale-ui` at the repository root before the [Android Gradle commands](../../AGENTS.md). Use the native app on a device to verify pairing, camera input, keyboard behavior, or data retention across upgrades.
