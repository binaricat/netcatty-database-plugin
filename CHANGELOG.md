# 0.4.1

- Preserve MySQL auto-increment counters, defaults, collations and constraints when transferring tables between databases.

# 0.4.0

- Publish for the GPUI v2 marketplace with API 0.2. Compose advanced controls from basic host views and bind layout and clipboard services. Electron stays on the v1 marketplace.

# 0.3.6

- Graph results: make connected nodes follow elastically during drag and settle after release, reduce unnecessary view updates, and use a plain canvas background.
- Redis: group key filters, view controls, and actions in a compact, consistently sized toolbar.
- MQTT: align topic and publish controls and give the message list more vertical space.
- Correct the lockfile checksums for the existing vendored SDK tarballs without changing the tarballs.

# 0.3.5

- Refreshed vendored `@netcatty/plugin-sdk`, `@netcatty/plugin-contract`, and `@netcatty/plugin-cli` snapshots (version `0.1.0-internal.1`) and `vendor/host-policy/pluginViewStylePolicy.cjs` to Netcatty `#4616` (`960cc05219ae5480ee7b9054042156f36468f760`): `hostDom` now omits unchanged CSS after sequence 1 on `host-ui.update` when the host advertises `supportsOptionalCss`, and advances the sequence number only after `postMessage` succeeds.

# Unreleased main-compatible iteration

Clean homepage, high-resolution semantic icons, bounded query library and result inspection, SQLite structure metadata, optional host Agent sessions and Vault host selection. Native modal integration remains under real-app verification. No Docker or remote database acceptance claim.

# 0.1.0-alpha.1

First experimental host-rendered workbench: real disposable SQLite schema,
parameterized reads, explicit reviewed DML, bounded results, cancellation and
host-AI unexecuted drafts. PostgreSQL/MySQL, user files, and full multi-database parity remain
unimplemented. See qualification matrix.
