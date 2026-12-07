import type { AuthStatusResult } from "../auth_controller.ts";
import { computeLoginExpiryInfo } from "../core/auth_expiry.ts";
import { formatByteSize, type RequestLogEntry, type TelemetrySummary } from "../core/telemetry.ts";
import type { QuotaBucketInfo, QuotaSnapshot } from "../engine.ts";
import type { ModelDefinition } from "../model_catalog.ts";

export interface AnsiPalette {
  reset: string;
  bold: string;
  dim: string;
  italic: string;
  cyan: string;
  blue: string;
  green: string;
  yellow: string;
  red: string;
  magenta: string;
  gray: string;
  bgSelect: string;
}

export function createPalette(enableColor: boolean = true): AnsiPalette {
  if (!enableColor) {
    return {
      reset: "",
      bold: "",
      dim: "",
      italic: "",
      cyan: "",
      blue: "",
      green: "",
      yellow: "",
      red: "",
      magenta: "",
      gray: "",
      bgSelect: "",
    };
  }
  return {
    reset: "\x1b[0m",
    bold: "\x1b[1m",
    dim: "\x1b[2m",
    italic: "\x1b[3m",
    cyan: "\x1b[36m",
    blue: "\x1b[34m",
    green: "\x1b[32m",
    yellow: "\x1b[33m",
    red: "\x1b[31m",
    magenta: "\x1b[35m",
    gray: "\x1b[90m",
    bgSelect: "\x1b[48;5;236m",
  };
}

// Strips CSI and OSC ANSI sequences so column math matches exact visible character cells
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

function isDoubleWidthCodePoint(cp: number): boolean {
  return (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0x3247 && cp !== 0x303f) ||
      (cp >= 0x3250 && cp <= 0x4dbf) ||
      (cp >= 0x4e00 && cp <= 0xa4c6) ||
      (cp >= 0xa960 && cp <= 0xa97c) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6b) ||
      (cp >= 0xff01 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  );
}

export function visibleWidth(text: string): number {
  const plain = stripAnsi(text);
  let width = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) continue;
    width += isDoubleWidthCodePoint(cp) ? 2 : 1;
  }
  return width;
}

export function padVisibleEnd(text: string, targetWidth: number): string {
  const w = visibleWidth(text);
  if (w >= targetWidth) return text;
  return `${text}${" ".repeat(targetWidth - w)}`;
}

