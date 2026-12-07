import type { ProviderId } from "./types.ts";

export const DEFAULT_GATEWAY_PORT = 4140;
export const DEFAULT_PROVIDER_PORTS: Readonly<Record<ProviderId, number>> = {
  claude: 4141,
  codex: 4142,
  agy: 4143,
};

/**
 * Flags accepted by CliDock CLI commands that take a following argument token.
 */
export const CLI_VALUE_FLAGS: readonly string[] = [
  "--port",
  "-p",
  "--gateway-port",
  "--claude-port",
  "--codex-port",
  "--agy-port",
  "--provider",
  "--providers",
  "--profile",
  "--config",
  "--interval",
  "--lines",
  "--version",
];

/**
 * Parses a strict TCP port number (integer 1..65535). Returns null if invalid.
 */
export function parsePortNumber(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(n) || n < 1 || n > 65535) return null;
  return n;
}

export interface PositionalPortExtraction {
  port?: number;
  remainingArgs: string[];
  error?: string;
}

/**
 * Extracts an optional positional port argument from CLI sub-arguments, e.g.:
 * - `clidock claude 5151`
 * - `clidock agy 5153 --headless`
 * - `clidock all 5150`
 * - `clidock attach 5150`
 *
 * Skips flag names and the values of flags listed in `valueFlags`.
 * Rejects invalid positional tokens cleanly with an actionable error message.
 */
export function extractPositionalPort(
  args: readonly string[],
  usageExample: string = "clidock <provider> [port]",
  valueFlags: readonly string[] = CLI_VALUE_FLAGS,
): PositionalPortExtraction {
  const valueFlagSet = new Set(valueFlags);
  const remainingArgs: string[] = [];
  let port: number | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === "--") {
      remainingArgs.push(...args.slice(i));
      break;
    }
    if (token.startsWith("-")) {
      remainingArgs.push(token);
      if (valueFlagSet.has(token) && i + 1 < args.length) {
        remainingArgs.push(args[i + 1]);
        i += 1;
      }
      continue;
    }

    if (port === undefined) {
      const parsed = parsePortNumber(token);
      if (parsed === null) {
        return {
          remainingArgs: [...args],
          error: `Invalid port '${token}'. Expected an integer between 1 and 65535. Usage: ${usageExample}`,
        };
      }
      port = parsed;
      continue;
    }

    return {
      remainingArgs: [...args],
      error: `Unexpected extra argument '${token}'. Usage: ${usageExample}`,
    };
  }

  return { port, remainingArgs };
}

export interface ResolveMultiDockPortsInput {
  /** Base port from `clidock all <port>` or `clidock all --port <port>` (shifts gateway + provider block). */
  basePort?: number;
  gatewayPortFlag?: number;
  claudePortFlag?: number;
  codexPortFlag?: number;
  agyPortFlag?: number;
  envGatewayPort?: number;
  envClaudePort?: number;
  envCodexPort?: number;
  envAgyPort?: number;
  fileGatewayPort?: number;
  filePorts?: Partial<Record<ProviderId, number>>;
}

export interface ResolvedMultiDockPorts {
  gatewayPort: number;
  providerPorts: Record<ProviderId, number>;
}

/**
 * Computes gateway + per-provider ports for `clidock all [port]`.
 *
 * When a user passes a positional/base port (`clidock all 5150` or `clidock all --port 5150`),
 * the entire port block shifts cleanly (`5150` gateway, `5151` claude, `5152` codex, `5153` agy)
 * unless an individual provider port was explicitly pinned via CLI flag, env var, or config file.
 */
export function resolveMultiDockPorts(input: ResolveMultiDockPortsInput): ResolvedMultiDockPorts {
  const base = input.basePort;
  if (base !== undefined && (base < 1 || base > 65532)) {
    throw new Error(
      `Base port ${base} for 'clidock all <port>' must be between 1 and 65532 so gateway + 3 providers fit inside 1..65535.`,
    );
  }

  const gatewayPort =
    input.gatewayPortFlag ?? base ?? input.envGatewayPort ?? input.fileGatewayPort ?? DEFAULT_GATEWAY_PORT;

  const claudePort =
    input.claudePortFlag ??
    input.envClaudePort ??
    input.filePorts?.claude ??
    (base !== undefined ? base + 1 : DEFAULT_PROVIDER_PORTS.claude);

  const codexPort =
    input.codexPortFlag ??
    input.envCodexPort ??
    input.filePorts?.codex ??
    (base !== undefined ? base + 2 : DEFAULT_PROVIDER_PORTS.codex);

  const agyPort =
    input.agyPortFlag ??
    input.envAgyPort ??
    input.filePorts?.agy ??
    (base !== undefined ? base + 3 : DEFAULT_PROVIDER_PORTS.agy);

  return {
    gatewayPort,
    providerPorts: {
      claude: claudePort,
      codex: codexPort,
      agy: agyPort,
    },
  };
}

