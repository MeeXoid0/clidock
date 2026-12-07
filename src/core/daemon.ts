import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { chmodIfPosix } from "./platform.ts";

export interface DaemonConfigInput {
  nodePath: string;
  mainScriptPath: string;
  clidockHome: string;
  host?: string;
  gatewayPort?: number;
  providers?: string;
  configPath?: string;
  extraEnv?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  homeDir?: string;
}

export interface DaemonActionResult {
  ok: boolean;
  action: string;
  platform: NodeJS.Platform;
  servicePath: string;
  serviceName: string;
  installed: boolean;
  running: boolean;
  gatewayReachable?: boolean;
  gatewayUrl: string;
  logOutPath: string;
  logErrPath: string;
  message: string;
  detail?: string;
}

const MACOS_LABEL = "dev.clidock.gateway";
const LINUX_UNIT_NAME = "clidock.service";
const WINDOWS_TASK_NAME = "CliDockGateway";

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function escapeSystemdArg(text: string): string {
  if (/^[a-zA-Z0-9._/:=-]+$/.test(text)) return text;
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function buildServerArgs(opts: DaemonConfigInput): string[] {
  const args = ["all", "--headless"];
  if (opts.providers && opts.providers !== "all") {
    args.push("--providers", opts.providers);
  }
  if (opts.gatewayPort) {
    args.push("--gateway-port", String(opts.gatewayPort));
  }
  if (opts.configPath) {
    args.push("--config", opts.configPath);
  }
  return args;
}

function collectSafeEnv(opts: DaemonConfigInput): Record<string, string> {
  const env: Record<string, string> = {
    CLIDOCK_HOME: path.resolve(opts.clidockHome),
    CLIDOCK_HEADLESS: "1",
  };
  const passKeys = [
    "PATH",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "NODE_USE_ENV_PROXY",
    "CLIDOCK_PROFILE",
    "CLIDOCK_API_KEY",
    "CLIDOCK_FALLBACK",
    "CLIDOCK_CLAUDE_WARM_POOL",
  ];
  if (opts.extraEnv) {
    for (const key of passKeys) {
      const v = opts.extraEnv[key];
      if (typeof v === "string" && v.trim().length > 0) {
        env[key] = v;
      }
    }
    if (
      opts.extraEnv.HTTP_PROXY ||
      opts.extraEnv.HTTPS_PROXY ||
      opts.extraEnv.ALL_PROXY ||
      opts.extraEnv.http_proxy ||
      opts.extraEnv.https_proxy ||
      opts.extraEnv.all_proxy
    ) {
      env.NODE_USE_ENV_PROXY = "1";
    }
  }
  return env;
}

export function getDaemonPaths(opts: DaemonConfigInput): {
  platform: NodeJS.Platform;
  serviceName: string;
  servicePath: string;
  logDir: string;
  logOutPath: string;
  logErrPath: string;
  gatewayUrl: string;
} {
  const platform = opts.platform ?? process.platform;
  const homeDir = opts.homeDir ?? os.homedir();
  const clidockHome = path.resolve(opts.clidockHome);
  const logDir = path.join(clidockHome, "logs");
  const logOutPath = path.join(logDir, "daemon.out.log");
  const logErrPath = path.join(logDir, "daemon.err.log");
  const host = opts.host ?? "127.0.0.1";
  const gatewayPort = opts.gatewayPort ?? 4140;
  const gatewayUrl = `http://${host}:${gatewayPort}`;

  if (platform === "darwin") {
    return {
      platform,
      serviceName: MACOS_LABEL,
      servicePath: path.join(homeDir, "Library", "LaunchAgents", `${MACOS_LABEL}.plist`),
      logDir,
      logOutPath,
      logErrPath,
      gatewayUrl,
    };
  }
  if (platform === "win32") {
    return {
      platform,
      serviceName: WINDOWS_TASK_NAME,
      servicePath: path.join(clidockHome, "daemon-run.cmd"),
      logDir,
      logOutPath,
      logErrPath,
      gatewayUrl,
    };
  }
  return {
    platform,
    serviceName: LINUX_UNIT_NAME,
    servicePath: path.join(homeDir, ".config", "systemd", "user", LINUX_UNIT_NAME),
    logDir,
    logOutPath,
    logErrPath,
    gatewayUrl,
  };
}

export function buildLaunchdPlist(opts: DaemonConfigInput): string {
  const paths = getDaemonPaths({ ...opts, platform: "darwin" });
  const programArgs = [opts.nodePath, opts.mainScriptPath, ...buildServerArgs(opts)];
  const env = collectSafeEnv(opts);

  const argLines = programArgs.map((a) => `    <string>${escapeXml(a)}</string>`).join("\n");
  const envLines = Object.entries(env)
    .map(([k, v]) => `    <key>${escapeXml(k)}</key>\n    <string>${escapeXml(v)}</string>`)
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(MACOS_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
${argLines}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envLines}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${escapeXml(paths.logOutPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(paths.logErrPath)}</string>
</dict>
</plist>
`;
}

export function buildSystemdServiceUnit(opts: DaemonConfigInput): string {
  const paths = getDaemonPaths({ ...opts, platform: "linux" });
  const programArgs = [opts.nodePath, opts.mainScriptPath, ...buildServerArgs(opts)];
  const execStart = programArgs.map(escapeSystemdArg).join(" ");
  const env = collectSafeEnv(opts);
  const envLines = Object.entries(env)
    .map(([k, v]) => `Environment="${k}=${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`)
    .join("\n");

  return `[Unit]
Description=CliDock Isolated Local Subscription CLI Gateway
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${execStart}
Restart=on-failure
RestartSec=5
${envLines}
StandardOutput=append:${paths.logOutPath}
StandardError=append:${paths.logErrPath}

[Install]
WantedBy=default.target
`;
}

export function buildWindowsDaemonLauncherCmd(opts: DaemonConfigInput): string {
  const paths = getDaemonPaths({ ...opts, platform: "win32" });
  const args = buildServerArgs(opts)
    .map((a) => (/\s/.test(a) ? `"${a}"` : a))
    .join(" ");
  const env = collectSafeEnv(opts);
  const envLines = Object.entries(env)
    .map(([k, v]) => `set "${k}=${v.replace(/"/g, "")}"`)
    .join("\r\n");

  return [
    "@echo off",
    "setlocal",
    envLines,
    `if not exist "${paths.logDir}" mkdir "${paths.logDir}"`,
    `"${opts.nodePath}" "${opts.mainScriptPath}" ${args} >> "${paths.logOutPath}" 2>> "${paths.logErrPath}"`,
    "",
  ].join("\r\n");
}

function runCmdQuiet(cmd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  try {
    const out = execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    return { ok: true, stdout: out.trim(), stderr: "" };
  } catch (err) {
    const e = err as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    return {
      ok: false,
      stdout: typeof e.stdout === "string" ? e.stdout.trim() : Buffer.isBuffer(e.stdout) ? e.stdout.toString("utf8").trim() : "",
      stderr:
        typeof e.stderr === "string"
          ? e.stderr.trim()
          : Buffer.isBuffer(e.stderr)
            ? e.stderr.toString("utf8").trim()
            : e.message ?? String(err),
    };
  }
}

function probeGatewayHealth(gatewayUrl: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(`${gatewayUrl}/health`, { timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200 || res.statusCode === 503);
    });
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
  });
}

