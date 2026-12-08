# Code signing policy

Free code signing provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org).

> **Rollout note:** Earlier releases published prior to SignPath Foundation onboarding (such as `v0.3.17` and earlier) remain unsigned and can be verified using the release `SHA512SUMS.txt` checksum manifest. Signed Windows releases published after onboarding follow this policy.

## Scope of signed artifacts

Only first-party Windows release binaries built from this public repository's source code and build scripts are submitted for code signing:

- Windows installer (`Wisle-Setup-<version>.exe`) and its embedded uninstaller
- Packaged desktop application executable (`Wisle.exe`)

First-party optional native helper binaries built from `src/native/` (`whale-window-acrylic.dll` and `whale-bg-desktop-host.exe`) are not signed separately in the initial signing scope; if added to the signing scope in a future release, they will carry matching `ProductName` (`Wisle`) and `ProductVersion` version resources and this policy will be updated accordingly.

Third-party upstream open-source runtimes bundled inside the installer (such as Node.js, Python, and ripgrep) are not re-signed with the SignPath Foundation certificate; they remain unmodified upstream open-source components. All first-party and vendored components in this repository are distributed under OSI-approved open-source licenses (see [LICENSE](LICENSE) and each component's license file).

Every signed binary carries consistent `ProductName` (`Wisle`) and `ProductVersion` metadata matching the released version in [package.json](package.json).

## Team roles and approval workflow

All team members with commit, review, or signing-approval privileges enforce multi-factor authentication (MFA) on both GitHub and SignPath:

- **Authors / Committers:** Repository maintainer ([ChisaAlter](https://github.com/ChisaAlter))
- **Reviewers:** Repository maintainer ([ChisaAlter](https://github.com/ChisaAlter)) — all external pull requests, build scripts, and GitHub Actions workflow changes are reviewed before merge
- **Approvers:** Repository maintainer ([ChisaAlter](https://github.com/ChisaAlter)) — every production release signing request requires explicit manual approval in SignPath

## Build integrity

- Once SignPath onboarding is active, signed Windows release artifacts will be built exclusively by automated **GitHub Actions** workflows ([.github/workflows/test.yml](.github/workflows/test.yml) and [.github/workflows/release.yml](.github/workflows/release.yml)) directly from the public repository [`ChisaAlter/Wisle`](https://github.com/ChisaAlter/Wisle) with SignPath origin verification enabled.
- Binaries built on developer workstations are never submitted for release signing.
- Published GitHub Releases include `SHA512SUMS.txt` checksums generated from the final released artifacts, and every Windows installer includes an automatic uninstaller accessible via Windows Settings / Control Panel.

## Privacy policy

Wisle is local-first and does not collect advertising, analytics, or crash-report telemetry. By default, it only performs automatic update checks (with configurable background downloads) and, when local GitHub credentials are present, a GitHub API star-status check that can be permanently disabled via "Don't ask again". All AI model calls and optional remote/cloud/marketplace features connect only when configured or triggered by the user.

For full details on local storage, default background checks, user-configured endpoints, and bundled upstream components, see [PRIVACY.md](PRIVACY.md).

## Reporting security or signing issues

If you suspect a tampered binary, compromised release, or policy violation, please open an issue or security advisory on [`ChisaAlter/Wisle`](https://github.com/ChisaAlter/Wisle/security) and, if necessary, notify SignPath Foundation via `support@signpath.io`.
