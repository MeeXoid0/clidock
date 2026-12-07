import { spawn } from "node:child_process";
import type { AuthStatusResult } from "../auth_controller.ts";
import { computeLoginExpiryInfo } from "../core/auth_expiry.ts";
import type { RequestLogEntry, TelemetryStore } from "../core/telemetry.ts";
import type { CliDock, HttpListenInfo, ProviderId } from "../core/types.ts";
import { CLIDOCK_VERSION } from "../core/version.ts";
import {
  createPalette,
  getTerminalColumns,
  padVisibleEnd,
  providerDisplayName,
  renderCollapsedLogLine,
  renderExpandedLogDetail,
  renderFramedBox,
  renderModelsTable,
  renderSectionHeader,
  renderUsageReport,
  truncateVisible,
  visibleWidth,
  type AnsiPalette,
  type ProviderQuotaRenderInput,
} from "./usage_renderer.ts";

export interface HostedProviderEntry {
  id: ProviderId;
  dock: CliDock;
  listen: HttpListenInfo;
  binaryVersion: string | null;
}

export interface InteractiveTuiOptions {
  providers: readonly HostedProviderEntry[];
  gateway?: { dock: CliDock; listen: HttpListenInfo } | null;
  telemetry: TelemetryStore;
  enableColor?: boolean;
  canAutoOpenBrowser?: boolean;
  onUpdateBinaries?: (checkOnly: boolean, provider?: string) => Promise<string>;
  onReloadConfig?: () => Promise<string>;
  onShutdown: () => Promise<void>;
}

export interface SlashSuggestion {
  command: string;
  argHint?: string;
  description: string;
  /** Value inserted into input buffer on Tab completion */
  completion: string;
  /** Value executed if Enter is pressed while selecting a sub-item or command */
  executeValue: string;
}

interface CommandSpec {
  command: string;
  aliases: readonly string[];
  argHint: string;
  description: string;
}

const COMMAND_SPECS: readonly CommandSpec[] = [
  {
    command: "/usage",
    aliases: ["quota", "credits", "tokens"],
    argHint: "[provider]",
    description: "Fetch live subscription quotas, reset timers & session token usage",
  },
  {
    command: "/logs",
    aliases: ["history"],
    argHint: "[limit]",
    description: "Interactive request/response inspector (Enter expand · Backspace/Esc back)",
  },
  {
    command: "/open",
    aliases: ["inspect"],
    argHint: "<#>",
    description: "Expand full prompt, media (img/audio/pdf), thinking & reply for log #<n>",
  },
  {
    command: "/models",
    aliases: ["model"],
    argHint: "[provider] [query]",
    description: "List synced subscription models, context windows, modalities & efforts",
  },
  {
    command: "/login",
    aliases: ["auth", "signin"],
    argHint: "[provider]",
    description: "Authenticate isolated subscription account (Esc / Ctrl+C cancels)",
  },
  {
    command: "/logout",
    aliases: ["signout"],
    argHint: "[provider]",
    description: "Sign out of isolated subscription account (host accounts untouched)",
  },
  {
    command: "/status",
    aliases: ["health", "account"],
    argHint: "",
    description: "Show ports, binary health, active turns & isolated state directories",
  },
  {
    command: "/install",
    aliases: ["download", "fetch"],
    argHint: "[provider|all]",
    description: "Download & SHA-verify missing Claude, Codex, or Antigravity CLI binaries",
  },
  {
    command: "/update",
    aliases: ["upgrade"],
    argHint: "[provider] [--check]",
    description: "Check or update Claude, Codex & Antigravity CLI binaries",
  },
  {
    command: "/reload",
    aliases: ["config"],
    argHint: "",
    description: "Hot-reload ~/.clidock/config.json failover chains, model aliases & limits",
  },
  {
    command: "/live",
    aliases: ["feed"],
    argHint: "[on|off]",
    description: "Toggle live incoming HTTP request activity feed in terminal",
  },
  {
    command: "/clear",
    aliases: ["cls"],
    argHint: "[logs]",
    description: "Clear terminal screen (or '/clear logs' to reset captured log buffer)",
  },
  {
    command: "/help",
    aliases: ["?"],
    argHint: "",
    description: "Show all interactive slash commands & keyboard shortcuts",
  },
  {
    command: "/quit",
    aliases: ["exit", "stop"],
    argHint: "",
    description: "Gracefully stop hosted proxy port(s) and exit CliDock",
  },
];

export interface SlashSuggestionContext {
  providers: readonly ProviderId[];
  recentLogs?: readonly RequestLogEntry[];
}

/**
 * Computes Claude-Code-style live-filtered slash command & argument suggestions
 * as the user types (`/` -> `/l` -> `/lo` -> `/login ` -> `/login c`, `/open `, etc.).
 */
