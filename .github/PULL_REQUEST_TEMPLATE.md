## Summary

<!-- Briefly describe what this PR changes and why. -->

## Related Issue

<!-- e.g. Closes #12 (if applicable) -->

## Verification Checklist

- [ ] `npm run test:unit` passes completely (`0` failures)
- [ ] Zero npm `dependencies` or `devDependencies` added (`node:*` stdlib only)
- [ ] Provider-specific flags, env vars, and wire methods stay strictly quarantined in `src/providers/{claude,codex,agy}/adapter.ts`
- [ ] Host `~/.claude`, `~/.codex`, `~/.gemini`, and global OS Keychain entries remain untouched
- [ ] Compatible with both macOS (`darwin`) and Linux (`linux`)
