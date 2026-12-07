import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { AuthStatusResult } from "../auth_controller.ts";
import { computeLoginExpiryInfo } from "./auth_expiry.ts";
import { loadConfigFile } from "./config_file.ts";
import { isWindows } from "./platform.ts";
import { hasConfiguredProxy, mergeNoProxyValue } from "./proxy_env.ts";
import type { CliDock, ProviderId } from "./types.ts";
import { CLIDOCK_VERSION } from "./version.ts";
import { createPalette, renderFramedBox, renderSectionHeader } from "../tui/usage_renderer.ts";

export type DoctorCheckStatus = "ok" | "warn" | "fail";

export interface DoctorCheckItem {
  id: string;
  category: "runtime" | "config" | "proxy" | "isolation" | "binaries" | "ports" | "auth";
  label: string;
  status: DoctorCheckStatus;
  detail: string;
  hint?: string;
}

export interface DoctorReport {
  checkedAt: string;
  clidockVersion: string;
  platform: string;
  arch: string;
  nodeVersion: string;
  overall: DoctorCheckStatus;
  checks: DoctorCheckItem[];
}

export interface DoctorRunOptions {
  configPath: string;
  stateRoot: string;
  host?: string;
  ports?: readonly number[];
  envMap: Record<string, string | undefined>;
  providers: ReadonlyArray<{
    id: ProviderId;
    binaryPath: string;
    configDir: string;
    createDock: () => CliDock;
  }>;
  redactEmails?: boolean;
}

function parseNodeSemver(ver: string): [number, number, number] {
  const m = ver.replace(/^v/, "").match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return [0, 0, 0];
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function redactEmail(email: string | null): string {
  if (!email) return "";
  const at = email.indexOf("@");
  if (at <= 1) return "***";
  return `${email[0]}***${email.slice(at)}`;
}

function checkPortStatus(host: string, port: number): Promise<"free" | "occupied"> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", () => resolve("occupied"));
    srv.once("listening", () => {
      srv.close(() => resolve("free"));
    });
    srv.listen(port, host);
  });
}

function probeClidockHealth(host: string, port: number): Promise<{ isCliDock: boolean; status?: string; provider?: string }> {
  return new Promise((resolve) => {
    const req = http.get(`http://${host}:${port}/health`, { timeout: 1500 }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          if (typeof body.status === "string" && ("profile" in body || "provider" in body || "providers" in body)) {
            resolve({
              isCliDock: true,
              status: body.status,
              provider: typeof body.provider === "string" ? body.provider : undefined,
            });
            return;
          }
        } catch {
          // not json
        }
        resolve({ isCliDock: false });
      });
    });
    req.on("timeout", () => {
      req.destroy();
      resolve({ isCliDock: false });
    });
    req.on("error", () => resolve({ isCliDock: false }));
  });
}