export interface PortInUseInfo {
  host: string;
  port: number;
}

/**
 * Extracts host & port from a Node.js `EADDRINUSE` listen error, or returns null for other errors.
 */
export function isPortInUseError(err: unknown, fallbackHost: string = "127.0.0.1", fallbackPort?: number): PortInUseInfo | null {
  if (!err || typeof err !== "object") return null;
  const e = err as { code?: unknown; address?: unknown; port?: unknown; message?: unknown };
  if (e.code !== "EADDRINUSE") return null;
  const host = typeof e.address === "string" && e.address ? e.address : fallbackHost;
  const port =
    typeof e.port === "number" && Number.isFinite(e.port)
      ? e.port
      : fallbackPort ?? Number.parseInt(String(e.message ?? "").match(/:(\d+)/)?.[1] ?? "0", 10);
  return { host, port };
}

/**
 * Formats an actionable, user-friendly error message when a bind port is already occupied.
 */
export function formatPortInUseGuidance(opts: {
  host: string;
  port: number;
  target: ProviderId | "all";
  isCliDockRunning: boolean;
  cmdPrefix?: string;
}): string {
  const cmd = opts.cmdPrefix ?? "clidock";
  const suggestedPort =
    opts.port >= 4140 && opts.port <= 4143
      ? opts.target === "all"
        ? 5150
        : 5150 + (opts.port - 4140)
      : opts.port + 10 <= 65532
        ? opts.port + 10
        : 5150;

  if (opts.isCliDockRunning) {
    return [
      `Error: Port ${opts.port} on ${opts.host} is already in use by a running CliDock instance.`,
      `  • Attach live TUI to the running daemon:   ${cmd} attach${opts.port !== 4140 ? ` ${opts.port}` : ""}`,
      `  • Stop the background daemon first:        ${cmd} daemon stop   (or ${cmd} daemon uninstall)`,
      `  • Or start another instance on a new port: ${cmd} ${opts.target} ${suggestedPort}`,
    ].join("\n");
  }

  return [
    `Error: Port ${opts.port} on ${opts.host} is already in use by another process.`,
    `  • Start CliDock on a custom free port:     ${cmd} ${opts.target} ${suggestedPort}`,
    `  • Or persist custom ports in config.json:  ${cmd} config init`,
  ].join("\n");
}

/**
 * Normalizes positional provider arguments for `clidock install [claude|codex|agy|all]`
 * and `clidock update [claude|codex|agy|all] [--check|--rollback]` into arguments
 * accepted by `scripts/fetch-binaries.ts`.
 */
export function buildFetchBinariesCliArgs(subArgs: readonly string[]): {
  args: string[];
  error?: string;
} {
  const passthroughFlags: string[] = [];
  const providers: string[] = [];
  let hasExplicitProviderFlag = false;

  for (let i = 0; i < subArgs.length; i += 1) {
    const tok = subArgs[i];
    if (tok === "--provider" || tok === "--providers") {
      hasExplicitProviderFlag = true;
      passthroughFlags.push(tok);
      if (i + 1 < subArgs.length) {
        passthroughFlags.push(subArgs[i + 1]);
        i += 1;
      }
      continue;
    }
    if (tok.startsWith("--provider=") || tok.startsWith("--providers=")) {
      hasExplicitProviderFlag = true;
      passthroughFlags.push(tok);
      continue;
    }
    if (tok.startsWith("-")) {
      passthroughFlags.push(tok);
      continue;
    }

    const parts = tok
      .split(",")
      .map((p) => p.trim().toLowerCase())
      .filter(Boolean);
    for (const p of parts) {
      if (p === "all" || p === "claude" || p === "codex" || p === "agy") {
        if (!providers.includes(p)) providers.push(p);
      } else {
        return {
          args: [],
          error: `Unknown provider '${p}'. Expected: claude, codex, agy, or all (e.g. clidock install agy).`,
        };
      }
    }
  }

  if (hasExplicitProviderFlag) {
    return { args: passthroughFlags };
  }

  const providerValue =
    providers.length === 0 || providers.includes("all") ? "all" : providers.join(",");
  return { args: ["--provider", providerValue, ...passthroughFlags] };
}
