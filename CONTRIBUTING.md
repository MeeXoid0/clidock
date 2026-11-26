# Contributing to CliDock

Thank you for contributing to CliDock! To keep the codebase fast, auditable, and resilient against daily upstream CLI updates, please review these core invariants before opening a pull request.

## Core Engineering Invariants

1. **Zero npm Dependencies:** CliDock uses **only** Node.js built-in modules (`node:*`) and native TypeScript execution (`node >= 22.18.0`, `erasableSyntaxOnly: true`). Do not add `dependencies` or `devDependencies` to `package.json`.
2. **Provider Adapter Quarantine:**
   - All upstream CLI flags, environment variables, wire headers, and JSON-RPC method literals must live **exclusively** inside their provider adapter (`src/providers/{claude,codex,agy}/adapter.ts`).
   - Direct `process.env` reads inside `src/` are permitted **only** in `src/main.ts`.
   - `test/unit/condition1_quarantine.test.ts` statically enforces both rules in CI.
3. **Strict Host Isolation:** Never read or write to the user's global `~/.claude`, `~/.codex`, `~/.gemini`, or unscoped OS Keychain services.
4. **macOS & Linux Parity:** Ensure shell scripts and child-process invocations work cleanly on both macOS (`darwin-arm64`, `darwin-x64`) and Linux (`linux-x64`, `linux-arm64`).

## Local Development & Verification

```bash
# Run offline unit, protocol & quarantine tests (must pass 100%)
npm run test:unit

# Test local installer flow without modifying shell profiles
./install.sh --local --providers all --no-modify-path

# Run 6-vector zero-leak & capability audit against installed CLI binaries
node scripts/verify-upgrade.ts --offline-only
```
