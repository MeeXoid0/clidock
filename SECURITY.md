# Security Policy

## Architectural Security Guarantees

CliDock is engineered around strict local isolation:

- **Loopback-Only Binding (`127.0.0.1`):** CliDock binds strictly to localhost by default and validates `Host` and `Origin` headers to block DNS-rebinding and unauthorized cross-origin browser requests.
- **Zero Host Credential or Config Leakage:** Upstream CLIs (`claude`, `codex`, `agy`) execute inside dedicated `0700` isolated state directories (`~/.clidock/state/*` or `./.state/*`). Host `~/.claude`, `~/.codex`, `~/.gemini`, and global OS Keychain entries are never read or modified.
- **Zero Third-Party npm Dependencies:** CliDock runs entirely on the Node.js standard library (`node:*`), eliminating supply-chain transitive dependency risk.
- **Cryptographic Binary Verification:** Upstream CLI downloads and `clidock self-update` releases verify SHA-512 / SHA-256 digests before execution.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities (such as localhost Origin/Host bypasses, credential isolation leaks, or command injection).

Instead, please report security issues privately via **GitHub Private Vulnerability Reporting** on this repository's **Security → Advisories** tab. Include minimal reproduction steps and affected OS/versions. You can expect an initial acknowledgment within 48 hours.