function macUidDomain(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 501;
  return `gui/${uid}`;
}

export async function installDaemon(opts: DaemonConfigInput): Promise<DaemonActionResult> {
  const paths = getDaemonPaths(opts);
  fs.mkdirSync(paths.logDir, { recursive: true, mode: 0o700 });
  chmodIfPosix(paths.logDir, 0o700);
  fs.mkdirSync(path.dirname(paths.servicePath), { recursive: true });

  if (paths.platform === "darwin") {
    fs.writeFileSync(paths.servicePath, buildLaunchdPlist(opts), { mode: 0o644 });
    const domain = macUidDomain();
    runCmdQuiet("launchctl", ["bootout", domain, paths.servicePath]);
    const boot = runCmdQuiet("launchctl", ["bootstrap", domain, paths.servicePath]);
    const loaded = boot.ok || runCmdQuiet("launchctl", ["load", "-w", paths.servicePath]).ok;
    runCmdQuiet("launchctl", ["kickstart", "-k", `${domain}/${MACOS_LABEL}`]);
    return {
      ok: loaded,
      action: "install",
      ...paths,
      installed: true,
      running: loaded,
      message: loaded
        ? `Installed and started macOS LaunchAgent (${paths.servicePath}).`
        : `Wrote LaunchAgent plist at ${paths.servicePath}, but launchctl bootstrap reported: ${boot.stderr}`,
      detail: boot.stderr || boot.stdout || undefined,
    };
  }

  if (paths.platform === "win32") {
    fs.writeFileSync(paths.servicePath, buildWindowsDaemonLauncherCmd(opts), "utf8");
    const create = runCmdQuiet("schtasks", [
      "/Create",
      "/F",
      "/SC",
      "ONLOGON",
      "/RL",
      "LIMITED",
      "/TN",
      WINDOWS_TASK_NAME,
      "/TR",
      `"${paths.servicePath}"`,
    ]);
    const run = create.ok ? runCmdQuiet("schtasks", ["/Run", "/TN", WINDOWS_TASK_NAME]) : create;
    return {
      ok: create.ok,
      action: "install",
      ...paths,
      installed: create.ok,
      running: run.ok,
      message: create.ok
        ? `Installed and started Windows user Scheduled Task '${WINDOWS_TASK_NAME}' (no admin required).`
        : `Failed to register Scheduled Task '${WINDOWS_TASK_NAME}': ${create.stderr}`,
      detail: create.stderr || create.stdout || undefined,
    };
  }

  // Linux systemd --user
  fs.writeFileSync(paths.servicePath, buildSystemdServiceUnit(opts), { mode: 0o644 });
  runCmdQuiet("systemctl", ["--user", "daemon-reload"]);
  const enable = runCmdQuiet("systemctl", ["--user", "enable", "--now", LINUX_UNIT_NAME]);
  return {
    ok: enable.ok,
    action: "install",
    ...paths,
    installed: true,
    running: enable.ok,
    message: enable.ok
      ? `Installed and started systemd user service (${paths.servicePath}).`
      : `Wrote unit file ${paths.servicePath}, but systemctl --user enable failed: ${enable.stderr}`,
    detail: enable.stderr || enable.stdout || undefined,
  };
}