export async function runDoctorDiagnostics(opts: DoctorRunOptions): Promise<DoctorReport> {
  const checks: DoctorCheckItem[] = [];
  const host = opts.host ?? "127.0.0.1";
  const ports = opts.ports ?? [4140, 4141, 4142, 4143];
  const redact = opts.redactEmails !== false;

  // 1. Node.js runtime check
  const [nMaj, nMin, nPatch] = parseNodeSemver(process.versions.node);
  const nodeOk = nMaj > 22 || (nMaj === 22 && nMin >= 18);
  checks.push({
    id: "runtime.node",
    category: "runtime",
    label: "Node.js Runtime",
    status: nodeOk ? "ok" : "fail",
    detail: `v${process.versions.node} (${process.platform}/${process.arch})`,
    ...(nodeOk ? {} : { hint: "CliDock requires Node.js >= 22.18.0 for native erasable TypeScript." }),
  });

  // 2. Config file check
  const loadedCfg = loadConfigFile(opts.configPath);
  if (!loadedCfg.exists) {
    checks.push({
      id: "config.file",
      category: "config",
      label: "Config File",
      status: "ok",
      detail: `Not configured (${loadedCfg.path}) — using defaults / env vars`,
      hint: "Run `clidock config init` to create a starter ~/.clidock/config.json.",
    });
  } else if (loadedCfg.error) {
    checks.push({
      id: "config.file",
      category: "config",
      label: "Config File",
      status: "fail",
      detail: loadedCfg.error,
      hint: `Fix JSON syntax in ${loadedCfg.path}.`,
    });
  } else {
    const keys = Object.keys(loadedCfg.config);
    checks.push({
      id: "config.file",
      category: "config",
      label: "Config File",
      status: "ok",
      detail: `Loaded ${loadedCfg.path} (${keys.length} key${keys.length === 1 ? "" : "s"})`,
    });
  }

  // 3. Proxy & loopback bypass sanity
  const proxyActive = hasConfiguredProxy(opts.envMap);
  const effectiveNoProxy = mergeNoProxyValue(opts.envMap.NO_PROXY, opts.envMap.no_proxy);
  const nodeEnvProxy = opts.envMap.NODE_USE_ENV_PROXY === "1";
  checks.push({
    id: "proxy.env",
    category: "proxy",
    label: "HTTP Proxy & Loopback Bypass",
    status: proxyActive && !nodeEnvProxy ? "warn" : "ok",
    detail: proxyActive
      ? `Proxy detected · NODE_USE_ENV_PROXY=${nodeEnvProxy ? "1" : "unset"} · child NO_PROXY includes 127.0.0.1,localhost,::1`
      : `Direct connection (no proxy env set) · child NO_PROXY=${effectiveNoProxy}`,
    ...(proxyActive && !nodeEnvProxy
      ? { hint: "Export NODE_USE_ENV_PROXY=1 (handled automatically by the `clidock` wrapper) so `clidock update` / `self-update` honor your proxy." }
      : {}),
  });

  // 4. State isolation & permissions
  const hostHome = path.resolve(os.homedir());
  const stateResolved = path.resolve(opts.stateRoot);
  const stateExists = fs.existsSync(stateResolved);
  let permNote = "not yet created";
  let stateStatus: DoctorCheckStatus = "ok";
  if (stateResolved === hostHome) {
    stateStatus = "fail";
    permNote = "ERROR: state root matches host home directory";
  } else if (stateExists && !isWindows()) {
    try {
      const mode = fs.statSync(stateResolved).mode & 0o777;
      permNote = `mode 0${mode.toString(8)}`;
      if ((mode & 0o077) !== 0) {
        stateStatus = "warn";
      }
    } catch {
      permNote = "stat unavailable";
    }
  } else if (stateExists) {
    permNote = "present (Windows ACL)";
  }
  checks.push({
    id: "isolation.state",
    category: "isolation",
    label: "Isolated State Root",
    status: stateStatus,
    detail: `${stateResolved} (${permNote})`,
    ...(stateStatus === "warn" ? { hint: `Run: chmod 700 "${stateResolved}"` } : {}),
  });

  // 5. Provider binaries, capability probes & auth/expiry
  for (const prov of opts.providers) {
    const binExists = fs.existsSync(prov.binaryPath);
    if (!binExists) {
      checks.push({
        id: `binary.${prov.id}`,
        category: "binaries",
        label: `Binary (${prov.id})`,
        status: "warn",
        detail: `Not installed at ${prov.binaryPath}`,
        hint: `Run \`clidock update --provider ${prov.id}\` to download the verified upstream CLI.`,
      });
      continue;
    }

    const dock = prov.createDock();
    try {
      const snap = await dock.init();
      const healthy = dock.engine.isHealthy();
      checks.push({
        id: `binary.${prov.id}`,
        category: "binaries",
        label: `Binary (${prov.id})`,
        status: healthy ? (snap.status === "degraded" ? "warn" : "ok") : "fail",
        detail: `v${snap.binaryVersion ?? "unknown"} · ${snap.versionState} · mode=${snap.mode} (${snap.probeDurationMs}ms)`,
        ...(snap.warnings.length > 0 ? { hint: snap.warnings[0] } : {}),
      });

      const auth: AuthStatusResult = await dock.auth.status();
      if (!auth.loggedIn) {
        checks.push({
          id: `auth.${prov.id}`,
          category: "auth",
          label: `Auth (${prov.id})`,
          status: "warn",
          detail: "Not signed in (isolated state)",
          hint: `Run \`clidock login ${prov.id}\` to authenticate.`,
        });
      } else {
        const exp = computeLoginExpiryInfo(auth.loginExpiresAt);
        const emailDisplay = auth.email ? (redact ? redactEmail(auth.email) : auth.email) : null;
        const authStatus: DoctorCheckStatus = exp?.expired ? "fail" : exp?.expiringSoon ? "warn" : "ok";
        checks.push({
          id: `auth.${prov.id}`,
          category: "auth",
          label: `Auth (${prov.id})`,
          status: authStatus,
          detail: [
            `Signed in (${auth.authMethod})`,
            auth.subscriptionType ? `plan=${auth.subscriptionType}` : null,
            emailDisplay ? `email=${emailDisplay}` : null,
            exp?.warningText ? `⚠ ${exp.warningText}` : exp ? `expires ${exp.expiresAt.slice(0, 10)}` : null,
          ]
            .filter(Boolean)
            .join(" · "),
          ...(exp?.expired || exp?.expiringSoon ? { hint: `Re-authenticate with \`clidock login ${prov.id}\`.` } : {}),
        });
      }
    } catch (err) {
      checks.push({
        id: `binary.${prov.id}`,
        category: "binaries",
        label: `Binary (${prov.id})`,
        status: "fail",
        detail: `Probe failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      await dock.close().catch(() => {});
    }
  }

  // 6. Loopback ports check
  for (const port of ports) {
    const portState = await checkPortStatus(host, port);
    if (portState === "free") {
      checks.push({
        id: `port.${port}`,
        category: "ports",
        label: `Loopback ${host}:${port}`,
        status: "ok",
        detail: "Available",
      });
    } else {
      const probe = await probeClidockHealth(host, port);
      checks.push({
        id: `port.${port}`,
        category: "ports",
        label: `Loopback ${host}:${port}`,
        status: probe.isCliDock ? "ok" : "warn",
        detail: probe.isCliDock
          ? `Active CliDock server running (${probe.provider ?? "dock"}, status=${probe.status ?? "ok"})`
          : "Occupied by another process",
        ...(probe.isCliDock
          ? { hint: `Use \`clidock attach --port ${port}\` or \`clidock usage\` to inspect the running server.` }
          : { hint: `Override port via \`--port\` or ~/.clidock/config.json if needed.` }),
      });
    }
  }

  const overall: DoctorCheckStatus = checks.some((c) => c.status === "fail")
    ? "fail"
    : checks.some((c) => c.status === "warn")
      ? "warn"
      : "ok";

  return {
    checkedAt: new Date().toISOString(),
    clidockVersion: CLIDOCK_VERSION,
    platform: process.platform,
    arch: process.arch,
    nodeVersion: `v${process.versions.node}`,
    overall,
    checks,
  };
}

