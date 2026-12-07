import http from "node:http";
import readline from "node:readline";
import type { RequestLogEntry } from "../core/telemetry.ts";
import type { ModelDefinition } from "../model_catalog.ts";
import { collectLiveMonitorSnapshot } from "./monitor_cli.ts";
import {
  createPalette,
  renderCollapsedLogLine,
  renderExpandedLogDetail,
  renderFramedBox,
  renderModelsTable,
  renderSectionHeader,
  renderUsageReport,
} from "./usage_renderer.ts";

export interface AttachCliOptions {
  host?: string;
  port?: number;
  apiKey?: string;
  enableColor?: boolean;
}

function httpGetJson(url: string, apiKey?: string, timeoutMs: number = 6000): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (apiKey) {
      headers["x-api-key"] = apiKey;
      headers.Authorization = `Bearer ${apiKey}`;
    }
    const req = http.get(url, { headers, timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        resolve(null);
        return;
      }
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
        } catch {
          resolve(null);
        }
      });
    });
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.on("error", () => resolve(null));
  });
}

function subscribeLiveLogsSse(
  baseUrl: string,
  apiKey: string | undefined,
  onEvent: (eventType: string, payload: Record<string, unknown>) => void,
): () => void {
  const headers: Record<string, string> = { Accept: "text/event-stream" };
  if (apiKey) {
    headers["x-api-key"] = apiKey;
    headers.Authorization = `Bearer ${apiKey}`;
  }
  let closed = false;
  let activeReq: http.ClientRequest | null = null;
  let retryTimer: NodeJS.Timeout | null = null;

  const connect = (): void => {
    if (closed) return;
    activeReq = http.get(`${baseUrl}/v1/clidock/logs/stream`, { headers }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return;
      }
      let curEvent = "message";
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buf += chunk;
        let idx = buf.indexOf("\n");
        while (idx !== -1) {
          const line = buf.slice(0, idx).replace(/\r$/, "");
          buf = buf.slice(idx + 1);
          if (line === "") {
            curEvent = "message";
          } else if (line.startsWith("event:")) {
            curEvent = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            const rawData = line.slice(5).trim();
            try {
              const parsed = JSON.parse(rawData) as Record<string, unknown>;
              onEvent(curEvent, parsed);
            } catch {
              // ignore non-json comments/frames
            }
          }
          idx = buf.indexOf("\n");
        }
      });
      res.on("end", () => {
        if (!closed) {
          retryTimer = setTimeout(connect, 2000);
          retryTimer.unref();
        }
      });
    });
    activeReq.on("error", () => {
      if (!closed) {
        retryTimer = setTimeout(connect, 3000);
        retryTimer.unref();
      }
    });
  };

  connect();

  return () => {
    closed = true;
    if (retryTimer) clearTimeout(retryTimer);
    activeReq?.destroy();
  };
}

/**
 * Attaches an interactive terminal inspector directly to an already-running CliDock daemon/server
 * over localhost HTTP + SSE without starting a duplicate server or stopping the daemon on exit.
 */
