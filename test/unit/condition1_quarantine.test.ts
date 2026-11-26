import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");

function listSourceFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listSourceFilesRecursive(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out.sort();
}

describe("Multi-Provider Adapter Quarantine & Core Isolation Static Lint", () => {
  const claudeQuarantineFile = path.join(SRC_DIR, "providers", "claude", "adapter.ts");
  const codexQuarantineFile = path.join(SRC_DIR, "providers", "codex", "adapter.ts");
  const agyQuarantineFile = path.join(SRC_DIR, "providers", "agy", "adapter.ts");

  const claudeForbiddenPatterns: Array<{ label: string; regex: RegExp }> = [
    { label: "Claude binary version literal", regex: /\b2\.1\.(?:327|331)\b/ },
    {
      label: "Claude CLI flag literal",
      regex:
        /--(?:print|input-format|output-format|include-partial-messages|system-prompt(?:-file|-snapshot)?|append-system-prompt|strict-mcp-config|mcp-config|setting-sources|settings|disable-slash-commands|max-turns|max-budget-usd|task-budget|advisor|fallback-model|max-thinking-tokens|thinking-display|thinking|effort|json-schema|session-id|resume-session-at|resume|fork-session|no-session-persistence|allowed-tools|exclude-dynamic-system-prompt-sections|betas|tools)(?![-a-z0-9])/,
    },
    { label: "Claude built-in tool identifier", regex: /\b(?:WebSearch|WebFetch)\b/ },
    {
      label: "Claude env var name",
      regex:
        /\b(?:ANTHROPIC_BASE_URL|CLAUDE_CONFIG_DIR|DISABLE_AUTOUPDATER|CLAUDE_CODE_DISABLE_POLICY_SKILLS|CLAUDE_CODE_ATTRIBUTION_HEADER|CLAUDE_CODE_ENTRYPOINT|CLAUDE_AGENT_SDK_VERSION|CLAUDE_CODE_SIMULATE_PROXY_USAGE|CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS|ANTHROPIC_CUSTOM_HEADERS|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDECODE|CLAUDE_CODE_SSE_PORT|CLAUDE_CODE_SIMPLE|CLAUDE_CODE_SAFE_MODE)\b/,
    },
    {
      label: "Claude wire header or MCP prefix",
      regex:
        /(?:x-claude-code-session-id|x-claude-code-sandy-plover|x-claude-code-wiggly-dove|x-anthropic-billing-header|mcp__c__|cch=00000|tengu_wiggly_dove)/i,
    },
  ];

  const codexForbiddenPatterns: Array<{ label: string; regex: RegExp }> = [
    { label: "Codex binary version literal", regex: /\b0\.172\.0\b/ },
    {
      label: "Codex strict config key",
      regex: /\b(?:cli_auth_credentials_store|mcp_oauth_credentials_store|features\.shell_tool|features\.unified_exec)\b/,
    },
    {
      label: "Codex env var name",
      regex: /\b(?:OPENAI_BASE_URL|OPENAI_API_BASE|CODEX_HOME|CODEX_ACCESS_TOKEN|CODEX_INTERNAL_ORIGINATOR_OVERRIDE)\b/,
    },
    {
      label: "Codex JSON-RPC wire method literal",
      regex: /["'](?:thread\/start|turn\/start|turn\/interrupt|account\/rateLimits\/read|item\/agentMessage\/delta|item\/tool\/call)["']/,
    },
  ];

  const agyForbiddenPatterns: Array<{ label: string; regex: RegExp }> = [
    { label: "Antigravity binary version literal", regex: /\b1\.5\.16\b/ },
    {
      label: "Antigravity CLI flag literal",
      regex: /--(?:gemini-dir|app-data-dir|include-default-customizations|disable-telemetry)/,
    },
    {
      label: "Antigravity env var name",
      regex:
        /\b(?:AGY_CLI_FORCE_FILE_TOKEN_STORAGE|AGY_CLI_DISABLE_AUTO_UPDATE|AGY_LLM_GATEWAY_URL|ANTIGRAVITY_GEMINI_DIR|ANTIGRAVITY_APP_DATA_DIR|JETSKI_SERVICE_ENDPOINT_URL|ANTIGRAVITY_LS_ADDRESS)\b/,
    },
    {
      label: "Antigravity ACP wire method literal",
      regex: /["'](?:session\/new|session\/prompt|session\/cancel|session\/set_config_option|agent_thought_chunk|agent_message_chunk)["']/,
    },
  ];

  it("quarantines Claude, Codex, and Antigravity binary flags, env vars, versions, and wire methods strictly inside each provider's adapter.ts", () => {
    const violations: string[] = [];

    for (const fullPath of listSourceFilesRecursive(SRC_DIR)) {
      const rel = path.relative(SRC_DIR, fullPath);
      const lines = fs.readFileSync(fullPath, "utf8").split(/\r?\n/);

      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];

        // Claude rules apply everywhere except claude/adapter.ts (and shared flag names inside agy/adapter.ts)
        if (fullPath !== claudeQuarantineFile && fullPath !== agyQuarantineFile) {
          for (const rule of claudeForbiddenPatterns) {
            if (rule.regex.test(line)) {
              violations.push(`${rel}:${i + 1} matched ${rule.label}: ${line.trim()}`);
            }
          }
        }

        if (fullPath !== codexQuarantineFile) {
          for (const rule of codexForbiddenPatterns) {
            if (rule.regex.test(line)) {
              violations.push(`${rel}:${i + 1} matched ${rule.label}: ${line.trim()}`);
            }
          }
        }

        if (fullPath !== agyQuarantineFile) {
          for (const rule of agyForbiddenPatterns) {
            if (rule.regex.test(line)) {
              violations.push(`${rel}:${i + 1} matched ${rule.label}: ${line.trim()}`);
            }
          }
        }
      }
    }

    assert.deepEqual(violations, [], `Provider quarantine violations found:\n${violations.join("\n")}`);
  });

  it("ensures core/provider/protocol modules (all src/**/*.ts except src/main.ts) never read process.env directly", () => {
    const violations: string[] = [];

    for (const fullPath of listSourceFilesRecursive(SRC_DIR)) {
      const rel = path.relative(SRC_DIR, fullPath);
      if (rel === "main.ts") continue;

      const lines = fs.readFileSync(fullPath, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        if (/\bprocess\.env\b/.test(lines[i])) {
          violations.push(`${rel}:${i + 1} reads process.env directly: ${lines[i].trim()}`);
        }
      }
    }

    assert.deepEqual(violations, [], `Direct process.env reads found in core modules:\n${violations.join("\n")}`);
  });
});
