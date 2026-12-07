import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CLIDOCK_VERSION } from "../src/core/version.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(THIS_DIR, "..");
const CLIDOCK_HOME = process.env.CLIDOCK_HOME ? path.resolve(process.env.CLIDOCK_HOME) : undefined;
const BIN_DIR = path.resolve(
  process.env.CLIDOCK_BIN_DIR ?? (CLIDOCK_HOME ? path.join(CLIDOCK_HOME, "bin") : path.join(PROJECT_ROOT, "bin")),
);
const STATE_ROOT = path.resolve(
  process.env.CLIDOCK_STATE_DIR ??
    (CLIDOCK_HOME ? path.join(CLIDOCK_HOME, "state") : path.join(PROJECT_ROOT, ".state")),
);
const TMP_DL_ROOT = path.join(STATE_ROOT, "tmp", "downloads");

export type ManagedBinaryName = "claude" | "codex" | "agy";

export interface UpstreamBinaryInfo {
  provider: ManagedBinaryName;
  latestVersion: string;
  downloadUrl: string;
  archiveFormat?: "tar.gz" | "zip" | "raw";
  expectedSha512Hex?: string;
  expectedSha512Base64?: string;
  expectedSha256Hex?: string;
  expectedSha1Hex?: string;
  archiveMemberFilter?: (entries: string[]) => string | undefined;
}

export interface BinaryStatusReport {
  provider: ManagedBinaryName;
  binaryPath: string;
  installed: boolean;
  installedVersion: string | null;
  latestVersion: string | null;
  upToDate: boolean;
  error?: string;
}

function getPlatformArch(): { os: "darwin" | "linux" | "win32"; arch: "arm64" | "x64" } {
  const p = process.platform;
  const a = process.arch;
  const osName = p === "darwin" ? "darwin" : p === "linux" ? "linux" : p === "win32" ? "win32" : null;
  const archName = a === "arm64" ? "arm64" : a === "x64" ? "x64" : null;
  if (!osName || !archName) {
    throw new Error(`Unsupported platform/arch for automated binary download: ${p}/${a}`);
  }
  return { os: osName, arch: archName };
}

function binaryFileName(provider: ManagedBinaryName): string {
  return process.platform === "win32" ? `${provider}.exe` : provider;
}

function parseSemverString(raw: string): string | null {
  const m = raw.trim().match(/(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)/);
  return m ? m[1] : null;
}

export function getInstalledBinaryVersion(provider: ManagedBinaryName, binDir: string = BIN_DIR): string | null {
  const binPath = path.join(binDir, binaryFileName(provider));
  if (!fs.existsSync(binPath)) return null;
  try {
    const isolatedHome = path.join(STATE_ROOT, "tmp", `ver-probe-home-${provider}`);
    const isolatedTmp = path.join(STATE_ROOT, "tmp", `ver-probe-tmp-${provider}`);
    fs.mkdirSync(isolatedHome, { recursive: true, mode: 0o700 });
    fs.mkdirSync(isolatedTmp, { recursive: true, mode: 0o700 });
    try {
      const out = execFileSync(binPath, ["--version"], {
        encoding: "utf8",
        timeout: 8000,
        windowsHide: true,
        env: {
          PATH: process.env.PATH ?? (process.platform === "win32" ? "C:\\Windows\\System32;C:\\Windows" : "/usr/bin:/bin"),
          HOME: isolatedHome,
          USERPROFILE: isolatedHome,
          TMPDIR: isolatedTmp,
          TMP: isolatedTmp,
          TEMP: isolatedTmp,
          CLAUDE_CONFIG_DIR: isolatedHome,
          CODEX_HOME: isolatedHome,
          AGY_CLI_DISABLE_AUTO_UPDATE: "1",
          DISABLE_AUTOUPDATER: "1",
        },
      });
      return parseSemverString(out);
    } finally {
      fs.rmSync(isolatedHome, { recursive: true, force: true });
      fs.rmSync(isolatedTmp, { recursive: true, force: true });
    }
  } catch {
    return null;
  }
}