export function truncateVisible(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (visibleWidth(text) <= maxWidth) return text;
  // Walk raw string preserving ANSI codes while counting visible cells
  let out = "";
  let cells = 0;
  let i = 0;
  let sawAnsi = false;
  while (i < text.length) {
    if (text.charCodeAt(i) === 0x1b) {
      const rest = text.slice(i);
      const m = rest.match(/^\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/);
      if (m) {
        sawAnsi = true;
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    const cp = text.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(cp);
    const w = isDoubleWidthCodePoint(cp) ? 2 : 1;
    if (cells + w > maxWidth - 1) {
      out += "…";
      break;
    }
    out += ch;
    cells += w;
    i += ch.length;
  }
  return sawAnsi ? `${out}\x1b[0m` : out;
}

export function getTerminalColumns(fallback: number = 96): number {
  const cols = typeof process.stdout?.columns === "number" && process.stdout.columns > 0 ? process.stdout.columns : fallback;
  return Math.max(60, cols);
}

/**
 * Renders a rounded Unicode box where top, divider, inner rows, and bottom borders
 * are 100% column-aligned in Apple Terminal.app, iTerm2, Ghostty, Kitty, and VS Code.
 */
export function renderFramedBox(opts: {
  title: string;
  sections: ReadonlyArray<readonly string[]>;
  palette: AnsiPalette;
  borderColor?: string;
  minInnerWidth?: number;
  maxTotalWidth?: number;
}): string {
  const c = opts.palette;
  const bc = opts.borderColor ?? c.cyan;
  const termCols = getTerminalColumns();
  const maxTotal = Math.min(opts.maxTotalWidth ?? 108, termCols - 2);
  const titlePlainLen = visibleWidth(opts.title);

  let maxRowWidth = Math.max(opts.minInnerWidth ?? 68, titlePlainLen + 6);
  for (const sec of opts.sections) {
    for (const row of sec) {
      const rw = visibleWidth(row);
      if (rw > maxRowWidth) maxRowWidth = rw;
    }
  }

  // Total width = "│  " (3) + innerWidth + "  │" (3) = innerWidth + 6
  const innerWidth = Math.max(40, Math.min(maxTotal - 6, maxRowWidth));
  const horizontalSpan = innerWidth + 4; // inside ╭ ... ╮

  const titleSegment = `─── ${opts.title} `;
  const titleSegWidth = visibleWidth(titleSegment);
  const remainingDashes = Math.max(1, horizontalSpan - titleSegWidth);
  const topBorder = `${c.bold}${bc}╭─── ${opts.title} ${"─".repeat(remainingDashes)}╮${c.reset}`;
  const midBorder = `${bc}├${"─".repeat(horizontalSpan)}┤${c.reset}`;
  const botBorder = `${c.bold}${bc}╰${"─".repeat(horizontalSpan)}╯${c.reset}`;

  const out: string[] = [topBorder];
  const nonEmptySections = opts.sections.filter((s) => s.length > 0);
  for (let sIdx = 0; sIdx < nonEmptySections.length; sIdx += 1) {
    if (sIdx > 0) out.push(midBorder);
    for (const rawRow of nonEmptySections[sIdx]) {
      const fitted = visibleWidth(rawRow) > innerWidth ? truncateVisible(rawRow, innerWidth) : rawRow;
      const padded = padVisibleEnd(fitted, innerWidth);
      out.push(`${bc}│${c.reset}  ${padded}  ${bc}│${c.reset}`);
    }
  }
  out.push(botBorder);
  return out.join("\n");
}

export function renderSectionHeader(title: string, c: AnsiPalette, width?: number): string {
  const target = Math.min(width ?? 88, getTerminalColumns() - 2);
  const prefix = `━━━ ${title} `;
  const rem = Math.max(3, target - visibleWidth(prefix));
  return `${c.bold}${c.cyan}${prefix}${"━".repeat(rem)}${c.reset}`;
}

export function formatDurationCompact(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

export function formatResetCountdown(resetsAtSec: number | null, windowFallback?: string | null): string {
  if (resetsAtSec === null || !Number.isFinite(resetsAtSec)) {
    return windowFallback ?? "";
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const diff = resetsAtSec - nowSec;
  const resetDate = new Date(resetsAtSec * 1000);
  const timeStr = resetDate.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const dateStr = resetDate.toLocaleDateString([], { month: "short", day: "numeric" });

  if (diff <= 0) return "resetting now";
  const days = Math.floor(diff / 86400);
  const hours = Math.floor((diff % 86400) / 3600);
  const mins = Math.floor((diff % 3600) / 60);

  if (days > 0) {
    return `resets in ${days}d ${hours}h (${dateStr}, ${timeStr})`;
  }
  if (hours > 0) {
    return `resets in ${hours}h ${mins}m (${timeStr})`;
  }
  return `resets in ${Math.max(1, mins)}m (${timeStr})`;
}

export function renderProgressBar(
  usedFraction: number | null,
  width: number,
  c: AnsiPalette,
  opts?: { disabled?: boolean },
): string {
  if (opts?.disabled) {
    return `${c.red}${"─".repeat(width)}${c.reset}`;
  }
  if (usedFraction === null || !Number.isFinite(usedFraction)) {
    return `${c.gray}${"░".repeat(width)}${c.reset}`;
  }
  const clamped = Math.min(1, Math.max(0, usedFraction));
  const filled = Math.round(clamped * width);
  const empty = Math.max(0, width - filled);
  const barColor = clamped >= 0.9 ? c.red : clamped >= 0.65 ? c.yellow : c.green;
  return `${barColor}${"█".repeat(filled)}${c.gray}${"░".repeat(empty)}${c.reset}`;
}

export function providerDisplayName(provider: string): string {
  if (provider === "claude") return "Claude Code";
  if (provider === "codex") return "OpenAI Codex";
  if (provider === "agy") return "Google Antigravity";
  if (provider === "gateway") return "Unified Gateway";
  return provider;
}

export function formatNumber(n: number): string {
  return n.toLocaleString("en-US");
}

function synthesizeBucketsFromLegacyWindows(quota: QuotaSnapshot): QuotaBucketInfo[] {
  if (quota.buckets && quota.buckets.length > 0) {
    return quota.buckets;
  }
  const out: QuotaBucketInfo[] = [];
  if (quota.fiveHour && quota.fiveHour.utilization !== null) {
    const u = Math.min(1, Math.max(0, quota.fiveHour.utilization));
    out.push({
      id: "five_hour",
      label: "5-Hour Window",
      utilization: u,
      remainingFraction: 1 - u,
      usedPercent: Math.round(u * 1000) / 10,
      remainingPercent: Math.round((1 - u) * 1000) / 10,
      resetsAt: quota.fiveHour.resetsAt,
      resetsAtIso: quota.fiveHour.resetsAt ? new Date(quota.fiveHour.resetsAt * 1000).toISOString() : null,
      status: quota.fiveHour.status ?? "allowed",
    });
  }
  if (quota.sevenDay && quota.sevenDay.utilization !== null) {
    const u = Math.min(1, Math.max(0, quota.sevenDay.utilization));
    out.push({
      id: "seven_day",
      label: "7-Day Window",
      utilization: u,
      remainingFraction: 1 - u,
      usedPercent: Math.round(u * 1000) / 10,
      remainingPercent: Math.round((1 - u) * 1000) / 10,
      resetsAt: quota.sevenDay.resetsAt,
      resetsAtIso: quota.sevenDay.resetsAt ? new Date(quota.sevenDay.resetsAt * 1000).toISOString() : null,
      status: quota.sevenDay.status ?? "allowed",
    });
  }
  return out;
}

export interface ProviderQuotaRenderInput {
  provider: string;
  binaryVersion?: string | null;
  url?: string | null;
  auth?: AuthStatusResult | null;
  quota?: QuotaSnapshot | null;
  modelCount?: number;
}

export function renderUsageReport(
  providers: readonly ProviderQuotaRenderInput[],
  telemetry: TelemetrySummary,
  c: AnsiPalette,
): string {
  const lines: string[] = [];
  lines.push(renderSectionHeader("Subscription Quotas & Live Usage", c));

  for (const item of providers) {
    const title = providerDisplayName(item.provider);
    const ver = item.binaryVersion ? ` ${c.gray}v${item.binaryVersion}${c.reset}` : "";
    const loggedIn = item.auth?.loggedIn ?? Boolean(item.quota);
    const expiry = loggedIn ? computeLoginExpiryInfo(item.auth?.loginExpiresAt) : null;
    const expiryBadge = expiry?.warningText
      ? expiry.expired
        ? ` ${c.red}⚠ ${expiry.warningText}${c.reset}`
        : ` ${c.yellow}⚠ ${expiry.warningText}${c.reset}`
      : "";
    const authBadge = loggedIn
      ? `${c.green}● signed in${c.reset}${item.auth?.subscriptionType ? ` ${c.dim}(${item.auth.subscriptionType})${c.reset}` : ""}${item.auth?.email ? ` ${c.gray}· ${item.auth.email}${c.reset}` : ""}${expiryBadge}`
      : `${c.yellow}○ not signed in${c.reset} ${c.gray}(run /login ${item.provider})${c.reset}`;
    const urlPart = item.url ? `  ${c.gray}${item.url}${c.reset}` : "";

    lines.push("");
    lines.push(`  ${c.bold}${title}${c.reset}${ver}  ${authBadge}${urlPart}`);

    if (!loggedIn && !item.quota) {
      lines.push(`    ${c.gray}No active subscription session. Type ${c.reset}${c.cyan}/login ${item.provider}${c.reset}${c.gray} to authenticate.${c.reset}`);
      continue;
    }

    if (!item.quota) {
      lines.push(`    ${c.gray}Live quota not yet reported by provider backend.${c.reset}`);
      continue;
    }

    const buckets = synthesizeBucketsFromLegacyWindows(item.quota);
    if (buckets.length === 0) {
      const unlocked =
        typeof item.quota.raw?.unlockedModelsCount === "number"
          ? item.quota.raw.unlockedModelsCount
          : item.modelCount;
      lines.push(
        `    ${c.green}Subscription active${c.reset}${unlocked ? ` · ${c.bold}${unlocked}${c.reset} models unlocked on account` : ""}`,
      );
    } else {
      const seenGroupNotes = new Set<string>();
      for (const b of buckets) {
        if (b.group && b.modelIds && b.modelIds.length > 0 && !seenGroupNotes.has(b.group)) {
          seenGroupNotes.add(b.group);
          lines.push(`    ${c.dim}${b.group}:${c.reset} ${c.gray}${truncateVisible(b.modelIds.join(", "), 84)}${c.reset}`);
        }
        const label = padVisibleEnd(truncateVisible(b.label, 28), 28);
        const bar = renderProgressBar(b.utilization, 22, c, { disabled: b.disabled });
        let pctText: string;
        if (b.disabled || b.status === "disabled") {
          pctText = padVisibleEnd(`${c.red}Disabled${c.reset}`, 18);
        } else if (b.usedPercent !== null && b.remainingPercent !== null) {
          const pctColor = b.usedPercent >= 90 ? c.red : b.usedPercent >= 65 ? c.yellow : c.green;
          pctText = padVisibleEnd(
            `${pctColor}${b.usedPercent.toFixed(0).padStart(3, " ")}% used${c.reset} ${c.gray}(${b.remainingPercent.toFixed(0)}% left)${c.reset}`,
            18,
          );
        } else {
          pctText = padVisibleEnd(`${c.gray}n/a${c.reset}`, 18);
        }
        const resetNote = formatResetCountdown(b.resetsAt, b.refreshWindowLabel);
        lines.push(`    ${label} ${bar}  ${pctText}${resetNote ? `  ${c.gray}· ${resetNote}${c.reset}` : ""}`);
      }
    }

    if (item.quota.credits) {
      const credColor = item.quota.credits.enabled ? c.cyan : c.gray;
      lines.push(`    ${c.dim}Credits / Extra:${c.reset} ${credColor}${item.quota.credits.label}${c.reset}`);
    }

    if (item.quota.accountTokenUsage && typeof item.quota.accountTokenUsage === "object") {
      const summary = (item.quota.accountTokenUsage as Record<string, unknown>).summary as Record<string, unknown> | undefined;
      if (summary && typeof summary.lifetimeTokens === "number") {
        const streak = typeof summary.currentStreakDays === "number" ? ` · streak ${summary.currentStreakDays}d` : "";
        lines.push(
          `    ${c.dim}Account History:${c.reset} ${formatNumber(summary.lifetimeTokens)} lifetime tokens${streak}`,
        );
      }
    }
  }

  // Live CliDock Session Request & Token Accounting
  lines.push("");
  lines.push(renderSectionHeader("Live Session Request & Token Telemetry", c));
  lines.push(
    `  Requests: ${c.bold}${formatNumber(telemetry.totalRequests)}${c.reset} total (${formatNumber(telemetry.llmRequests)} LLM · ${c.yellow}${telemetry.activeRequests} active${c.reset} · ${telemetry.errorRequests > 0 ? c.red : c.gray}${telemetry.errorRequests} errors${c.reset})   Uptime: ${telemetry.uptimeSec}s`,
  );
  lines.push(
    `  Tokens:   ${c.bold}${formatNumber(telemetry.tokens.total)}${c.reset} total  ${c.gray}[${c.reset}in: ${c.cyan}${formatNumber(telemetry.tokens.input)}${c.reset} · cached: ${c.magenta}${formatNumber(telemetry.tokens.cached)}${c.reset} · out: ${c.green}${formatNumber(telemetry.tokens.output)}${c.reset}${telemetry.tokens.reasoning > 0 ? ` ${c.dim}(think: ${formatNumber(telemetry.tokens.reasoning)})${c.reset}` : ""}${c.gray}]${c.reset}`,
  );

  const modelEntries = Object.values(telemetry.byModel);
  if (modelEntries.length > 0) {
    lines.push("");
    lines.push(`  ${c.dim}Model                         Provider   Reqs       In Tok      Out Tok   Cached Tok   Avg Time${c.reset}`);
    for (const m of modelEntries) {
      const mName = padVisibleEnd(truncateVisible(m.model, 28), 28);
      const prov = padVisibleEnd(truncateVisible(m.provider, 9), 9);
      const reqs = String(m.requests).padStart(5, " ");
      const inT = formatNumber(m.inputTokens).padStart(11, " ");
      const outT = formatNumber(m.outputTokens).padStart(11, " ");
      const caT = formatNumber(m.cachedTokens).padStart(11, " ");
      const lat = formatDurationCompact(m.avgLatencyMs).padStart(9, " ");
      lines.push(`  ${c.bold}${mName}${c.reset}  ${c.gray}${prov}${c.reset} ${reqs}  ${inT}  ${outT}  ${caT}  ${lat}`);
    }
  }

  return lines.join("\n");
}

export function renderCollapsedLogLine(entry: RequestLogEntry, c: AnsiPalette, selected: boolean = false, expanded: boolean = false): string {
  const arrow = expanded ? "▼" : "▸";
  const seqStr = `#${entry.seq}`.padEnd(4, " ");
  const methodColor = entry.method === "POST" ? c.magenta : c.cyan;
  const statusStr =
    entry.status === "pending"
      ? `${c.yellow}RUN ${c.reset}`
      : entry.status >= 400
        ? `${c.red}${entry.status}${c.reset}`
        : `${c.green}${entry.status}${c.reset}`;
  const prov = entry.routedProvider ? `${entry.provider}→${entry.routedProvider}` : entry.provider;
  const modelTag = entry.resolvedModel ?? entry.model;
  const effortTag = entry.effort ? ` · effort:${entry.effort}` : "";
  const thinkTag = entry.thinking && entry.thinking !== "disabled" ? ` · think:${entry.thinking}` : "";
  const fastTag = entry.fastMode ? " · fast" : "";
  const webTag = entry.webSearch ? " · web" : "";
  const sessHit = entry.responseHeaders["X-CliDock-Session"] === "hit" ? " · cache:HIT" : "";
  const failoverHeader = entry.responseHeaders["X-CliDock-Failover"];
  const failoverTag = failoverHeader ? ` · ↪${failoverHeader}` : "";
  const aliasHeader = entry.responseHeaders["X-CliDock-Alias"];
  const aliasTag = aliasHeader ? ` · alias` : "";
  const metaBracket = modelTag ? `[${prov} · ${modelTag}${effortTag}${thinkTag}${fastTag}${webTag}${sessHit}${failoverTag}${aliasTag}]` : `[${prov}]`;

  const dur = entry.status === "pending" ? "running…" : formatDurationCompact(entry.durationMs);
  const tokStr =
    entry.usage.totalTokens > 0
      ? `  ${c.gray}in:${entry.usage.inputTokens}${entry.usage.cachedTokens > 0 ? ` ${c.magenta}cache:${entry.usage.cachedTokens}${c.gray}` : ""} out:${entry.usage.outputTokens}${entry.usage.reasoningTokens > 0 ? `(think:${entry.usage.reasoningTokens})` : ""}${c.reset}`
      : "";

  const bg = selected ? c.bgSelect : "";
  const line1 = `${bg}${c.bold}${arrow} ${seqStr}${c.reset}${bg} ${methodColor}${entry.method.padEnd(4, " ")}${c.reset}${bg} ${entry.path.padEnd(22, " ")} ${statusStr}${bg}  ${c.cyan}${metaBracket}${c.reset}${bg}  ${c.dim}${dur}${c.reset}${tokStr}${c.reset}`;
  const line2 = `${bg}       ${c.gray}↳${c.reset}${bg} ${c.dim}In:${c.reset}${bg} ${entry.collapsedPrompt}  ${c.gray}→${c.reset}${bg}  ${c.dim}Out:${c.reset}${bg} ${entry.collapsedResponse}${c.reset}`;
  return `${line1}\n${line2}`;
}

export function renderExpandedLogDetail(entry: RequestLogEntry, c: AnsiPalette): string {
  const out: string[] = [];
  const bar = `${c.gray}     │${c.reset}`;
  out.push(`${bar} ${c.bold}${c.cyan}── Request #${entry.seq} Full Inspector (${entry.id}) ──${c.reset}`);
  out.push(
    `${bar} ${c.dim}Time:${c.reset} ${entry.startedAt}   ${c.dim}Duration:${c.reset} ${formatDurationCompact(entry.durationMs)}${entry.ttftMs !== null ? ` (TTFT ${formatDurationCompact(entry.ttftMs)})` : ""}   ${c.dim}Stream:${c.reset} ${entry.stream}`,
  );
  out.push(
    `${bar} ${c.dim}Protocol:${c.reset} ${entry.protocol}   ${c.dim}Provider:${c.reset} ${entry.routedProvider ? `${entry.provider} → ${entry.routedProvider}` : entry.provider}   ${c.dim}Model:${c.reset} ${entry.model ?? "-"} → ${c.bold}${entry.resolvedModel ?? entry.model ?? "-"}${c.reset}`,
  );
  const sessStatus = entry.responseHeaders["X-CliDock-Session"];
  const failoverVal = entry.responseHeaders["X-CliDock-Failover"];
  const actualModelVal = entry.responseHeaders["X-CliDock-Model-Actual"];
  const aliasVal = entry.responseHeaders["X-CliDock-Alias"];
  out.push(
    `${bar} ${c.dim}Controls:${c.reset} effort=${c.yellow}${entry.effort ?? "default"}${c.reset} · thinking=${entry.thinking ?? "default"} · fastMode=${entry.fastMode} · webSearch=${entry.webSearch} · stopReason=${entry.stopReason ?? "-"}${sessStatus ? ` · session=${sessStatus === "hit" ? `${c.green}HIT (reused warm session)${c.reset}` : "miss"}` : ""}${failoverVal ? ` · failover=${c.yellow}${failoverVal}${actualModelVal ? ` (${actualModelVal})` : ""}${c.reset}` : ""}${aliasVal ? ` · alias=${c.cyan}${aliasVal}${c.reset}` : ""}`,
  );
  out.push(
    `${bar} ${c.dim}Tokens:${c.reset} input=${c.cyan}${entry.usage.inputTokens}${c.reset} (uncached) · cached=${c.magenta}${entry.usage.cachedTokens}${c.reset} · output=${c.green}${entry.usage.outputTokens}${c.reset}${entry.usage.reasoningTokens > 0 ? ` (thinking=${entry.usage.reasoningTokens})` : ""} · total=${c.bold}${entry.usage.totalTokens}${c.reset}`,
  );

  if (entry.attachments.length > 0) {
    out.push(`${bar} ${c.bold}${c.magenta}Multimodal Attachments (${entry.attachments.length}):${c.reset}`);
    for (const att of entry.attachments) {
      out.push(
        `${bar}   • [${att.kind.toUpperCase()}] ${att.mediaType} (${att.sourceType}${att.bytesApprox > 0 ? `, ${formatByteSize(att.bytesApprox)}` : ""}${att.title ? `, title="${att.title}"` : ""})`,
      );
    }
  }

  if (entry.toolsOffered.length > 0) {
    out.push(`${bar} ${c.dim}Tools Offered (${entry.toolsOffered.length}):${c.reset} ${entry.toolsOffered.join(", ")}`);
  }

  if (entry.systemPrompt) {
    out.push(`${bar} ${c.bold}System Prompt:${c.reset}`);
    for (const ln of entry.systemPrompt.split(/\r?\n/).slice(0, 16)) {
      out.push(`${bar}   ${c.gray}${ln}${c.reset}`);
    }
  }

  if (entry.messages.length > 0) {
    out.push(`${bar} ${c.bold}Messages (${entry.messages.length}):${c.reset}`);
    for (let i = 0; i < entry.messages.length; i += 1) {
      const m = entry.messages[i];
      out.push(`${bar}   ${c.cyan}[${i + 1}] ${m.role.toUpperCase()}:${c.reset}`);
      for (const blk of m.blocks) {
        const lines = blk.preview.split(/\r?\n/).slice(0, 14);
        out.push(`${bar}     (${blk.type}) ${lines[0] ?? ""}`);
        for (const extra of lines.slice(1)) {
          out.push(`${bar}       ${extra}`);
        }
      }
    }
  }

  if (entry.responseThinking) {
    out.push(`${bar} ${c.bold}${c.yellow}Assistant Thinking / Reasoning:${c.reset}`);
    for (const ln of entry.responseThinking.split(/\r?\n/).slice(0, 20)) {
      out.push(`${bar}   ${c.dim}${ln}${c.reset}`);
    }
  }

  if (entry.responseText) {
    out.push(`${bar} ${c.bold}${c.green}Assistant Output:${c.reset}`);
    for (const ln of entry.responseText.split(/\r?\n/).slice(0, 30)) {
      out.push(`${bar}   ${ln}`);
    }
  }

  if (entry.responseToolCalls.length > 0) {
    out.push(`${bar} ${c.bold}${c.magenta}Assistant Tool Calls (${entry.responseToolCalls.length}):${c.reset}`);
    for (const tc of entry.responseToolCalls) {
      out.push(`${bar}   • ${c.bold}${tc.name}${c.reset} (id=${tc.id}): ${tc.argumentsJson}`);
    }
  }

  if (entry.errorMessage) {
    out.push(`${bar} ${c.bold}${c.red}Error:${c.reset} ${entry.errorMessage}`);
  }

  out.push(`${c.gray}     ╰──────────────────────────────────────────────────────────────────────────${c.reset}`);
  return out.join("\n");
}

export function renderModelsTable(models: readonly ModelDefinition[], c: AnsiPalette, filterProvider?: string, filterQuery?: string): string {
  let filtered = models;
  if (filterProvider) {
    const p = filterProvider.toLowerCase();
    filtered = filtered.filter((m) => m.provider === p || m.id.startsWith(`${p}/`));
  }
  if (filterQuery) {
    const q = filterQuery.toLowerCase();
    filtered = filtered.filter((m) => m.id.toLowerCase().includes(q) || m.display_name.toLowerCase().includes(q));
  }
  // Hide gateway duplicate prefixed aliases unless explicitly queried so the table is super clean
  if (!filterQuery && filtered.some((m) => !m.id.includes("/"))) {
    filtered = filtered.filter((m) => !m.id.includes("/"));
  }

  const lines: string[] = [];
  lines.push(renderSectionHeader(`Synced Subscription Models (${filtered.length})`, c));
  lines.push(`  ${c.dim}Model ID                          Provider   Context   Modalities             Efforts${c.reset}`);
  for (const m of filtered) {
    const id = padVisibleEnd(truncateVisible(m.id, 32), 32);
    const prov = padVisibleEnd(truncateVisible(m.provider ?? "-", 9), 9);
    const ctx = m.context_window
      ? m.context_window >= 1_000_000
        ? `${(m.context_window / 1_000_000).toFixed(0)}M`.padStart(7, " ")
        : `${Math.round(m.context_window / 1000)}K`.padStart(7, " ")
      : "   200K";
    const mods = padVisibleEnd(
      truncateVisible(
        (m.input_modalities ?? ["text"])
          .map((x) => (x === "document" ? "pdf" : x === "image" ? "img" : x))
          .join("+"),
        21,
      ),
      21,
    );
    const efforts = (m.supported_efforts ?? []).join(",");
    lines.push(`  ${c.bold}${id}${c.reset}  ${c.cyan}${prov}${c.reset}  ${ctx}   ${c.gray}${mods}${c.reset}  ${c.dim}${efforts}${c.reset}`);
  }
  return lines.join("\n");
}