export async function startDaemon(opts: DaemonConfigInput): Promise<DaemonActionResult> {
  const paths = getDaemonPaths(opts);
  const installed = fs.existsSync(paths.servicePath);
  if (!installed) {
    return installDaemon(opts);
  }
  if (paths.platform === "darwin") {
    const domain = macUidDomain();
    const res = runCmdQuiet("launchctl", ["kickstart", "-k", `${domain}/${MACOS_LABEL}`]);
    if (!res.ok) {
      runCmdQuiet("launchctl", ["bootstrap", domain, paths.servicePath]);
    }
    const reachable = await probeGatewayHealth(paths.gatewayUrl);
    return {
      ok: res.ok || reachable,
      action: "start",
      ...paths,
      installed: true,
      running: res.ok || reachable,
      gatewayReachable: reachable,
      message: `Started ${MACOS_LABEL}.`,
      detail: res.stderr || undefined,
    };
  }
  if (paths.platform === "win32") {
    const res = runCmdQuiet("schtasks", ["/Run", "/TN", WINDOWS_TASK_NAME]);
    return {
      ok: res.ok,
      action: "start",
      ...paths,
      installed: true,
      running: res.ok,
      message: res.ok ? `Started Scheduled Task '${WINDOWS_TASK_NAME}'.` : `Start failed: ${res.stderr}`,
      detail: res.stderr || undefined,
    };
  }
  const res = runCmdQuiet("systemctl", ["--user", "start", LINUX_UNIT_NAME]);
  return {
    ok: res.ok,
    action: "start",
    ...paths,
    installed: true,
    running: res.ok,
    message: res.ok ? `Started ${LINUX_UNIT_NAME}.` : `Start failed: ${res.stderr}`,
    detail: res.stderr || undefined,
  };
}