function isMuslLinux(): boolean {
  if (process.platform !== "linux") return false;
  try {
    const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
    return !report?.header?.glibcVersionRuntime;
  } catch {
    return false;
  }
}

async function fetchJson(url: string, headers?: Record<string, string>): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  timer.unref();
  try {
    const extraAuth =
      url.startsWith("https://api.github.com/") && process.env.GITHUB_TOKEN
        ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` }
        : {};
    const res = await fetch(url, {
      headers: {
        "User-Agent": `clidock-binary-fetcher/${CLIDOCK_VERSION}`,
        Accept: "application/json",
        ...extraAuth,
        ...(headers ?? {}),
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching ${url}`);
    }
    return (await res.json()) as Record<string, unknown>;
  } finally {
    clearTimeout(timer);
  }
}

export async function resolveLatestUpstreamInfo(provider: ManagedBinaryName): Promise<UpstreamBinaryInfo> {
  const { os: osName, arch } = getPlatformArch();

  if (provider === "claude") {
    const muslSuffix = osName === "linux" && isMuslLinux() ? "-musl" : "";
    let pkgName = `@anthropic-ai/claude-code-${osName}-${arch}${muslSuffix}`;
    let meta: Record<string, unknown>;
    try {
      meta = await fetchJson(`https://registry.npmjs.org/${pkgName}/latest`);
    } catch (err) {
      if (!muslSuffix) throw err;
      pkgName = `@anthropic-ai/claude-code-${osName}-${arch}`;
      meta = await fetchJson(`https://registry.npmjs.org/${pkgName}/latest`);
    }
    const version = String(meta.version ?? "");
    const dist = (meta.dist ?? {}) as Record<string, unknown>;
    const tarball = String(dist.tarball ?? "");
    const shasum = typeof dist.shasum === "string" ? dist.shasum : undefined;
    const integrity = typeof dist.integrity === "string" ? dist.integrity : "";
    const sha512Base64 = integrity.startsWith("sha512-") ? integrity.slice("sha512-".length) : undefined;
    if (!version || !tarball) {
      throw new Error(`Incomplete npm metadata for ${pkgName}`);
    }
    const targetSuffix = osName === "win32" ? "claude.exe" : "claude";
    return {
      provider: "claude",
      latestVersion: version,
      downloadUrl: tarball,
      archiveFormat: "tar.gz",
      expectedSha512Base64: sha512Base64,
      expectedSha1Hex: shasum,
      archiveMemberFilter: (entries) =>
        entries.find((e) => e === `package/${targetSuffix}` || e.endsWith(`/${targetSuffix}`)),
    };
  }

  if (provider === "codex") {
    const targetTriple =
      osName === "darwin"
        ? arch === "arm64"
          ? "aarch64-apple-darwin"
          : "x86_64-apple-darwin"
        : osName === "win32"
          ? arch === "arm64"
            ? "aarch64-pc-windows-msvc"
            : "x86_64-pc-windows-msvc"
          : arch === "arm64"
            ? "aarch64-unknown-linux-musl"
            : "x86_64-unknown-linux-musl";
    const release = await fetchJson("https://api.github.com/repos/openai/codex/releases/latest");
    const tagName = String(release.tag_name ?? "");
    const version = parseSemverString(tagName) ?? tagName.replace(/^rust-v/, "");
    const assets = Array.isArray(release.assets) ? (release.assets as Array<Record<string, unknown>>) : [];
    const candidateNames =
      osName === "win32"
        ? [
            `codex-${targetTriple}.exe.zip`,
            `codex-${targetTriple}.zip`,
            `codex-${targetTriple}.exe.tar.gz`,
            `codex-${targetTriple}.tar.gz`,
            `codex-${targetTriple}.exe`,
          ]
        : [`codex-${targetTriple}.tar.gz`];
    const asset = candidateNames
      .map((name) => assets.find((a) => a.name === name))
      .find((a): a is Record<string, unknown> => Boolean(a && typeof a.browser_download_url === "string"));
    if (!asset || typeof asset.browser_download_url !== "string") {
      throw new Error(`Asset for ${targetTriple} not found in openai/codex latest release (${tagName})`);
    }
    const assetName = String(asset.name ?? "");
    const archiveFormat: "tar.gz" | "zip" | "raw" = assetName.endsWith(".zip")
      ? "zip"
      : assetName.endsWith(".tar.gz") || assetName.endsWith(".tgz")
        ? "tar.gz"
        : "raw";
    const digest = typeof asset.digest === "string" ? asset.digest : "";
    const sha256Hex = digest.startsWith("sha256:") ? digest.slice("sha256:".length) : undefined;
    return {
      provider: "codex",
      latestVersion: version,
      downloadUrl: asset.browser_download_url,
      archiveFormat,
      expectedSha256Hex: sha256Hex,
      archiveMemberFilter: (entries) =>
        osName === "win32"
          ? entries.find((e) => e.toLowerCase().endsWith(".exe"))
          : entries.find((e) => e.startsWith("codex") && !e.endsWith(".tar.gz")),
    };
  }

  // provider === "agy"
  const agyOs = osName === "win32" ? "windows" : osName;
  const agyArch = arch === "arm64" ? "arm64" : "amd64";
  const manifestUrl = `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${agyOs}_${agyArch}.json`;
  const manifest = await fetchJson(manifestUrl);
  const version = String(manifest.version ?? "");
  const downloadUrl = String(manifest.url ?? "");
  const sha512Hex = typeof manifest.sha512 === "string" ? manifest.sha512.toLowerCase() : undefined;
  if (!version || !downloadUrl) {
    throw new Error(`Incomplete Antigravity manifest from ${manifestUrl}`);
  }
  const archiveFormat: "tar.gz" | "zip" | "raw" = downloadUrl.toLowerCase().endsWith(".zip")
    ? "zip"
    : downloadUrl.toLowerCase().endsWith(".exe")
      ? "raw"
      : "tar.gz";
  return {
    provider: "agy",
    latestVersion: version,
    downloadUrl,
    archiveFormat,
    expectedSha512Hex: sha512Hex,
    archiveMemberFilter: (entries) =>
      osName === "win32"
        ? entries.find((e) => /(?:antigravity|agy)\.exe$/i.test(e))
        : entries.find((e) => e === "antigravity" || e.endsWith("/antigravity") || e === "agy" || e.endsWith("/agy")),
  };
}