export function getSlashCommandSuggestions(
  rawInput: string,
  ctx: SlashSuggestionContext,
): SlashSuggestion[] {
  const hasLeadingSlash = rawInput.startsWith("/");
  if (!hasLeadingSlash) return [];

  const body = rawInput.slice(1);
  const firstSpaceIdx = body.indexOf(" ");

  // 1. User is typing the command token itself (e.g. "/", "/u", "/lo")
  if (firstSpaceIdx === -1) {
    const query = body.trim().toLowerCase();
    const prefixMatches: SlashSuggestion[] = [];
    const secondaryMatches: SlashSuggestion[] = [];

    for (const spec of COMMAND_SPECS) {
      const bare = spec.command.slice(1);
      const defaultCompletion = resolvePrimaryTabCompletion(spec.command, ctx);

      const item: SlashSuggestion = {
        command: spec.command,
        argHint: spec.argHint || undefined,
        description: spec.description,
        completion: defaultCompletion,
        executeValue: spec.command,
      };

      if (!query || bare.startsWith(query)) {
        prefixMatches.push(item);
      } else if (
        spec.aliases.some((a) => a.startsWith(query) || a.includes(query)) ||
        bare.includes(query)
      ) {
        secondaryMatches.push(item);
      }
    }
    return [...prefixMatches, ...secondaryMatches];
  }

  // 2. User typed a space after the command: live-filter sub-arguments!
  const cmdName = `/${body.slice(0, firstSpaceIdx).toLowerCase()}`;
  const argQuery = body.slice(firstSpaceIdx + 1).trim().toLowerCase();

  if (cmdName === "/login") {
    const subItems: SlashSuggestion[] = [];
    for (const p of ctx.providers) {
      subItems.push({
        command: `/login ${p}`,
        description: `Sign in to isolated ${providerDisplayName(p)} subscription`,
        completion: `/login ${p}`,
        executeValue: `/login ${p}`,
      });
      if (p === "codex") {
        subItems.push({
          command: "/login codex --device",
          description: "Sign in to OpenAI Codex using headless device code",
          completion: "/login codex --device",
          executeValue: "/login codex --device",
        });
      }
    }
    return filterSubSuggestions(subItems, argQuery);
  }

  if (cmdName === "/logout") {
    const subItems: SlashSuggestion[] = ctx.providers.map((p) => ({
      command: `/logout ${p}`,
      description: `Sign out of isolated ${providerDisplayName(p)} session`,
      completion: `/logout ${p}`,
      executeValue: `/logout ${p}`,
    }));
    return filterSubSuggestions(subItems, argQuery);
  }

  if (cmdName === "/usage" || cmdName === "/quota") {
    const subItems: SlashSuggestion[] = ctx.providers.map((p) => ({
      command: `/usage ${p}`,
      description: `Fetch live quotas & token usage for ${providerDisplayName(p)}`,
      completion: `/usage ${p}`,
      executeValue: `/usage ${p}`,
    }));
    return filterSubSuggestions(subItems, argQuery);
  }

  if (cmdName === "/models") {
    const subItems: SlashSuggestion[] = ctx.providers.map((p) => ({
      command: `/models ${p}`,
      description: `List synced models for ${providerDisplayName(p)}`,
      completion: `/models ${p}`,
      executeValue: `/models ${p}`,
    }));
    return filterSubSuggestions(subItems, argQuery);
  }

  if (cmdName === "/open" || cmdName === "/inspect") {
    const logs = [...(ctx.recentLogs ?? [])].reverse().slice(0, 8);
    const subItems: SlashSuggestion[] = logs.map((entry) => {
      const modelNote = entry.resolvedModel ?? entry.model ?? entry.provider;
      return {
        command: `/open ${entry.seq}`,
        description: `${entry.method} ${entry.path} [${modelNote}] · ${truncateVisible(entry.collapsedPrompt, 36)}`,
        completion: `/open ${entry.seq}`,
        executeValue: `/open ${entry.seq}`,
      };
    });
    return filterSubSuggestions(subItems, argQuery.replace(/^#/, ""));
  }

  if (cmdName === "/live") {
    return filterSubSuggestions(
      [
        {
          command: "/live on",
          description: "Enable live request feed in terminal",
          completion: "/live on",
          executeValue: "/live on",
        },
        {
          command: "/live off",
          description: "Pause live request feed in terminal",
          completion: "/live off",
          executeValue: "/live off",
        },
      ],
      argQuery,
    );
  }

  if (cmdName === "/clear") {
    return filterSubSuggestions(
      [
        {
          command: "/clear",
          description: "Clear terminal screen and redraw banner",
          completion: "/clear",
          executeValue: "/clear",
        },
        {
          command: "/clear logs",
          description: "Clear captured HTTP request log ring buffer",
          completion: "/clear logs",
          executeValue: "/clear logs",
        },
      ],
      argQuery,
    );
  }

  if (cmdName === "/install" || cmdName === "/download" || cmdName === "/fetch") {
    return filterSubSuggestions(
      [
        {
          command: "/install all",
          description: "Install latest verified Claude, Codex & Antigravity binaries",
          completion: "/install all",
          executeValue: "/install all",
        },
        {
          command: "/install claude",
          description: "Install latest verified Claude Code CLI binary",
          completion: "/install claude",
          executeValue: "/install claude",
        },
        {
          command: "/install codex",
          description: "Install latest verified OpenAI Codex CLI binary",
          completion: "/install codex",
          executeValue: "/install codex",
        },
        {
          command: "/install agy",
          description: "Install latest verified Google Antigravity CLI binary",
          completion: "/install agy",
          executeValue: "/install agy",
        },
      ],
      argQuery,
    );
  }

  if (cmdName === "/update") {
    return filterSubSuggestions(
      [
        {
          command: "/update --check",
          description: "Check upstream versions without downloading",
          completion: "/update --check",
          executeValue: "/update --check",
        },
        {
          command: "/update",
          description: "Download latest Claude, Codex & Antigravity binaries",
          completion: "/update",
          executeValue: "/update",
        },
        {
          command: "/update claude",
          description: "Update Claude Code CLI binary only",
          completion: "/update claude",
          executeValue: "/update claude",
        },
        {
          command: "/update codex",
          description: "Update OpenAI Codex CLI binary only",
          completion: "/update codex",
          executeValue: "/update codex",
        },
        {
          command: "/update agy",
          description: "Update Google Antigravity CLI binary only",
          completion: "/update agy",
          executeValue: "/update agy",
        },
      ],
      argQuery,
    );
  }

  return [];
}

function resolvePrimaryTabCompletion(command: string, ctx: SlashSuggestionContext): string {
  if (command === "/open") {
    return "/open ";
  }
  if (command === "/login" || command === "/logout") {
    return ctx.providers.length === 1 ? `${command} ${ctx.providers[0]}` : `${command} `;
  }
  return command;
}

function filterSubSuggestions(items: readonly SlashSuggestion[], argQuery: string): SlashSuggestion[] {
  if (!argQuery) return [...items];
  return items.filter((item) => {
    const afterCmd = item.command.split(/\s+/).slice(1).join(" ").toLowerCase();
    return afterCmd.startsWith(argQuery) || afterCmd.includes(argQuery) || item.command.toLowerCase().includes(argQuery);
  });
}

/**
 * Completes the current input buffer when the user presses `Tab`.
 * Supports both `/partial` and bare `partial` (without leading `/`).
 */
export function applyTabCompletion(
  rawInput: string,
  selectedIndex: number,
  ctx: SlashSuggestionContext,
): { completed: string; suggestions: SlashSuggestion[] } {
  const normalized = rawInput.startsWith("/") ? rawInput : `/${rawInput.trimStart()}`;
  const suggestions = getSlashCommandSuggestions(normalized, ctx);
  if (suggestions.length === 0) {
    return { completed: rawInput, suggestions: [] };
  }
  const idx = Math.max(0, Math.min(suggestions.length - 1, selectedIndex));
  const chosen = suggestions[idx];

  // If input already equals chosen.completion (e.g. "/usage") and user presses Tab again,
  // advance into sub-argument completion ("/usage ") when sub-options exist!
  let nextText = chosen.completion;
  if (normalized === chosen.completion && !chosen.completion.endsWith(" ")) {
    const withSpace = `${chosen.command} `;
    const sub = getSlashCommandSuggestions(withSpace, ctx);
    if (sub.length > 0) {
      nextText = withSpace;
    }
  }

  const nextSuggestions = getSlashCommandSuggestions(nextText, ctx);
  return { completed: nextText, suggestions: nextSuggestions };
}

export function renderSlashCommandMenu(
  rawInput: string,
  suggestions: readonly SlashSuggestion[],
  selectedIndex: number,
  c: AnsiPalette,
): string[] {
  if (!rawInput.startsWith("/")) return [];

  const termCols = getTerminalColumns();
  const maxBoxWidth = Math.min(104, termCols - 2);

  if (suggestions.length === 0) {
    const box = renderFramedBox({
      title: "Commands",
      sections: [[`${c.gray}No matching command for '${truncateVisible(rawInput, 32)}' · Press Backspace or Esc${c.reset}`]],
      palette: c,
      borderColor: c.gray,
      minInnerWidth: 54,
      maxTotalWidth: maxBoxWidth,
    });
    return box.split("\n");
  }

  const maxVisible = 8;
  const clampedIdx = Math.max(0, Math.min(suggestions.length - 1, selectedIndex));
  let start = Math.max(0, clampedIdx - Math.floor(maxVisible / 2));
  if (start + maxVisible > suggestions.length) {
    start = Math.max(0, suggestions.length - maxVisible);
  }
  const end = Math.min(suggestions.length, start + maxVisible);

  const cmdColWidth = 24;
  const descMaxWidth = Math.max(24, maxBoxWidth - cmdColWidth - 10);

  const rows: string[] = [];
  for (let i = start; i < end; i += 1) {
    const item = suggestions[i];
    const isSel = i === clampedIdx;
    const pointer = isSel ? `${c.bold}${c.cyan}▸${c.reset}` : " ";
    const labelPlain = item.argHint ? `${item.command} ${item.argHint}` : item.command;
    const labelTrunc = truncateVisible(labelPlain, cmdColWidth);
    const labelStyled = isSel
      ? `${c.bold}${c.cyan}${item.command}${c.reset}${item.argHint ? ` ${c.gray}${item.argHint}${c.reset}` : ""}`
      : `${c.cyan}${item.command}${c.reset}${item.argHint ? ` ${c.gray}${item.argHint}${c.reset}` : ""}`;
    const paddedLabel =
      visibleWidth(labelPlain) > cmdColWidth
        ? padVisibleEnd(labelTrunc, cmdColWidth)
        : `${labelStyled}${" ".repeat(Math.max(0, cmdColWidth - visibleWidth(labelStyled)))}`;
    const desc = truncateVisible(item.description, descMaxWidth);
    const rowBody = `${pointer} ${paddedLabel}  ${isSel ? `${c.bold}${desc}${c.reset}` : `${c.gray}${desc}${c.reset}`}`;
    rows.push(rowBody);
  }

  const countBadge = suggestions.length > maxVisible ? ` (${clampedIdx + 1}/${suggestions.length})` : "";
  const footer = `${c.dim}↑/↓ select · Tab complete · Enter run · Esc cancel${c.reset}`;
  const box = renderFramedBox({
    title: `Slash Commands${countBadge}`,
    sections: [rows, [footer]],
    palette: c,
    borderColor: c.gray,
    minInnerWidth: 64,
    maxTotalWidth: maxBoxWidth,
  });
  return box.split("\n");
}

type KeyToken =
  | { type: "esc" }
  | { type: "up" }
  | { type: "down" }
  | { type: "left" }
  | { type: "right" }
  | { type: "tab" }
  | { type: "shift_tab" }
  | { type: "enter" }
  | { type: "backspace" }
  | { type: "delete" }
  | { type: "home" }
  | { type: "end" }
  | { type: "ctrl_c" }
  | { type: "ctrl_u" }
  | { type: "ctrl_w" }
  | { type: "ctrl_l" }
  | { type: "text"; value: string };

export function parseKeyTokens(chunk: string): KeyToken[] {
  const tokens: KeyToken[] = [];
  let i = 0;
  while (i < chunk.length) {
    const ch = chunk[i];
    const code = chunk.charCodeAt(i);

    if (code === 0x1b) {
      // Standalone Escape
      if (i + 1 >= chunk.length) {
        tokens.push({ type: "esc" });
        i += 1;
        continue;
      }
      const next = chunk[i + 1];
      if (next === "[" || next === "O") {
        const rest = chunk.slice(i + 2);
        const csiMatch = rest.match(/^([0-9;?<]*)([A-Za-z~])/);
        if (csiMatch) {
          const seq = csiMatch[0];
          const finalChar = csiMatch[2];
          if (finalChar === "A") tokens.push({ type: "up" });
          else if (finalChar === "B") tokens.push({ type: "down" });
          else if (finalChar === "C") tokens.push({ type: "right" });
          else if (finalChar === "D") tokens.push({ type: "left" });
          else if (finalChar === "Z") tokens.push({ type: "shift_tab" });
          else if (finalChar === "H") tokens.push({ type: "home" });
          else if (finalChar === "F") tokens.push({ type: "end" });
          else if (seq === "3~") tokens.push({ type: "delete" });
          else if (seq === "1~" || seq === "7~") tokens.push({ type: "home" });
          else if (seq === "4~" || seq === "8~") tokens.push({ type: "end" });
          i += 2 + seq.length;
          continue;
        }
      }
      // Alt+key or double Esc: treat Esc as cancel/esc token
      tokens.push({ type: "esc" });
      i += 1;
      continue;
    }

    if (code === 0x03) {
      tokens.push({ type: "ctrl_c" });
      i += 1;
    } else if (ch === "\r" || ch === "\n") {
      // Collapse \r\n into a single enter
      if (ch === "\r" && chunk[i + 1] === "\n") i += 2;
      else i += 1;
      tokens.push({ type: "enter" });
    } else if (ch === "\t") {
      tokens.push({ type: "tab" });
      i += 1;
    } else if (code === 0x7f || code === 0x08) {
      tokens.push({ type: "backspace" });
      i += 1;
    } else if (code === 0x01) {
      tokens.push({ type: "home" });
      i += 1;
    } else if (code === 0x05) {
      tokens.push({ type: "end" });
      i += 1;
    } else if (code === 0x15) {
      tokens.push({ type: "ctrl_u" });
      i += 1;
    } else if (code === 0x17) {
      tokens.push({ type: "ctrl_w" });
      i += 1;
    } else if (code === 0x0c) {
      tokens.push({ type: "ctrl_l" });
      i += 1;
    } else if (code < 0x20) {
      // Ignore other control chars
      i += 1;
    } else {
      // Collect contiguous printable Unicode text
      let textRun = "";
      while (i < chunk.length) {
        const c2 = chunk.charCodeAt(i);
        if (c2 < 0x20 || c2 === 0x7f) break;
        const cp = chunk.codePointAt(i) ?? c2;
        const sym = String.fromCodePoint(cp);
        textRun += sym;
        i += sym.length;
      }
      if (textRun) {
        tokens.push({ type: "text", value: textRun });
      }
    }
  }
  return tokens;
}

export interface ExecuteCommandOptions {
  interactiveTty?: boolean;
  signal?: AbortSignal;
  onLoginReadyForCode?: (submitCode: (code: string) => boolean) => void;
}

export class CliDockInteractiveSession {
  private readonly opts: InteractiveTuiOptions;
  private readonly c: AnsiPalette;
  private replActive: boolean = false;
  private busyExecuting: boolean = false;
  private inInspectorMode: boolean = false;
  private liveFeedEnabled: boolean = true;
  private unsubComplete: (() => void) | null = null;
  private authCache: Map<ProviderId, AuthStatusResult> = new Map();

  // Raw interactive line-editor state
  private inputBuffer: string = "";
  private cursorOffset: number = 0;
  private selectedSuggestionIndex: number = 0;
  private commandHistory: string[] = [];
  private historyIndex: number = -1;
  private lastCtrlCAt: number = 0;
  private statusNotice: string | null = null;
  private stdinHandler: ((buf: Buffer) => void) | null = null;
  private resizeHandler: (() => void) | null = null;
  private activeCommandAbort: AbortController | null = null;
  private activeLoginSubmitCode: ((code: string) => boolean) | null = null;
  private activeLoginCodeBuffer: string = "";

  constructor(opts: InteractiveTuiOptions) {
    this.opts = opts;
    this.c = createPalette(opts.enableColor !== false);
  }

  public async refreshAuthCache(): Promise<void> {
    await Promise.all(
      this.opts.providers.map(async (p) => {
        try {
          const st = await p.dock.auth.status();
          this.authCache.set(p.id, st);
        } catch {
          // ignore
        }
      }),
    );
  }

  public getSuggestionContext(): SlashSuggestionContext {
    return {
      providers: this.opts.providers.map((p) => p.id),
      recentLogs: this.opts.telemetry.list({ limit: 12 }),
    };
  }

  /**
   * Renders a 100% column-aligned Unicode startup banner with zero OSC 8 escape artifacts.
   */
  public renderBanner(): string {
    const c = this.c;
    const serviceRows: string[] = [];

    if (this.opts.gateway) {
      const gwUrl = padVisibleEnd(`${this.opts.gateway.listen.url}/v1`, 24);
      const gwName = padVisibleEnd("Unified Gateway", 18);
      serviceRows.push(
        `${c.bold}${gwName}${c.reset} ${c.green}${gwUrl}${c.reset} ${c.gray}Anthropic + OpenAI router${c.reset}`,
      );
    }

    for (const p of this.opts.providers) {
      const name = padVisibleEnd(providerDisplayName(p.id), 18);
      const url = padVisibleEnd(`${p.listen.url}/v1`, 24);
      const ver = padVisibleEnd(p.binaryVersion ? `v${p.binaryVersion}` : "absent", 8);
      const st = this.authCache.get(p.id);
      const exp = st?.loggedIn ? computeLoginExpiryInfo(st.loginExpiresAt) : null;
      const expNote = exp?.warningText
        ? exp.expired
          ? ` ${c.red}⚠ ${exp.warningText}${c.reset}`
          : ` ${c.yellow}⚠ ${exp.warningText}${c.reset}`
        : "";
      const badge = !p.binaryVersion
        ? `${c.yellow}○ binary absent${c.reset} ${c.gray}(/install ${p.id} or /login ${p.id})${c.reset}`
        : st?.loggedIn
          ? `${c.green}● signed in${c.reset}${st.subscriptionType ? ` ${c.dim}(${st.subscriptionType})${c.reset}` : ""}${expNote}`
          : `${c.yellow}○ signed out${c.reset} ${c.gray}(/login ${p.id})${c.reset}`;
      serviceRows.push(
        `${c.bold}${name}${c.reset} ${c.cyan}${url}${c.reset} ${c.gray}${ver}${c.reset} ${badge}`,
      );
    }

    const hintRow1 = `${c.dim}Commands:${c.reset} ${c.cyan}/usage${c.reset} · ${c.cyan}/logs${c.reset} · ${c.cyan}/open <#>${c.reset} · ${c.cyan}/models${c.reset} · ${c.cyan}/login${c.reset} · ${c.cyan}/status${c.reset} · ${c.cyan}/help${c.reset}`;
    const hintRow2 = `${c.gray}Shortcuts: ${c.reset}${c.cyan}/${c.reset}${c.gray} live filter · ${c.reset}${c.cyan}Tab${c.reset}${c.gray} complete · ${c.reset}${c.cyan}Esc${c.reset}${c.gray} / ${c.reset}${c.cyan}Ctrl+C${c.reset}${c.gray} cancel or go back${c.reset}`;

    return renderFramedBox({
      title: `CliDock v${CLIDOCK_VERSION} · Local Subscription API Dock`,
      sections: [serviceRows, [hintRow1, hintRow2]],
      palette: c,
      borderColor: c.cyan,
      minInnerWidth: 72,
      maxTotalWidth: 108,
    });
  }

  private renderPromptAndMenu(): void {
    if (!this.replActive || this.busyExecuting || this.inInspectorMode) {
      return;
    }
    const c = this.c;
    const termCols = getTerminalColumns();
    const promptPrefix = `${c.bold}${c.cyan}clidock${c.reset} ${c.gray}›${c.reset} `;
    const promptPrefixCols = 10; // "clidock › "

    // Window long input lines horizontally so the prompt line never soft-wraps
    const maxInputCols = Math.max(20, termCols - promptPrefixCols - 3);
    let visibleInput = this.inputBuffer;
    let cursorVisualCols = visibleWidth(this.inputBuffer.slice(0, this.cursorOffset));

    if (visibleWidth(visibleInput) > maxInputCols) {
      const startChar = Math.max(0, this.cursorOffset - maxInputCols + 4);
      visibleInput = this.inputBuffer.slice(startChar, startChar + maxInputCols);
      cursorVisualCols = visibleWidth(this.inputBuffer.slice(startChar, this.cursorOffset));
    }

    let menuLines: string[] = [];
    if (this.inputBuffer.startsWith("/")) {
      const ctx = this.getSuggestionContext();
      const suggestions = getSlashCommandSuggestions(this.inputBuffer, ctx);
      if (this.selectedSuggestionIndex >= suggestions.length) {
        this.selectedSuggestionIndex = Math.max(0, suggestions.length - 1);
      }
      menuLines = renderSlashCommandMenu(this.inputBuffer, suggestions, this.selectedSuggestionIndex, c);
    } else if (this.statusNotice) {
      menuLines = [`  ${c.gray}${this.statusNotice}${c.reset}`];
    }

    let frame = `\r\x1b[J${promptPrefix}${visibleInput}`;
    if (menuLines.length > 0) {
      frame += `\n${menuLines.join("\n")}`;
      frame += `\x1b[${menuLines.length}A`;
    }
    const targetCol = promptPrefixCols + cursorVisualCols;
    frame += `\r${targetCol > 0 ? `\x1b[${targetCol}C` : ""}`;
    process.stdout.write(frame);
  }

  private writeAbovePrompt(text: string): void {
    if (!this.replActive || this.inInspectorMode) {
      return;
    }
    if (this.busyExecuting) {
      process.stdout.write(`\r\x1b[K${text}\n`);
      return;
    }
    process.stdout.write(`\r\x1b[J${text}\n`);
    this.renderPromptAndMenu();
  }

  /**
   * Executes any slash command and returns formatted output text (used both interactively
   * and programmatically in user-simulation tests). Supports cancellation via `io.signal`.
   */
  public async executeCommand(
    rawInput: string,
    io: ExecuteCommandOptions = {},
  ): Promise<{ output: string; shouldExit?: boolean; handledInteractive?: boolean; cancelled?: boolean }> {
    const c = this.c;
    const trimmed = rawInput.trim();
    if (!trimmed) return { output: "" };

    const normalized = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
    const parts = normalized.split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const args = parts.slice(1);

    if (cmd === "/help" || cmd === "/?") {
      const lines = [
        renderSectionHeader("CliDock Interactive Commands & Shortcuts", c),
        `  ${c.cyan}/usage${c.reset} ${c.gray}[provider]${c.reset}            Fetch live subscription quotas, reset timers & session token usage`,
        `  ${c.cyan}/logs${c.reset} ${c.gray}[limit]${c.reset}                Open interactive request/response log inspector (Enter/Click expand · Backspace/Esc back)`,
        `  ${c.cyan}/open <#>${c.reset}                    Expand full prompt, messages, media (image/audio/pdf), thinking & reply for log #<n>`,
        `  ${c.cyan}/models${c.reset} ${c.gray}[provider] [query]${c.reset}   List synced subscription models, context windows, modalities & efforts`,
        `  ${c.cyan}/login${c.reset} ${c.gray}[claude|codex|agy]${c.reset}    Authenticate isolated subscription account (add ${c.gray}--device${c.reset} for Codex device code)`,
        `  ${c.cyan}/logout${c.reset} ${c.gray}[claude|codex|agy]${c.reset}   Sign out of isolated subscription account (host global accounts untouched)`,
        `  ${c.cyan}/status${c.reset}                      Show ports, binary health, active/queued turns & isolated state directories`,
        `  ${c.cyan}/update${c.reset} ${c.gray}[--check]${c.reset}            Check or download latest upstream Claude, Codex & Antigravity CLI binaries`,
        `  ${c.cyan}/live${c.reset} ${c.gray}[on|off]${c.reset}               Toggle live request activity feed in terminal`,
        `  ${c.cyan}/clear${c.reset} ${c.gray}[logs]${c.reset}                Clear terminal screen (or '/clear logs' to clear captured request log buffer)`,
        `  ${c.cyan}/quit${c.reset}                        Gracefully stop hosted proxy port(s) and exit`,
        "",
        `  ${c.dim}Shortcuts:${c.reset} ${c.cyan}/${c.reset} live filter · ${c.cyan}↑/↓${c.reset} navigate · ${c.cyan}Tab${c.reset} complete · ${c.cyan}Esc / Ctrl+C${c.reset} cancel command · ${c.cyan}Ctrl+C ×2${c.reset} stop server`,
      ];
      return { output: lines.join("\n") };
    }

    if (cmd === "/quit" || cmd === "/exit" || cmd === "/stop") {
      return { output: `${c.gray}Shutting down CliDock servers…${c.reset}`, shouldExit: true };
    }

    if (cmd === "/live" || cmd === "/feed") {
      if (args[0] === "off") this.liveFeedEnabled = false;
      else if (args[0] === "on") this.liveFeedEnabled = true;
      else this.liveFeedEnabled = !this.liveFeedEnabled;
      return {
        output: `Live request feed: ${this.liveFeedEnabled ? `${c.green}enabled${c.reset}` : `${c.yellow}paused${c.reset}`}`,
      };
    }

    if (cmd === "/clear" || cmd === "/cls") {
      if (args[0] === "logs") {
        this.opts.telemetry.clearLogs();
        return { output: `${c.green}Cleared captured request logs.${c.reset}` };
      }
      if (io.interactiveTty) {
        process.stdout.write("\x1b[2J\x1b[H");
      }
      return { output: this.renderBanner() };
    }

    if (cmd === "/usage" || cmd === "/quota" || cmd === "/credits" || cmd === "/tokens") {
      const targetFilter = args[0]?.toLowerCase();
      const targets = targetFilter
        ? this.opts.providers.filter((p) => p.id === targetFilter)
        : this.opts.providers;
      if (targets.length === 0) {
        return { output: `${c.red}Provider '${targetFilter}' is not hosted in this session.${c.reset}` };
      }

      const work = Promise.all(
        targets.map(async (p) => {
          const auth = await p.dock.auth.status().catch(() => null);
          if (auth) this.authCache.set(p.id, auth);
          const quota = auth?.loggedIn !== false ? await p.dock.refreshQuota().catch(() => p.dock.quota()) : p.dock.quota();
          return {
            provider: p.id,
            binaryVersion: p.binaryVersion,
            url: `${p.listen.url}/v1`,
            auth,
            quota,
            modelCount: p.dock.models.list().data.length,
          } satisfies ProviderQuotaRenderInput;
        }),
      );

      const inputs = await raceWithAbort(work, io.signal);
      if (inputs.cancelled) {
        return { output: `${c.yellow}↺ Cancelled /usage check.${c.reset}`, cancelled: true };
      }
      return { output: renderUsageReport(inputs.value, this.opts.telemetry.summary(), c) };
    }

    if (cmd === "/models" || cmd === "/model") {
      const provArg = args[0] && ["claude", "codex", "agy"].includes(args[0].toLowerCase()) ? args[0].toLowerCase() : undefined;
      const queryArg = provArg ? args[1] : args[0];
      const allModels = this.opts.gateway
        ? this.opts.gateway.dock.models.list().data
        : this.opts.providers.flatMap((p) => p.dock.models.list().data);
      return { output: renderModelsTable(allModels, c, provArg, queryArg) };
    }

    if (cmd === "/status" || cmd === "/health" || cmd === "/account") {
      const refreshed = await raceWithAbort(this.refreshAuthCache(), io.signal);
      if (refreshed.cancelled) {
        return { output: `${c.yellow}↺ Cancelled /status check.${c.reset}`, cancelled: true };
      }
      const lines: string[] = [];
      lines.push(renderSectionHeader("CliDock Runtime Status", c));
      if (this.opts.gateway) {
        lines.push(`  ${c.bold}Gateway:${c.reset}  ${c.green}${this.opts.gateway.listen.url}/v1${c.reset}  (profile: ${this.opts.gateway.dock.engine.profile})`);
      }
      for (const p of this.opts.providers) {
        const h = p.dock.health() as Record<string, unknown>;
        const st = this.authCache.get(p.id);
        const healthBadge = p.dock.engine.isHealthy() ? `${c.green}healthy${c.reset}` : `${c.red}unhealthy${c.reset}`;
        lines.push("");
        lines.push(`  ${c.bold}${providerDisplayName(p.id)}${c.reset} (${p.id})`);
        lines.push(`    Endpoint:      ${c.cyan}${p.listen.url}/v1${c.reset}   Status: ${healthBadge} (${String(h.version_state ?? "-")})`);
        lines.push(`    Binary:        ${String(h.binary_path ?? "-")} (v${String(h.binary_version ?? "-")})`);
        lines.push(`    Isolated Dir:  ${c.gray}${String(h.isolated_config_dir ?? "-")}${c.reset}`);
        lines.push(`    Concurrency:   active=${String(h.active_children ?? 0)} · queued=${String(h.queued_requests ?? 0)}`);
        lines.push(
          `    Account:       ${st?.loggedIn ? `${c.green}logged in${c.reset} (${st.authMethod}${st.email ? ` · ${st.email}` : ""}${st.subscriptionType ? ` · ${st.subscriptionType}` : ""})` : `${c.yellow}not logged in${c.reset}`}`,
        );
      }
      return { output: lines.join("\n") };
    }

    if (cmd === "/open" || cmd === "/inspect" || cmd === "/log") {
      const seq = Number.parseInt((args[0] ?? "").replace(/^#/, ""), 10);
      if (!Number.isFinite(seq)) {
        return { output: `${c.yellow}Usage: /open <request-number>  (e.g. /open 1)${c.reset}` };
      }
      const entry = this.opts.telemetry.getBySeq(seq);
      if (!entry) {
        return { output: `${c.red}Request #${seq} not found in ring buffer. Type /logs to view recent requests.${c.reset}` };
      }
      return {
        output: `${renderCollapsedLogLine(entry, c, false, true)}\n${renderExpandedLogDetail(entry, c)}`,
      };
    }

    if (cmd === "/logs" || cmd === "/history") {
      if (args[0] && /^\d+$/.test(args[0]) && args[1] === "open") {
        const entry = this.opts.telemetry.getBySeq(Number.parseInt(args[0], 10));
        if (entry) {
          return { output: `${renderCollapsedLogLine(entry, c, false, true)}\n${renderExpandedLogDetail(entry, c)}` };
        }
      }
      const limit = args[0] && /^\d+$/.test(args[0]) ? Number.parseInt(args[0], 10) : 25;
      const entries = this.opts.telemetry.list({ limit });
      if (entries.length === 0) {
        return { output: `${c.gray}No HTTP requests recorded yet. Send a request to any hosted port to see live logs.${c.reset}` };
      }

      if (io.interactiveTty && process.stdin.isTTY && process.stdout.isTTY && typeof process.stdin.setRawMode === "function") {
        await this.runInteractiveLogInspector(entries);
        return { output: "", handledInteractive: true };
      }

      const rendered = entries.map((e) => renderCollapsedLogLine(e, c, false, false)).join("\n");
      return {
        output: `${renderSectionHeader(`Recent Requests (${entries.length}) · Type /open <#> to expand`, c)}\n${rendered}`,
      };
    }

    if (cmd === "/login" || cmd === "/auth" || cmd === "/signin") {
      const targetProv = this.resolveTargetProvider(args[0]);
      if (!targetProv) {
        return {
          output: `${c.yellow}Specify provider: /login claude | /login codex [--device] | /login agy${c.reset}`,
        };
      }
      const deviceAuth = args.includes("--device") || args.includes("--device-auth");
      const useConsole = args.includes("console") || args.includes("--console");
      const sso = args.includes("sso") || args.includes("--sso");
      const noAutoInstall = args.includes("--no-auto-install");

      // Automatically download missing provider binary on demand before starting login
      if (!targetProv.binaryVersion && !noAutoInstall && this.opts.onUpdateBinaries) {
        if (io.interactiveTty) {
          process.stdout.write(
            `${c.yellow}${providerDisplayName(targetProv.id)} binary is not installed yet — downloading latest verified binary automatically…${c.reset} ${c.gray}(Press Esc or Ctrl+C to cancel)${c.reset}\n`,
          );
        }
        const dlRaced = await raceWithAbort(this.opts.onUpdateBinaries(false, targetProv.id), io.signal);
        if (dlRaced.cancelled) {
          return {
            output: `${c.yellow}↺ Cancelled binary download — returned to prompt.${c.reset}`,
            cancelled: true,
          };
        }
        const refreshed = await targetProv.dock.refreshProbes().catch(() => null);
        if (refreshed?.binaryVersion) {
          targetProv.binaryVersion = refreshed.binaryVersion;
          if (io.interactiveTty) {
            process.stdout.write(
              `  ${c.green}✓ Installed ${providerDisplayName(targetProv.id)} v${refreshed.binaryVersion}.${c.reset}\n`,
            );
          }
        } else {
          return {
            output: `${c.red}✗ Could not install ${providerDisplayName(targetProv.id)} binary automatically.${c.reset}\n${dlRaced.value}\n${c.gray}Retry manually with: clidock install ${targetProv.id}${c.reset}`,
          };
        }
      }

      if (io.interactiveTty) {
        process.stdout.write(
          `${c.cyan}Starting isolated ${providerDisplayName(targetProv.id)} login…${c.reset} ${c.gray}(Press Esc or Ctrl+C to cancel)${c.reset}\n`,
        );
      }

      // Use piped stdin/stdout (`interactive: false` + `allowBrowserOpen: true`) so browser opens
      // normally while CliDock keeps raw stdin control to cancel immediately on Esc / Ctrl+C!
      const handle = targetProv.dock.auth.startLogin({
        interactive: false,
        provider: useConsole ? "console" : undefined,
        sso,
        ...(deviceAuth ? { deviceAuth: true } : {}),
        ...(targetProv.id === "agy" && io.interactiveTty ? { allowBrowserOpen: true } : {}),
      } as Parameters<typeof targetProv.dock.auth.startLogin>[0]);

      if (!io.interactiveTty && !io.signal) {
        const url = await Promise.race([
          handle.authUrlPromise,
          new Promise<null>((r) => setTimeout(() => r(null), 3000)),
        ]);
        handle.cancel();
        return {
          output: url
            ? `Generated isolated OAuth URL for ${targetProv.id}: ${url}`
            : `Triggered login flow for ${targetProv.id}.`,
        };
      }

      if (io.onLoginReadyForCode) {
        io.onLoginReadyForCode((code: string) => handle.submitCode(code));
      }

      // Surface OAuth URL (and auto-open browser on macOS for Codex JSON-RPC OAuth)
      void handle.authUrlPromise.then((url) => {
        if (!url || io.signal?.aborted) return;
        if (io.interactiveTty) {
          process.stdout.write(`  ${c.dim}Auth URL:${c.reset} ${c.cyan}${url}${c.reset}\n`);
          if (targetProv.id !== "codex" || !deviceAuth) {
            process.stdout.write(
              `  ${c.gray}Complete sign-in in your browser (or paste auth code + Enter · Esc / Ctrl+C to cancel)…${c.reset}\n`,
            );
          }
          const allowOpen = this.opts.canAutoOpenBrowser ?? (process.platform === "darwin" || process.platform === "win32");
          if (targetProv.id === "codex" && !deviceAuth && allowOpen && url.startsWith("https://")) {
            const cleanUrl = url.split(/\s+/)[0];
            try {
              const opener =
                process.platform === "win32"
                  ? spawn("cmd.exe", ["/c", "start", "", cleanUrl], { stdio: "ignore", windowsHide: true })
                  : spawn(process.platform === "darwin" ? "/usr/bin/open" : "xdg-open", [cleanUrl], {
                      stdio: "ignore",
                      detached: true,
                    });
              opener.on("error", () => {});
              opener.unref();
            } catch {
              // ignore
            }
          }
        }
      });

      let raced;
      try {
        raced = await raceWithAbort(handle.waitForCompletion(), io.signal, () => {
          handle.cancel();
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          output: `${c.red}✗ ${msg}${c.reset}`,
        };
      }

      if (raced.cancelled) {
        return {
          output: `${c.yellow}↺ Login cancelled — returned to prompt.${c.reset}`,
          cancelled: true,
        };
      }

      const done = raced.value;
      this.authCache.set(targetProv.id, done.status);
      await targetProv.dock.refreshQuota().catch(() => null);
      return {
        output: done.ok
          ? `${c.green}✓ Signed in to ${providerDisplayName(targetProv.id)}${done.status.email ? ` (${done.status.email})` : ""}! Live models & quotas synced.${c.reset}`
          : `${c.red}✗ Login did not complete for ${providerDisplayName(targetProv.id)}.${c.reset}`,
      };
    }

    if (cmd === "/logout" || cmd === "/signout") {
      const targetProv = this.resolveTargetProvider(args[0]);
      if (!targetProv) {
        return { output: `${c.yellow}Specify provider: /logout claude | /logout codex | /logout agy${c.reset}` };
      }
      const res = await targetProv.dock.auth.logout();
      this.authCache.set(targetProv.id, res.status);
      return {
        output: res.ok
          ? `${c.green}✓ Signed out of isolated ${providerDisplayName(targetProv.id)} session.${c.reset}`
          : `${c.red}Logout reported an issue for ${targetProv.id}.${c.reset}`,
      };
    }

    if (cmd === "/reload" || cmd === "/config") {
      if (!this.opts.onReloadConfig) {
        return { output: `${c.yellow}Hot-reload callback not configured.${c.reset}` };
      }
      const msg = await this.opts.onReloadConfig();
      return { output: `${c.green}✓ ${msg}${c.reset}` };
    }

    if (cmd === "/install" || cmd === "/download" || cmd === "/fetch" || cmd === "/update" || cmd === "/upgrade") {
      if (!this.opts.onUpdateBinaries) {
        return { output: `${c.yellow}Binary installer/updater callback not configured.${c.reset}` };
      }
      const isInstallCmd = cmd === "/install" || cmd === "/download" || cmd === "/fetch";
      const checkOnly = !isInstallCmd && (args.includes("--check") || args.includes("check"));
      const rawProv = args.find((a) => !a.startsWith("-") && a.toLowerCase() !== "check");
      const defaultProv =
        isInstallCmd && !rawProv && this.opts.providers.length === 1 ? this.opts.providers[0].id : rawProv;
      if (io.interactiveTty && !checkOnly) {
        process.stdout.write(
          `${c.cyan}${isInstallCmd ? "Installing" : "Updating"} verified CLI binaries (${defaultProv ?? "all"})…${c.reset} ${c.gray}(Press Esc or Ctrl+C to cancel)${c.reset}\n`,
        );
      }
      const raced = await raceWithAbort(this.opts.onUpdateBinaries(checkOnly, defaultProv), io.signal);
      if (raced.cancelled) {
        return { output: `${c.yellow}↺ Cancelled ${cmd}.${c.reset}`, cancelled: true };
      }
      await Promise.all(
        this.opts.providers.map(async (p) => {
          const snap = await p.dock.refreshProbes().catch(() => null);
          if (snap?.binaryVersion) p.binaryVersion = snap.binaryVersion;
        }),
      );
      return { output: raced.value };
    }

    return {
      output: `${c.yellow}Unknown command '${cmd}'. Type ${c.cyan}/help${c.yellow} or ${c.cyan}/${c.yellow} to browse commands.${c.reset}`,
    };
  }

  private resolveTargetProvider(arg?: string): HostedProviderEntry | null {
    if (arg && !arg.startsWith("-")) {
      const clean = arg.toLowerCase();
      return this.opts.providers.find((p) => p.id === clean) ?? null;
    }
    if (this.opts.providers.length === 1) {
      return this.opts.providers[0];
    }
    return null;
  }

  /**
   * Interactive keyboard + mouse-clickable accordion log viewer for `/logs`.
   * - Up / Down (or k / j): select request
   * - Enter / Space / Right Arrow: expand/toggle full dropdown
   * - Backspace / Left Arrow: collapse expanded row, or exit `/logs` if already collapsed!
   * - Mouse Left Click (SGR 1006): click any request row directly to toggle its dropdown!
   * - q / Esc / Ctrl+C: return immediately to `clidock › ` prompt
   */
  private async runInteractiveLogInspector(entries: RequestLogEntry[]): Promise<void> {
    this.inInspectorMode = true;
    const c = this.c;
    let cursor = entries.length - 1;
    const expandedSet = new Set<number>();
    let rowMap: Array<{ startRow: number; endRow: number; index: number }> = [];

    const renderScreen = (): void => {
      process.stdout.write("\x1b[2J\x1b[H");
      const header = `${renderSectionHeader(`Interactive Request Inspector (${entries.length} logs)`, c)}\n${c.gray}  ↑/↓ navigate · Enter/Click toggle · Backspace/← collapse or back · Esc/Ctrl+C/q exit${c.reset}\n\n`;
      process.stdout.write(header);

      let currentRow = 4; // 1-indexed terminal row after 3 header lines
      rowMap = [];

      const windowStart = Math.max(0, cursor - 10);
      const windowEnd = Math.min(entries.length, windowStart + 14);

      for (let idx = windowStart; idx < windowEnd; idx += 1) {
        const entry = entries[idx];
        const isSel = idx === cursor;
        const isExp = expandedSet.has(entry.seq);
        const collapsed = renderCollapsedLogLine(entry, c, isSel, isExp);
        const collapsedLines = collapsed.split("\n").length;

        let blockText = collapsed;
        let totalLines = collapsedLines;
        if (isExp) {
          const detail = renderExpandedLogDetail(entry, c);
          blockText = `${collapsed}\n${detail}`;
          totalLines += detail.split("\n").length;
        }

        rowMap.push({
          startRow: currentRow,
          endRow: currentRow + collapsedLines - 1,
          index: idx,
        });
        currentRow += totalLines;
        process.stdout.write(`${blockText}\n`);
      }
    };

    const wasRaw = process.stdin.isRaw;
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdout.write("\x1b[?1000h\x1b[?1006h");
    renderScreen();

    await new Promise<void>((resolve) => {
      const onData = (buf: Buffer): void => {
        const str = buf.toString("utf8");

        // SGR Mouse event: \x1b[<btn;col;rowM (press)
        const mouseMatch = str.match(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/);
        if (mouseMatch) {
          const btn = Number.parseInt(mouseMatch[1], 10);
          const row = Number.parseInt(mouseMatch[3], 10);
          const isPress = mouseMatch[4] === "M";
          if (btn === 0 && isPress) {
            const hit = rowMap.find((r) => row >= r.startRow && row <= r.endRow);
            if (hit) {
              cursor = hit.index;
              const seq = entries[cursor].seq;
              if (expandedSet.has(seq)) expandedSet.delete(seq);
              else expandedSet.add(seq);
              renderScreen();
            }
          } else if (btn === 64) {
            cursor = Math.max(0, cursor - 1);
            renderScreen();
          } else if (btn === 65) {
            cursor = Math.min(entries.length - 1, cursor + 1);
            renderScreen();
          }
          return;
        }

        const tokens = parseKeyTokens(str);
        for (const tok of tokens) {
          if (tok.type === "ctrl_c" || tok.type === "esc") {
            cleanup();
            resolve();
            return;
          }
          if (tok.type === "text" && (tok.value === "q" || tok.value === "Q")) {
            cleanup();
            resolve();
            return;
          }
          if (tok.type === "backspace" || tok.type === "left") {
            const seq = entries[cursor]?.seq;
            if (seq !== undefined && expandedSet.has(seq)) {
              expandedSet.delete(seq);
              renderScreen();
            } else {
              cleanup();
              resolve();
              return;
            }
          } else if (tok.type === "up" || (tok.type === "text" && tok.value === "k")) {
            cursor = Math.max(0, cursor - 1);
            renderScreen();
          } else if (tok.type === "down" || (tok.type === "text" && tok.value === "j")) {
            cursor = Math.min(entries.length - 1, cursor + 1);
            renderScreen();
          } else if (tok.type === "right") {
            const seq = entries[cursor]?.seq;
            if (seq !== undefined) {
              expandedSet.add(seq);
              renderScreen();
            }
          } else if (tok.type === "enter" || (tok.type === "text" && tok.value === " ")) {
            const seq = entries[cursor]?.seq;
            if (seq !== undefined) {
              if (expandedSet.has(seq)) expandedSet.delete(seq);
              else expandedSet.add(seq);
              renderScreen();
            }
          } else if (tok.type === "text" && tok.value === "a") {
            expandedSet.clear();
            renderScreen();
          }
        }
      };

      const cleanup = (): void => {
        process.stdout.write("\x1b[?1000l\x1b[?1006l\n");
        process.stdin.removeListener("data", onData);
        try {
          process.stdin.setRawMode(Boolean(wasRaw));
        } catch {
          // ignore
        }
      };

      process.stdin.on("data", onData);
    });

    this.inInspectorMode = false;
  }

  public async startInteractiveRepl(): Promise<void> {
    await this.refreshAuthCache();
    process.stdout.write(`${this.renderBanner()}\n\n`);

    this.unsubComplete = this.opts.telemetry.subscribe("log_complete", (entry) => {
      if (!entry || !this.liveFeedEnabled) return;
      const rendered = renderCollapsedLogLine(entry, this.c, false, false);
      const hint = `${this.c.gray}       (type /open ${entry.seq} or /logs to inspect full payload)${this.c.reset}`;
      this.writeAbovePrompt(`${rendered}\n${hint}`);
    });

    if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== "function") {
      return;
    }

    this.replActive = true;
    process.stdin.setRawMode(true);
    process.stdin.resume();

    this.resizeHandler = () => {
      this.renderPromptAndMenu();
    };
    process.stdout.on("resize", this.resizeHandler);

    this.stdinHandler = (buf: Buffer) => {
      if (this.inInspectorMode) {
        // Inspector handles its own raw listener while open
        return;
      }

      const tokens = parseKeyTokens(buf.toString("utf8"));

      // If an async command (such as /login, /usage, or /update) is currently running:
      // allow Ctrl+C / Esc (or Backspace when no OAuth code is typed) to cancel ONLY that command!
      if (this.busyExecuting) {
        for (const tok of tokens) {
          if (tok.type === "ctrl_c" || tok.type === "esc") {
            this.activeCommandAbort?.abort();
            return;
          }
          if (this.activeLoginSubmitCode) {
            if (tok.type === "backspace") {
              if (this.activeLoginCodeBuffer.length > 0) {
                this.activeLoginCodeBuffer = this.activeLoginCodeBuffer.slice(0, -1);
              } else {
                this.activeCommandAbort?.abort();
                return;
              }
            } else if (tok.type === "enter") {
              const code = this.activeLoginCodeBuffer.trim();
              this.activeLoginCodeBuffer = "";
              if (code) {
                const sent = this.activeLoginSubmitCode(code);
                if (sent) {
                  process.stdout.write(`  ${this.c.gray}Submitted authorization code…${this.c.reset}\n`);
                }
              }
            } else if (tok.type === "text") {
              this.activeLoginCodeBuffer += tok.value;
            }
          }
        }
        return;
      }

      let shouldSubmitLine: string | null = null;

      for (const tok of tokens) {
        if (tok.type !== "ctrl_c") {
          this.statusNotice = null;
        }

        if (tok.type === "ctrl_c") {
          if (this.inputBuffer.length > 0) {
            // Cancel current typed command & close slash menu without killing proxy
            this.inputBuffer = "";
            this.cursorOffset = 0;
            this.selectedSuggestionIndex = 0;
            this.historyIndex = -1;
            this.lastCtrlCAt = 0;
          } else {
            const now = Date.now();
            if (now - this.lastCtrlCAt < 2000) {
              process.stdout.write(`\r\x1b[J${this.c.gray}Stopping CliDock…${this.c.reset}\n`);
              void (async () => {
                await this.stop();
                await this.opts.onShutdown();
              })();
              return;
            }
            this.lastCtrlCAt = now;
            this.statusNotice = "(Press Ctrl+C again within 2s or type /quit to stop server)";
          }
          continue;
        }

        if (tok.type === "esc") {
          this.inputBuffer = "";
          this.cursorOffset = 0;
          this.selectedSuggestionIndex = 0;
          this.historyIndex = -1;
          continue;
        }

        if (tok.type === "ctrl_l") {
          process.stdout.write(`\x1b[2J\x1b[H${this.renderBanner()}\n\n`);
          continue;
        }

        if (tok.type === "ctrl_u") {
          this.inputBuffer = "";
          this.cursorOffset = 0;
          this.selectedSuggestionIndex = 0;
          continue;
        }

        if (tok.type === "ctrl_w") {
          if (this.cursorOffset > 0) {
            const before = this.inputBuffer.slice(0, this.cursorOffset);
            const after = this.inputBuffer.slice(this.cursorOffset);
            const trimmedBefore = before.replace(/\S+\s*$/, "");
            this.inputBuffer = trimmedBefore + after;
            this.cursorOffset = trimmedBefore.length;
            this.selectedSuggestionIndex = 0;
          }
          continue;
        }

        if (tok.type === "home") {
          this.cursorOffset = 0;
          continue;
        }

        if (tok.type === "end") {
          this.cursorOffset = this.inputBuffer.length;
          continue;
        }

        if (tok.type === "left") {
          if (this.cursorOffset > 0) {
            const prevCp = Array.from(this.inputBuffer.slice(0, this.cursorOffset));
            prevCp.pop();
            this.cursorOffset = prevCp.join("").length;
          }
          continue;
        }

        if (tok.type === "right") {
          if (this.cursorOffset < this.inputBuffer.length) {
            const restCp = Array.from(this.inputBuffer.slice(this.cursorOffset));
            const first = restCp[0] ?? "";
            this.cursorOffset += first.length;
          }
          continue;
        }

        if (tok.type === "backspace") {
          if (this.cursorOffset > 0) {
            const beforeCp = Array.from(this.inputBuffer.slice(0, this.cursorOffset));
            beforeCp.pop();
            const newBefore = beforeCp.join("");
            this.inputBuffer = newBefore + this.inputBuffer.slice(this.cursorOffset);
            this.cursorOffset = newBefore.length;
            this.selectedSuggestionIndex = 0;
          }
          continue;
        }

        if (tok.type === "delete") {
          if (this.cursorOffset < this.inputBuffer.length) {
            const restCp = Array.from(this.inputBuffer.slice(this.cursorOffset));
            restCp.shift();
            this.inputBuffer = this.inputBuffer.slice(0, this.cursorOffset) + restCp.join("");
            this.selectedSuggestionIndex = 0;
          }
          continue;
        }

        if (tok.type === "up" || tok.type === "shift_tab") {
          if (this.inputBuffer.startsWith("/")) {
            const suggestions = getSlashCommandSuggestions(this.inputBuffer, this.getSuggestionContext());
            if (suggestions.length > 0) {
              this.selectedSuggestionIndex =
                (this.selectedSuggestionIndex - 1 + suggestions.length) % suggestions.length;
            }
          } else if (this.commandHistory.length > 0 && tok.type === "up") {
            if (this.historyIndex === -1) {
              this.historyIndex = this.commandHistory.length - 1;
            } else if (this.historyIndex > 0) {
              this.historyIndex -= 1;
            }
            this.inputBuffer = this.commandHistory[this.historyIndex];
            this.cursorOffset = this.inputBuffer.length;
          }
          continue;
        }

        if (tok.type === "down") {
          if (this.inputBuffer.startsWith("/")) {
            const suggestions = getSlashCommandSuggestions(this.inputBuffer, this.getSuggestionContext());
            if (suggestions.length > 0) {
              this.selectedSuggestionIndex = (this.selectedSuggestionIndex + 1) % suggestions.length;
            }
          } else if (this.historyIndex !== -1) {
            if (this.historyIndex < this.commandHistory.length - 1) {
              this.historyIndex += 1;
              this.inputBuffer = this.commandHistory[this.historyIndex];
            } else {
              this.historyIndex = -1;
              this.inputBuffer = "";
            }
            this.cursorOffset = this.inputBuffer.length;
          }
          continue;
        }

        if (tok.type === "tab") {
          const { completed } = applyTabCompletion(
            this.inputBuffer,
            this.selectedSuggestionIndex,
            this.getSuggestionContext(),
          );
          this.inputBuffer = completed;
          this.cursorOffset = completed.length;
          this.selectedSuggestionIndex = 0;
          continue;
        }

        if (tok.type === "enter") {
          let finalCmd = this.inputBuffer.trim();
          // If the slash menu is open and the user highlighted a matching command/sub-option,
          // execute the highlighted suggestion when the typed prefix doesn't already specify custom freeform args!
          if (this.inputBuffer.startsWith("/")) {
            const suggestions = getSlashCommandSuggestions(this.inputBuffer, this.getSuggestionContext());
            const sel = suggestions[this.selectedSuggestionIndex];
            if (sel) {
              const hasSpace = this.inputBuffer.slice(1).includes(" ");
              if (!hasSpace || sel.executeValue.toLowerCase().startsWith(finalCmd.toLowerCase())) {
                // If user typed `/op` + Enter on `/open <#>`, complete `/open ` into input instead of failing with usage error!
                if (sel.command === "/open" && !hasSpace) {
                  this.inputBuffer = "/open ";
                  this.cursorOffset = this.inputBuffer.length;
                  this.selectedSuggestionIndex = 0;
                  continue;
                }
                finalCmd = sel.executeValue;
              }
            }
          }
          shouldSubmitLine = finalCmd;
          break;
        }

        if (tok.type === "text") {
          const before = this.inputBuffer.slice(0, this.cursorOffset);
          const after = this.inputBuffer.slice(this.cursorOffset);
          this.inputBuffer = before + tok.value + after;
          this.cursorOffset = before.length + tok.value.length;
          this.selectedSuggestionIndex = 0;
        }
      }

      if (shouldSubmitLine !== null) {
        const lineToRun = shouldSubmitLine;
        const displayEcho = lineToRun || this.inputBuffer;
        this.inputBuffer = "";
        this.cursorOffset = 0;
        this.selectedSuggestionIndex = 0;
        this.historyIndex = -1;

        if (!lineToRun) {
          process.stdout.write(`\r\x1b[J${this.c.bold}${this.c.cyan}clidock${this.c.reset} ${this.c.gray}›${this.c.reset} \n`);
          this.renderPromptAndMenu();
          return;
        }

        if (this.commandHistory[this.commandHistory.length - 1] !== lineToRun) {
          this.commandHistory.push(lineToRun);
          if (this.commandHistory.length > 100) this.commandHistory.shift();
        }

        // Erase open slash dropdown cleanly, leave echoed command on the prompt line, and execute!
        process.stdout.write(
          `\r\x1b[J${this.c.bold}${this.c.cyan}clidock${this.c.reset} ${this.c.gray}›${this.c.reset} ${displayEcho}\n`,
        );

        this.busyExecuting = true;
        const abortController = new AbortController();
        this.activeCommandAbort = abortController;
        this.activeLoginSubmitCode = null;
        this.activeLoginCodeBuffer = "";

        void (async () => {
          try {
            const res = await this.executeCommand(lineToRun, {
              interactiveTty: true,
              signal: abortController.signal,
              onLoginReadyForCode: (submitFn) => {
                this.activeLoginSubmitCode = submitFn;
              },
            });
            if (res.output) {
              process.stdout.write(`${res.output}\n\n`);
            }
            if (res.shouldExit) {
              await this.stop();
              await this.opts.onShutdown();
              return;
            }
          } catch (err) {
            process.stdout.write(`${this.c.red}Command error: ${err instanceof Error ? err.message : String(err)}${this.c.reset}\n\n`);
          } finally {
            this.busyExecuting = false;
            this.activeCommandAbort = null;
            this.activeLoginSubmitCode = null;
            this.activeLoginCodeBuffer = "";
            if (this.replActive && !this.inInspectorMode) {
              this.renderPromptAndMenu();
            }
          }
        })();
        return;
      }

      this.renderPromptAndMenu();
    };

    process.stdin.on("data", this.stdinHandler);
    this.renderPromptAndMenu();
  }

  public async stop(): Promise<void> {
    this.replActive = false;
    this.activeCommandAbort?.abort();
    this.activeCommandAbort = null;

    if (this.unsubComplete) {
      this.unsubComplete();
      this.unsubComplete = null;
    }
    if (this.stdinHandler) {
      process.stdin.removeListener("data", this.stdinHandler);
      this.stdinHandler = null;
    }
    if (this.resizeHandler) {
      process.stdout.removeListener("resize", this.resizeHandler);
      this.resizeHandler = null;
    }
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignore
      }
    }
  }
}

async function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  onAbort?: () => void,
): Promise<{ cancelled: true } | { cancelled: false; value: T }> {
  if (!signal) {
    const value = await promise;
    return { cancelled: false, value };
  }
  if (signal.aborted) {
    onAbort?.();
    return { cancelled: true };
  }
  return new Promise((resolve, reject) => {
    const handleAbort = (): void => {
      onAbort?.();
      resolve({ cancelled: true });
    };
    signal.addEventListener("abort", handleAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", handleAbort);
        resolve({ cancelled: false, value });
      },
      (err) => {
        signal.removeEventListener("abort", handleAbort);
        if (signal.aborted) {
          resolve({ cancelled: true });
        } else {
          reject(err);
        }
      },
    );
  });
}