export async function runAttachInteractiveSession(opts: AttachCliOptions): Promise<number> {
  const host = opts.host ?? "127.0.0.1";
  const candidatePorts = opts.port ? [opts.port] : [4140, 4141, 4142, 4143];
  const enableColor = opts.enableColor !== false;
  const c = createPalette(enableColor);

  const initial = await collectLiveMonitorSnapshot({
    host,
    ports: candidatePorts,
    apiKey: opts.apiKey,
    refreshQuotas: true,
    enableColor,
  });

  if (initial.source !== "live_server" || initial.connectedUrls.length === 0) {
    console.error(
      `${c.red}No running CliDock daemon or server found on ${host} (checked ports: ${candidatePorts.join(", ")}).${c.reset}`,
    );
    console.error(`${c.gray}Start one with \`clidock daemon install\` or \`clidock all --headless\`.${c.reset}`);
    return 1;
  }

  const baseUrl = initial.connectedUrls[0];
  let liveFeedEnabled = true;

  console.log(
    renderFramedBox({
      title: "CliDock Attached TUI (Background Daemon)",
      sections: [
        [
          `${c.green}● Attached to ${baseUrl}${c.reset}  ${c.gray}(exiting detaches cleanly; daemon keeps running)${c.reset}`,
          `${c.dim}Commands:${c.reset} ${c.cyan}/usage${c.reset} · ${c.cyan}/logs${c.reset} · ${c.cyan}/open <#>${c.reset} · ${c.cyan}/models${c.reset} · ${c.cyan}/status${c.reset} · ${c.cyan}/live [on|off]${c.reset} · ${c.cyan}/detach${c.reset}`,
        ],
      ],
      palette: c,
    }),
  );
  console.log(renderUsageReport(initial.providers, initial.telemetry, c));

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: `${c.cyan}clidock(attached)>${c.reset} `,
  });

  const unsubSse = subscribeLiveLogsSse(baseUrl, opts.apiKey, (evType, payload) => {
    if (!liveFeedEnabled) return;
    if (evType === "log_complete" && payload.entry && typeof payload.entry === "object") {
      const entry = payload.entry as RequestLogEntry;
      process.stdout.write(`\r\x1b[K${renderCollapsedLogLine(entry, c, false, false)}\n`);
      rl.prompt(true);
    }
  });

  const handleLine = async (rawLine: string): Promise<boolean> => {
    const trimmed = rawLine.trim();
    if (!trimmed) return false;
    const parts = trimmed.split(/\s+/);
    const cmd = parts[0].toLowerCase();

    if (cmd === "/detach" || cmd === "/quit" || cmd === "/exit" || cmd === "q") {
      return true;
    }

    if (cmd === "/help" || cmd === "/?") {
      console.log(
        [
          `${c.cyan}/usage${c.reset}           Refresh live subscription quotas & token totals`,
          `${c.cyan}/logs [limit]${c.reset}    Show recent HTTP requests from the daemon`,
          `${c.cyan}/open <#>${c.reset}        Inspect full prompt, thinking, tools & headers for log #`,
          `${c.cyan}/models [query]${c.reset}  List synced models & aliases from the daemon`,
          `${c.cyan}/status${c.reset}          Show live gateway/provider health & circuit breakers`,
          `${c.cyan}/live [on|off]${c.reset}   Toggle live streaming HTTP request feed`,
          `${c.cyan}/clear${c.reset}           Clear terminal screen`,
          `${c.cyan}/detach${c.reset}          Detach terminal (leaves background daemon running)`,
        ].join("\n"),
      );
      return false;
    }

    if (cmd === "/clear" || cmd === "/cls") {
      process.stdout.write("\x1b[2J\x1b[H");
      return false;
    }

    if (cmd === "/live") {
      const arg = parts[1]?.toLowerCase();
      if (arg === "on") liveFeedEnabled = true;
      else if (arg === "off") liveFeedEnabled = false;
      else liveFeedEnabled = !liveFeedEnabled;
      console.log(`${c.gray}Live request feed: ${liveFeedEnabled ? `${c.green}ON` : `${c.yellow}OFF`}${c.reset}`);
      return false;
    }

    if (cmd === "/usage" || cmd === "/quota") {
      const snap = await collectLiveMonitorSnapshot({
        host,
        ports: [new URL(baseUrl).port ? Number(new URL(baseUrl).port) : 4140],
        apiKey: opts.apiKey,
        refreshQuotas: true,
        enableColor,
      });
      console.log(renderUsageReport(snap.providers, snap.telemetry, c));
      return false;
    }

    if (cmd === "/logs" || cmd === "/history") {
      const limit = Math.max(1, Math.min(100, Number.parseInt(parts[1] ?? "15", 10) || 15));
      const res = await httpGetJson(`${baseUrl}/v1/clidock/logs?limit=${limit}`, opts.apiKey);
      const list = Array.isArray(res?.data) ? (res.data as RequestLogEntry[]) : [];
      console.log(renderSectionHeader(`Recent Daemon Requests (${list.length})`, c));
      if (list.length === 0) {
        console.log(`  ${c.gray}No requests logged yet.${c.reset}`);
      } else {
        for (const e of list) {
          console.log(renderCollapsedLogLine(e, c, false, false));
        }
      }
      return false;
    }

    if (cmd === "/open" || cmd === "/inspect") {
      const seq = Number.parseInt((parts[1] ?? "").replace(/^#/, ""), 10);
      if (!Number.isFinite(seq)) {
        console.log(`${c.yellow}Usage: /open <seq-number>${c.reset}`);
        return false;
      }
      const entry = (await httpGetJson(`${baseUrl}/v1/clidock/logs?seq=${seq}`, opts.apiKey)) as RequestLogEntry | null;
      if (!entry || typeof entry.seq !== "number") {
        console.log(`${c.yellow}Log #${seq} not found on ${baseUrl}.${c.reset}`);
        return false;
      }
      console.log(renderExpandedLogDetail(entry, c));
      return false;
    }

    if (cmd === "/models" || cmd === "/model") {
      const res = await httpGetJson(`${baseUrl}/v1/models`, opts.apiKey);
      const models = Array.isArray(res?.data) ? (res.data as ModelDefinition[]) : [];
      const query = parts.slice(1).join(" ").trim() || undefined;
      console.log(renderModelsTable(models, c, undefined, query));
      return false;
    }

    if (cmd === "/status" || cmd === "/health") {
      const health = await httpGetJson(`${baseUrl}/health`, opts.apiKey);
      console.log(JSON.stringify(health ?? { error: "unreachable" }, null, 2));
      return false;
    }

    console.log(`${c.gray}Unknown command '${cmd}'. Type /help for attached commands.${c.reset}`);
    return false;
  };

  return new Promise<number>((resolve) => {
    const finish = (): void => {
      unsubSse();
      rl.close();
      console.log(`\n${c.green}Detached from ${baseUrl}.${c.reset} ${c.gray}Background daemon continues running.${c.reset}`);
      resolve(0);
    };

    rl.prompt();
    rl.on("line", (line) => {
      void handleLine(line)
        .then((shouldExit) => {
          if (shouldExit) {
            finish();
          } else {
            rl.prompt();
          }
        })
        .catch((err) => {
          console.error(err instanceof Error ? err.message : String(err));
          rl.prompt();
        });
    });
    rl.on("SIGINT", finish);
    rl.on("close", () => {
      unsubSse();
      resolve(0);
    });
  });
}