async function downloadWithResume(url: string, destFile: string, maxAttempts: number = 4): Promise<void> {
  fs.mkdirSync(path.dirname(destFile), { recursive: true, mode: 0o700 });
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      if (process.platform !== "win32") {
        try {
          execFileSync(
            "curl",
            ["-fsSL", "-C", "-", "--connect-timeout", "10", "--max-time", "180", url, "-o", destFile],
            { stdio: "inherit" },
          );
          return;
        } catch (curlErr) {
          // Fall through to native Node fetch if curl is unavailable
          if ((curlErr as NodeJS.ErrnoException)?.code !== "ENOENT") {
            throw curlErr;
          }
        }
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 180_000);
      timer.unref();
      try {
        const res = await fetch(url, {
          headers: { "User-Agent": `clidock-binary-fetcher/${CLIDOCK_VERSION}` },
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${url}`);
        const buf = Buffer.from(await res.arrayBuffer());
        fs.writeFileSync(destFile, buf);
        return;
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`Failed downloading ${url} after ${maxAttempts} attempts: ${String(lastErr)}`);
}

function listFilesRecursiveRel(rootDir: string, prefix: string = ""): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursiveRel(full, rel));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

function verifyArchiveChecksums(filePath: string, info: UpstreamBinaryInfo): void {
  const buf = fs.readFileSync(filePath);
  if (info.expectedSha512Hex) {
    const actual = crypto.createHash("sha512").update(buf).digest("hex").toLowerCase();
    if (actual !== info.expectedSha512Hex.toLowerCase()) {
      throw new Error(`SHA-512 mismatch for ${info.provider}: expected ${info.expectedSha512Hex}, got ${actual}`);
    }
  }
  if (info.expectedSha512Base64) {
    const actual = crypto.createHash("sha512").update(buf).digest("base64");
    if (actual !== info.expectedSha512Base64) {
      throw new Error(`SHA-512 SRI mismatch for ${info.provider}: expected ${info.expectedSha512Base64}, got ${actual}`);
    }
  }
  if (info.expectedSha256Hex) {
    const actual = crypto.createHash("sha256").update(buf).digest("hex").toLowerCase();
    if (actual !== info.expectedSha256Hex.toLowerCase()) {
      throw new Error(`SHA-256 mismatch for ${info.provider}: expected ${info.expectedSha256Hex}, got ${actual}`);
    }
  }
  if (info.expectedSha1Hex) {
    const actual = crypto.createHash("sha1").update(buf).digest("hex").toLowerCase();
    if (actual !== info.expectedSha1Hex.toLowerCase()) {
      throw new Error(`SHA-1 shasum mismatch for ${info.provider}: expected ${info.expectedSha1Hex}, got ${actual}`);
    }
  }
}

function atomicCloneOrCopy(src: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmpDest = `${dest}.tmp.${process.pid}`;
  fs.rmSync(tmpDest, { force: true });
  if (process.platform === "win32") {
    fs.copyFileSync(src, tmpDest);
    fs.renameSync(tmpDest, dest);
    return;
  }
  try {
    execFileSync("cp", ["-c", src, tmpDest]);
  } catch {
    fs.copyFileSync(src, tmpDest);
  }
  fs.chmodSync(tmpDest, 0o755);
  if (process.platform === "darwin") {
    try {
      execFileSync("xattr", ["-d", "com.apple.quarantine", tmpDest], { stdio: "ignore" });
    } catch {
      // attribute not present
    }
  }
  fs.renameSync(tmpDest, dest);
}

export async function checkAllBinaries(providers: readonly ManagedBinaryName[]): Promise<BinaryStatusReport[]> {
  return Promise.all(
    providers.map(async (provider): Promise<BinaryStatusReport> => {
      const binaryPath = path.join(BIN_DIR, binaryFileName(provider));
      const installedVersion = getInstalledBinaryVersion(provider, BIN_DIR);
      try {
        const upstream = await resolveLatestUpstreamInfo(provider);
        return {
          provider,
          binaryPath,
          installed: installedVersion !== null,
          installedVersion,
          latestVersion: upstream.latestVersion,
          upToDate: installedVersion !== null && installedVersion === upstream.latestVersion,
        };
      } catch (err) {
        return {
          provider,
          binaryPath,
          installed: installedVersion !== null,
          installedVersion,
          latestVersion: null,
          upToDate: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }),
  );
}

export async function fetchAndPinBinary(
  provider: ManagedBinaryName,
  opts?: { force?: boolean },
): Promise<{ provider: ManagedBinaryName; previousVersion: string | null; pinnedVersion: string; binaryPath: string; skipped: boolean }> {
  const binaryPath = path.join(BIN_DIR, binaryFileName(provider));
  const previousVersion = getInstalledBinaryVersion(provider, BIN_DIR);
  const upstream = await resolveLatestUpstreamInfo(provider);

  if (!opts?.force && previousVersion === upstream.latestVersion) {
    return {
      provider,
      previousVersion,
      pinnedVersion: previousVersion,
      binaryPath,
      skipped: true,
    };
  }

  const stageDir = path.join(TMP_DL_ROOT, `${provider}-${upstream.latestVersion}`);
  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  const fmt = upstream.archiveFormat ?? "tar.gz";
  const archivePath = path.join(stageDir, fmt === "zip" ? "archive.zip" : fmt === "raw" ? binaryFileName(provider) : "archive.tar.gz");
  const extractDir = path.join(stageDir, "extract");

  try {
    console.log(`[binaries] Downloading ${provider} ${upstream.latestVersion} from ${upstream.downloadUrl} ...`);
    await downloadWithResume(upstream.downloadUrl, archivePath);
    verifyArchiveChecksums(archivePath, upstream);
    console.log(`[binaries] Cryptographic checksum verified for ${provider} ${upstream.latestVersion}.`);

    let extractedBin = archivePath;
    if (fmt !== "raw") {
      fs.rmSync(extractDir, { recursive: true, force: true });
      fs.mkdirSync(extractDir, { recursive: true, mode: 0o700 });
      if (fmt === "zip") {
        if (process.platform === "win32") {
          execFileSync(
            "powershell",
            [
              "-NoProfile",
              "-Command",
              `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
            ],
            { windowsHide: true },
          );
        } else {
          execFileSync("unzip", ["-o", archivePath, "-d", extractDir]);
        }
      } else {
        execFileSync("tar", ["-xzf", archivePath, "-C", extractDir], { windowsHide: true });
      }
      const entries = listFilesRecursiveRel(extractDir);
      const chosenRel = upstream.archiveMemberFilter ? upstream.archiveMemberFilter(entries) : entries[0];
      if (!chosenRel) {
        throw new Error(`Could not locate executable inside archive for ${provider} (entries: ${entries.join(", ")})`);
      }
      extractedBin = path.join(extractDir, chosenRel);
    }

    if (process.platform !== "win32") {
      fs.chmodSync(extractedBin, 0o755);
    }

    if (fs.existsSync(binaryPath)) {
      atomicCloneOrCopy(binaryPath, `${binaryPath}.prev`);
    }
    atomicCloneOrCopy(extractedBin, binaryPath);

    const verifiedVersion = getInstalledBinaryVersion(provider, BIN_DIR);
    if (!verifiedVersion) {
      throw new Error(`Extracted ${provider} binary failed --version sanity check.`);
    }

    return {
      provider,
      previousVersion,
      pinnedVersion: verifiedVersion,
      binaryPath,
      skipped: false,
    };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

