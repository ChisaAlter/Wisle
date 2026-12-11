# Code signing policy

Free Windows code signing provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org).

> **Rollout note:** Earlier desktop releases published prior to SignPath Foundation onboarding and Apple Developer ID configuration (such as `v0.3.17` and earlier) remain unsigned and can be verified using the release `SHA512SUMS.txt` checksum manifest. Releases published after provenance and OS signing enablement include GitHub SLSA Build Provenance attestations immediately, with Windows Authenticode signing and macOS Developer ID notarization phasing in as signing credentials are activated.

## Scope of signed artifacts

### Windows (SignPath Foundation)

Only first-party Windows release binaries built from this public repository's source code and build scripts are submitted for code signing:

- Windows installer (`Wisle-Setup-<version>.exe`) and its embedded uninstaller
- Packaged desktop application executable (`Wisle.exe`)

First-party optional native helper binaries built from `src/native/` (`whale-window-acrylic.dll` and `whale-bg-desktop-host.exe`) are not signed separately in the initial signing scope; if added to the signing scope in a future release, they will carry matching `ProductName` (`Wisle`) and `ProductVersion` version resources and this policy will be updated accordingly.

Third-party upstream open-source runtimes bundled inside the installer (such as Node.js, Python, and ripgrep) are not re-signed with the SignPath Foundation certificate; they remain unmodified upstream open-source components. All first-party and vendored components in this repository are distributed under OSI-approved open-source licenses (see [LICENSE](LICENSE) and each component's license file).

Every signed binary carries consistent `ProductName` (`Wisle`) and `ProductVersion` metadata matching the released version in [package.json](package.json). After SignPath signs `Wisle-Setup-<version>.exe` in [.github/workflows/test.yml](.github/workflows/test.yml), the build refreshes `Wisle-Setup-<version>.exe.blockmap`, `latest.yml`, and the Windows build checksum from the final signed bytes before [.github/workflows/release.yml](.github/workflows/release.yml) verifies them, generates `SHA512SUMS.txt`, and publishes with SLSA provenance.

### macOS (Apple Developer ID & Notarization)

When Apple Developer ID credentials are configured for release builds on `main` or tagged supplement builds:

- The macOS application bundle (`Wisle.app`) and disk image (`Wisle-<version>-mac-arm64.dmg`) are signed with an Apple Developer ID Application certificate, Hardened Runtime enabled, and entitlements declared in [build/entitlements.mac.plist](build/entitlements.mac.plist).
- Signed release DMGs are submitted to Apple's notarization service (`xcrun notarytool`) and stapled (`xcrun stapler staple`) so macOS Gatekeeper verifies them without bypass prompts.
- Pull request builds remain unsigned (`CSC_IDENTITY_AUTO_DISCOVERY: 'false'`) and never receive Apple signing or notarization secrets.

Users on macOS can verify a signed and notarized DMG locally:

```bash
codesign --verify --deep --strict --verbose=2 Wisle-<version>-mac-arm64.dmg
xcrun stapler validate Wisle-<version>-mac-arm64.dmg
spctl --assess --type open --context context:primary-signature --verbose=2 Wisle-<version>-mac-arm64.dmg
```

### Android

Published Android releases (`Wisle-<version>-android.apk`) are signed with the repository's release keystore in [.github/workflows/release-android.yml](.github/workflows/release-android.yml) and verified against the pinned signing certificate SHA-256 fingerprint before publication.

## SLSA build provenance verification

All release publishing workflows ([.github/workflows/release.yml](.github/workflows/release.yml), [.github/workflows/release-android.yml](.github/workflows/release-android.yml), and [.github/workflows/cnb-mirror.yml](.github/workflows/cnb-mirror.yml) `supplement-macos`) emit signed SLSA Build Provenance attestations via GitHub Artifact Attestations (`actions/attest-build-provenance`) for the exact final bytes published to GitHub Releases.

Every published asset — including Windows installers (`Wisle-Setup-<version>.exe`), blockmaps (`Wisle-Setup-<version>.exe.blockmap`), updater metadata (`latest.yml`), macOS disk images (`Wisle-<version>-mac-arm64.dmg`), Android APKs (`Wisle-<version>-android.apk`), `android-release.json`, and `SHA512SUMS.txt` — can be verified with the [GitHub CLI](https://cli.github.com/):

```bash
# Verify a Windows installer
gh attestation verify Wisle-Setup-<version>.exe --repo ChisaAlter/Wisle

# Verify a macOS disk image
gh attestation verify Wisle-<version>-mac-arm64.dmg --repo ChisaAlter/Wisle

# Verify an Android APK
gh attestation verify Wisle-<version>-android.apk --repo ChisaAlter/Wisle

# Verify the release checksum manifest
gh attestation verify SHA512SUMS.txt --repo ChisaAlter/Wisle
```

## Team roles and approval workflow

All team members with commit, review, or signing-approval privileges enforce multi-factor authentication (MFA) on both GitHub and SignPath:

- **Authors / Committers:** Repository maintainer ([ChisaAlter](https://github.com/ChisaAlter))
- **Reviewers:** Repository maintainer ([ChisaAlter](https://github.com/ChisaAlter)) — all external pull requests, build scripts, and GitHub Actions workflow changes are reviewed before merge
- **Approvers:** Repository maintainer ([ChisaAlter](https://github.com/ChisaAlter)) — every production release signing request requires explicit manual approval in SignPath

## Build integrity

- Once SignPath onboarding is active, signed Windows release artifacts are built exclusively by automated **GitHub Actions** workflows ([.github/workflows/test.yml](.github/workflows/test.yml) and [.github/workflows/release.yml](.github/workflows/release.yml)) directly from the public repository [`ChisaAlter/Wisle`](https://github.com/ChisaAlter/Wisle) with SignPath origin verification enabled.
- Signed macOS release DMGs are built exclusively on GitHub-hosted `macos-latest` runners via [.github/workflows/test.yml](.github/workflows/test.yml) or [.github/workflows/release-macos-diagnostic.yml](.github/workflows/release-macos-diagnostic.yml).
- Binaries built on developer workstations are never submitted for release signing.
- Published GitHub Releases include `SHA512SUMS.txt` checksums and SLSA provenance attestations generated from the final released artifacts, and every Windows installer includes an automatic uninstaller accessible via Windows Settings / Control Panel.

## Privacy policy

Wisle is local-first and does not collect advertising, analytics, or crash-report telemetry. By default, it only performs automatic update checks (with configurable background downloads) and, when local GitHub credentials are present, a GitHub API star-status check that can be permanently disabled via "Don't ask again". All AI model calls and optional remote/cloud/marketplace features connect only when configured or triggered by the user.

For full details on local storage, default background checks, user-configured endpoints, and bundled upstream components, see [PRIVACY.md](PRIVACY.md).

## Reporting security or signing issues

If you suspect a tampered binary, compromised release, or policy violation, please open an issue or security advisory on [`ChisaAlter/Wisle`](https://github.com/ChisaAlter/Wisle/security) and, if necessary, notify SignPath Foundation via `support@signpath.io`.
