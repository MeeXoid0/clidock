import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function isWindows(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32";
}

export function isMacOs(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin";
}

export function isLinux(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "linux";
}

export function exeName(base: string, platform: NodeJS.Platform = process.platform): string {
  if (!isWindows(platform)) return base;
  return /\.(?:exe|cmd|bat)$/i.test(base) ? base : `${base}.exe`;
}

/**
 * Resolves a default managed binary inside `<projectRoot>/bin`, preferring `.exe` / `.cmd`
 * on Windows while falling back cleanly to extensionless paths for tests or POSIX binaries.
 */
export function resolvePlatformBinaryPath(
  projectRoot: string,
  baseName: string,
  configuredPath?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (configuredPath && configuredPath.trim().length > 0) {
    const resolved = path.resolve(configuredPath.trim());
    if (isWindows(platform) && !fs.existsSync(resolved)) {
      for (const ext of [".exe", ".cmd", ".bat"]) {
        if (fs.existsSync(`${resolved}${ext}`)) {
          return `${resolved}${ext}`;
        }
      }
    }
    return resolved;
  }

  const binDir = path.join(projectRoot, "bin");
  if (isWindows(platform)) {
    for (const candidate of [`${baseName}.exe`, `${baseName}.cmd`, baseName]) {
      const full = path.join(binDir, candidate);
      if (fs.existsSync(full)) return full;
    }
    return path.join(binDir, `${baseName}.exe`);
  }
  return path.join(binDir, baseName);
}

export function defaultSystemPath(platform: NodeJS.Platform = process.platform): string {
  const nodeBinDir = path.dirname(process.execPath);
  if (isWindows(platform)) {
    return [
      nodeBinDir,
      "C:\\Windows\\System32",
      "C:\\Windows",
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0",
    ].join(";");
  }
  return [nodeBinDir, "/usr/local/bin", "/usr/bin", "/bin", "/opt/homebrew/bin"].join(":");
}

export function chmodIfPosix(targetPath: string, mode: number, platform: NodeJS.Platform = process.platform): void {
  if (isWindows(platform)) return;
  try {
    fs.chmodSync(targetPath, mode);
  } catch {
    // ignore permission errors on unsupported filesystems
  }
}

export function noopExecutableForPlatform(platform: NodeJS.Platform = process.platform): string {
  if (isWindows(platform)) {
    return "cmd.exe";
  }
  return fs.existsSync("/usr/bin/true") ? "/usr/bin/true" : "/bin/true";
}

export function childSpawnDefaults(
  detachedOnPosix: boolean = true,
  platform: NodeJS.Platform = process.platform,
): { detached: boolean; windowsHide: boolean } {
  return {
    detached: isWindows(platform) ? false : detachedOnPosix,
    windowsHide: true,
  };
}

/**
 * Resolves the safe, shell-free `(command, args)` pair for spawning a binary across POSIX and Windows.
 * - On POSIX: always returns `(binaryPath, args)` directly.
 * - On Windows: native `.exe` binaries spawn directly; Node shebang scripts (`#!/usr/bin/env node`)
 *   or `.js`/`.mjs`/`.cjs` scripts spawn via `process.execPath` with zero shell invocation.
 */
export function resolveSpawnCommand(
  binaryPath: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  if (!isWindows(platform)) {
    return { command: binaryPath, args: [...args] };
  }
  const lower = binaryPath.toLowerCase();
  if (lower.endsWith(".exe")) {
    return { command: binaryPath, args: [...args] };
  }
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
    return { command: process.execPath, args: [binaryPath, ...args] };
  }
  try {
    if (fs.existsSync(binaryPath)) {
      const fd = fs.openSync(binaryPath, "r");
      try {
        const buf = Buffer.alloc(64);
        const n = fs.readSync(fd, buf, 0, 64, 0);
        const head = buf.subarray(0, n).toString("utf8");
        if (head.startsWith("#!") && /node\b/i.test(head.split(/\r?\n/)[0] ?? "")) {
          return { command: process.execPath, args: [binaryPath, ...args] };
        }
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    // fall through to direct spawn
  }
  return { command: binaryPath, args: [...args] };
}

/**
 * Terminates a process and its entire child tree across POSIX (`-pid` process group)
 * and Windows (`taskkill /PID <pid> /T /F` with direct `process.kill` fallback).
 */
export function killProcessTree(
  pid: number | undefined,
  signal: NodeJS.Signals = "SIGTERM",
  platform: NodeJS.Platform = process.platform,
): void {
  if (!pid || pid <= 0) return;
  if (isWindows(platform)) {
    try {
      const args = signal === "SIGKILL" ? ["/PID", String(pid), "/T", "/F"] : ["/PID", String(pid), "/T"];
      const killer = execFile("taskkill", args, { windowsHide: true }, () => {
        // ignore exit code if process already exited
      });
      killer.unref?.();
    } catch {
      // fall through to process.kill
    }
    try {
      process.kill(pid, signal === "SIGKILL" ? "SIGKILL" : "SIGTERM");
    } catch {
      // already exited
    }
    return;
  }

  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already exited
    }
  }
}