export function rollbackBinary(provider: ManagedBinaryName): { provider: ManagedBinaryName; restoredVersion: string | null } {
  const binaryPath = path.join(BIN_DIR, binaryFileName(provider));
  const prevPath = `${binaryPath}.prev`;
  if (!fs.existsSync(prevPath)) {
    throw new Error(`No previous backup binary found at ${prevPath}`);
  }
  atomicCloneOrCopy(prevPath, binaryPath);
  return {
    provider,
    restoredVersion: getInstalledBinaryVersion(provider, BIN_DIR),
  };
}

function parseProviderFlag(argv: string[]): ManagedBinaryName[] {
  const idx = argv.indexOf("--provider");
  const raw = idx !== -1 && argv[idx + 1] ? argv[idx + 1] : "all";
  if (raw === "all") return ["claude", "codex", "agy"];
  const list: ManagedBinaryName[] = [];
  for (const tok of raw.split(",")) {
    const t = tok.trim().toLowerCase();
    if (t === "claude" || t === "codex" || t === "agy") {
      list.push(t);
    } else if (t) {
      throw new Error(`Unknown provider '${t}'. Expected claude, codex, agy, or all.`);
    }
  }
  return list.length > 0 ? list : ["claude", "codex", "agy"];
}

async function runCli(): Promise<void> {
  const argv = process.argv.slice(2);
  const providers = parseProviderFlag(argv);

  if (argv.includes("--check")) {
    const reports = await checkAllBinaries(providers);
    console.log(JSON.stringify({ checkedAt: new Date().toISOString(), binaries: reports }, null, 2));
    return;
  }

  if (argv.includes("--rollback")) {
    const results = providers.map((p) => rollbackBinary(p));
    console.log(JSON.stringify({ rolledBack: results }, null, 2));
    return;
  }

  const force = argv.includes("--force");
  const results = [];
  for (const p of providers) {
    results.push(await fetchAndPinBinary(p, { force }));
  }
  console.log(JSON.stringify({ updatedAt: new Date().toISOString(), results }, null, 2));
}

function isDirectEntrypoint(importMetaUrl: string): boolean {
  if (!process.argv[1]) return false;
  const modulePath = fileURLToPath(importMetaUrl);
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(modulePath);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(modulePath);
  }
}

if (isDirectEntrypoint(import.meta.url)) {
  runCli().catch((err) => {
    console.error("[binaries] Error:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