export function renderDoctorReport(report: DoctorReport, enableColor: boolean = true): string {
  const c = createPalette(enableColor);
  const badge =
    report.overall === "ok"
      ? `${c.green}● ALL CHECKS HEALTHY${c.reset}`
      : report.overall === "warn"
        ? `${c.yellow}▲ READY WITH WARNINGS${c.reset}`
        : `${c.red}✖ ISSUES DETECTED${c.reset}`;

  const lines: string[] = [];
  lines.push(
    renderFramedBox({
      title: `CliDock Doctor v${report.clidockVersion}`,
      sections: [
        [`${badge}   ${c.gray}${report.platform}/${report.arch} · Node ${report.nodeVersion}${c.reset}`],
      ],
      palette: c,
    }),
  );

  const grouped = new Map<string, DoctorCheckItem[]>();
  for (const item of report.checks) {
    const list = grouped.get(item.category) ?? [];
    list.push(item);
    grouped.set(item.category, list);
  }

  const labels: Record<string, string> = {
    runtime: "Runtime",
    config: "Configuration",
    proxy: "Network & Proxy",
    isolation: "Isolation",
    binaries: "Managed CLI Binaries",
    auth: "Isolated Subscriptions & Expiry",
    ports: "Localhost Loopback Ports",
  };

  for (const [cat, items] of grouped.entries()) {
    lines.push("");
    lines.push(renderSectionHeader(labels[cat] ?? cat, c));
    for (const item of items) {
      const icon =
        item.status === "ok"
          ? `${c.green}✓${c.reset}`
          : item.status === "warn"
            ? `${c.yellow}⚠${c.reset}`
            : `${c.red}✖${c.reset}`;
      lines.push(`  ${icon} ${c.bold}${item.label}${c.reset}  ${item.detail}`);
      if (item.hint) {
        lines.push(`      ${c.gray}↳ ${item.hint}${c.reset}`);
      }
    }
  }

  return lines.join("\n");
}
