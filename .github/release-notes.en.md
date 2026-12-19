# Wisle 0.3.18

- **Account remote connections**: Added host approval and short-lived leases for same-account desktop connections. A phone or web connection expires when its lease ends, the host revokes it, or its desktop window closes.
- **Session locations and tabs**: Session tabs and sidebar cards now show where a session is running, with location badges on teammate avatars. Tabs share the workspace selection surface and have more consistent frosted layers, hover states, and compact corners in light and dark themes.
- **Office runtime validation**: Packaging now checks the LibreOffice engine and kit versions independently, including the native file closure, to prevent incomplete or mismatched Office components from entering an installer.
- **Build reliability**: Client slot catalogs now use consistent line endings across platforms and ignore generated declaration files, reducing meaningless cross-platform build diffs.

Installers are available for Windows x64 and macOS Apple Silicon. The Mac installer is unsigned. Android is released separately, and Magpie is installed on demand from its official upstream releases via the launcher.