export async function stopDaemon(opts: DaemonConfigInput): Promise<DaemonActionResult> {
  const paths = getDaemonPaths(opts);
  const installed = fs.existsSync(paths.servicePath);
  if (paths.platform === "darwin") {
    const domain = macUidDomain();
    const res = runCmdQuiet("launchctl", ["bootout", domain, paths.servicePath]);
    if (!res.ok) runCmdQuiet("launchctl", ["unload", paths.servicePath]);
    return {
      ok: true,
      action: "stop",
      ...paths,
      installed,
      running: false,
      message: `Stopped ${MACOS_LABEL}.`,
    };
  }
  if (paths.platform === "win32") {
    runCmdQuiet("schtasks", ["/End", "/TN", WINDOWS_TASK_NAME]);
    return {
      ok: true,
      action: "stop",
      ...paths,
      installed,
      running: false,
      message: `Stopped Scheduled Task '${WINDOWS_TASK_NAME}'.`,
    };
  }
  runCmdQuiet("systemctl", ["--user", "stop", LINUX_UNIT_NAME]);
  return {
    ok: true,
    action: "stop",
    ...paths,
    installed,
    running: false,
    message: `Stopped ${LINUX_UNIT_NAME}.`,
  };
}

export async function restartDaemon(opts: DaemonConfigInput): Promise<DaemonActionResult> {
  await stopDaemon(opts);
  return startDaemon(opts);
}

export async function uninstallDaemon(opts: DaemonConfigInput): Promise<DaemonActionResult> {
  const paths = getDaemonPaths(opts);
  await stopDaemon(opts);
  if (paths.platform === "win32") {
    runCmdQuiet("schtasks", ["/Delete", "/F", "/TN", WINDOWS_TASK_NAME]);
  } else if (paths.platform === "linux") {
    runCmdQuiet("systemctl", ["--user", "disable", LINUX_UNIT_NAME]);
  }
  if (fs.existsSync(paths.servicePath)) {
    fs.rmSync(paths.servicePath, { force: true });
  }
  if (paths.platform === "linux") {
    runCmdQuiet("systemctl", ["--user", "daemon-reload"]);
  }
  return {
    ok: true,
    action: "uninstall",
    ...paths,
    installed: false,
    running: false,
    message: `Removed CliDock background service (${paths.serviceName}).`,
  };
}

export async function daemonStatus(opts: DaemonConfigInput): Promise<DaemonActionResult> {
  const paths = getDaemonPaths(opts);
  const installed = fs.existsSync(paths.servicePath);
  const gatewayReachable = await probeGatewayHealth(paths.gatewayUrl);
  let osRunning = false;
  let detail = "";

  if (paths.platform === "darwin") {
    const res = runCmdQuiet("launchctl", ["print", `${macUidDomain()}/${MACOS_LABEL}`]);
    osRunning = res.ok && /state\s*=\s*running/i.test(res.stdout);
    detail = res.ok ? res.stdout.split(/\r?\n/).slice(0, 6).join(" | ") : res.stderr;
  } else if (paths.platform === "win32") {
    const res = runCmdQuiet("schtasks", ["/Query", "/TN", WINDOWS_TASK_NAME, "/FO", "LIST"]);
    osRunning = res.ok && /Running/i.test(res.stdout);
    detail = res.ok ? res.stdout.split(/\r?\n/).slice(0, 6).join(" | ") : res.stderr;
  } else {
    const res = runCmdQuiet("systemctl", ["--user", "is-active", LINUX_UNIT_NAME]);
    osRunning = res.ok && res.stdout.trim() === "active";
    detail = res.stdout || res.stderr;
  }

  const running = osRunning || gatewayReachable;
  return {
    ok: true,
    action: "status",
    ...paths,
    installed,
    running,
    gatewayReachable,
    message: running
      ? `CliDock daemon is running (gateway ${gatewayReachable ? "reachable" : "starting"} at ${paths.gatewayUrl}).`
      : installed
        ? `CliDock daemon is installed (${paths.servicePath}) but currently stopped.`
        : "CliDock daemon is not installed. Run `clidock daemon install` to enable background hosting.",
    detail: detail || undefined,
  };
}

export function readDaemonLogTail(opts: DaemonConfigInput, lines: number = 40): { outTail: string; errTail: string; paths: { out: string; err: string } } {
  const p = getDaemonPaths(opts);
  const tail = (file: string): string => {
    if (!fs.existsSync(file)) return "";
    const all = fs.readFileSync(file, "utf8").split(/\r?\n/);
    return all.slice(-Math.max(1, lines)).join("\n").trim();
  };
  return {
    outTail: tail(p.logOutPath),
    errTail: tail(p.logErrPath),
    paths: { out: p.logOutPath, err: p.logErrPath },
  };
}
