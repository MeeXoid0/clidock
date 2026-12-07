import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CLIDOCK_DEFAULT_REPO, CLIDOCK_VERSION } from "../src/core/version.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(THIS_DIR, "..");

function parseFlagValue(argv: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === flag && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith(`${flag}=`)) return argv[i].slice(flag.length + 1);
  }
  return undefined;
}

function normalizeSemver(tagOrVersion: string): string {
  return tagOrVersion.trim().replace(/^v/i, "");
}

function compareSemver(a: string, b: string): number {
  const [coreA, preA] = normalizeSemver(a).split("-", 2);
  const [coreB, preB] = normalizeSemver(b).split("-", 2);
  const pa = coreA.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = coreB.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  if (!preA && preB) return 1;
  if (preA && !preB) return -1;
  if (!preA && !preB) return 0;
  return preA.localeCompare(preB, undefined, { numeric: true });
}

async function fetchGitHubRelease(repo: string, targetTag?: string): Promise<Record<string, unknown>> {
  const endpoint = targetTag
    ? `https://api.github.com/repos/${repo}/releases/tags/${targetTag.startsWith("v") ? targetTag : `v${targetTag}`}`
    : `https://api.github.com/repos/${repo}/releases/latest`;

  const headers: Record<string, string> = {
    "User-Agent": `clidock-self-updater/${CLIDOCK_VERSION}`,
    Accept: "application/vnd.github+json",
  };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  timer.unref();
  try {
    const res = await fetch(endpoint, { headers, signal: controller.signal });
    if (res.status === 404 && !targetTag) {
      // Fallback when repository only has pre-release tags (e.g. v0.1.0-alpha.1)
      const listRes = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=1`, {
        headers,
        signal: controller.signal,
      });
      if (listRes.ok) {
        const list = (await listRes.json()) as Array<Record<string, unknown>>;
        if (Array.isArray(list) && list.length > 0) return list[0];
      }
    }
    if (!res.ok) {
      throw new Error(`GitHub Releases API returned HTTP ${res.status} for ${repo} (${endpoint})`);
    }
    return (await res.json()) as Record<string, unknown>;
  } finally {
    clearTimeout(timer);
  }
}

async function downloadFile(url: string, dest: string): Promise<void> {
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 180_000);
  timer.unref();
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": `clidock-self-updater/${CLIDOCK_VERSION}` },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${url}`);
    fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  } finally {
    clearTimeout(timer);
  }
}

function parseExpectedSha256(sumsContent: string, assetName: string): string | null {
  for (const rawLine of sumsContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (!match) continue;
    const [, hash, fileField] = match;
    if (path.basename(fileField.trim()) === assetName) {
      return hash.toLowerCase();
    }
  }
  return null;
}

function detectInstallLayout(): {
  mode: "global" | "git-clone" | "standalone-dir";
  clidockHome: string;
} {
  const envHome = process.env.CLIDOCK_HOME ? path.resolve(process.env.CLIDOCK_HOME) : null;
  const defaultGlobalHome = path.join(os.homedir(), ".clidock");
  const releasesPrefix = path.join(envHome ?? defaultGlobalHome, "releases") + path.sep;

  if (envHome || PROJECT_ROOT.startsWith(releasesPrefix)) {
    return { mode: "global", clidockHome: envHome ?? defaultGlobalHome };
  }
  if (fs.existsSync(path.join(PROJECT_ROOT, ".git"))) {
    return { mode: "git-clone", clidockHome: defaultGlobalHome };
  }
  return { mode: "standalone-dir", clidockHome: defaultGlobalHome };
}

function pruneOldReleases(releasesDir: string, keepTags: Set<string>): void {
  if (!fs.existsSync(releasesDir)) return;
  const entries = fs
    .readdirSync(releasesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith("v"))
    .map((d) => d.name)
    .sort((a, b) => compareSemver(b, a));

  let keptExtra = 0;
  for (const name of entries) {
    if (keepTags.has(name)) continue;
    if (keptExtra < 1) {
      keptExtra += 1;
      continue;
    }
    fs.rmSync(path.join(releasesDir, name), { recursive: true, force: true });
  }
}

function runUninstall(argv: readonly string[]): void {
  const purgeState = argv.includes("--purge-state") || argv.includes("--all");
  const clidockHome = process.env.CLIDOCK_HOME
    ? path.resolve(process.env.CLIDOCK_HOME)
    : path.join(os.homedir(), ".clidock");
  const shimCandidates = process.env.CLIDOCK_INSTALL_BIN
    ? [
        path.resolve(process.env.CLIDOCK_INSTALL_BIN, "clidock"),
        path.resolve(process.env.CLIDOCK_INSTALL_BIN, "clidock.cmd"),
        path.resolve(process.env.CLIDOCK_INSTALL_BIN, "clidock.ps1"),
      ]
    : process.platform === "win32"
      ? [
          path.join(clidockHome, "bin", "clidock.cmd"),
          path.join(clidockHome, "bin", "clidock.ps1"),
        ]
      : [path.join(os.homedir(), ".local", "bin", "clidock")];

  const removed: string[] = [];
  for (const shimPath of shimCandidates) {
    if (fs.existsSync(shimPath)) {
      fs.rmSync(shimPath, { force: true });
      removed.push(shimPath);
    }
  }

  if (fs.existsSync(clidockHome)) {
    if (purgeState) {
      fs.rmSync(clidockHome, { recursive: true, force: true });
      removed.push(clidockHome);
    } else {
      for (const sub of ["current", "releases", "runtime", "bin"]) {
        const target = path.join(clidockHome, sub);
        if (fs.existsSync(target) || fs.lstatSync(target, { throwIfNoEntry: false })) {
          fs.rmSync(target, { recursive: true, force: true });
          removed.push(target);
        }
      }
    }
  }

  const stateDir = path.join(clidockHome, "state");
  const preservedState = !purgeState && fs.existsSync(stateDir);
  console.log(
    JSON.stringify(
      {
        uninstalled: true,
        removed,
        preservedIsolatedAuthState: preservedState ? stateDir : null,
        hint: preservedState
          ? `Isolated provider logins were kept at ${stateDir}. Re-run with --purge-state (or rm -rf "${clidockHome}") to delete them.`
          : undefined,
      },
      null,
      2,
    ),
  );
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--uninstall")) {
    runUninstall(argv);
    return;
  }

  const repo = parseFlagValue(argv, "--repo") ?? process.env.CLIDOCK_REPO ?? CLIDOCK_DEFAULT_REPO;
  const targetVersion = parseFlagValue(argv, "--version");
  const checkOnly = argv.includes("--check");
  const force = argv.includes("--force");
  const layout = detectInstallLayout();

  const release = await fetchGitHubRelease(repo, targetVersion);
  const tagName = String(release.tag_name ?? "");
  const latestVersion = normalizeSemver(tagName);
  if (!latestVersion) {
    throw new Error(`Invalid tag_name in GitHub release payload for ${repo}`);
  }

  const upToDate = compareSemver(CLIDOCK_VERSION, latestVersion) >= 0 && !targetVersion;
  if (checkOnly) {
    console.log(
      JSON.stringify(
        {
          currentVersion: CLIDOCK_VERSION,
          latestVersion,
          tagName,
          upToDate,
          installMode: layout.mode,
          repository: repo,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (layout.mode === "git-clone" && !force) {
    console.log(
      JSON.stringify(
        {
          currentVersion: CLIDOCK_VERSION,
          latestVersion,
          upToDate,
          installMode: "git-clone",
          updated: false,
          message:
            "CliDock is running from a local git repository clone. Run 'git pull --ff-only && ./install.sh --providers none' to update cleanly.",
        },
        null,
        2,
      ),
    );
    return;
  }

  if (upToDate && !force) {
    console.log(
      JSON.stringify(
        {
          currentVersion: CLIDOCK_VERSION,
          latestVersion,
          upToDate: true,
          updated: false,
          message: `CliDock v${CLIDOCK_VERSION} is already up to date.`,
        },
        null,
        2,
      ),
    );
    return;
  }

  const assets = Array.isArray(release.assets) ? (release.assets as Array<Record<string, unknown>>) : [];
  const tarballName = `clidock-${tagName}.tar.gz`;
  const tarballAsset = assets.find((a) => a.name === tarballName);
  const sumsAsset = assets.find((a) => a.name === "SHA256SUMS");

  if (!tarballAsset || typeof tarballAsset.browser_download_url !== "string") {
    throw new Error(`Release ${tagName} is missing asset '${tarballName}'.`);
  }
  if (!sumsAsset || typeof sumsAsset.browser_download_url !== "string") {
    throw new Error(`Release ${tagName} is missing asset 'SHA256SUMS'.`);
  }

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), `clidock-self-update-${tagName}-`));
  try {
    const tarballPath = path.join(stageDir, tarballName);
    const sumsPath = path.join(stageDir, "SHA256SUMS");

    console.log(`[self-update] Downloading ${tarballName} and SHA256SUMS from ${repo}@${tagName}...`);
    await downloadFile(tarballAsset.browser_download_url, tarballPath);
    await downloadFile(sumsAsset.browser_download_url, sumsPath);

    const expectedHash = parseExpectedSha256(fs.readFileSync(sumsPath, "utf8"), tarballName);
    if (!expectedHash) {
      throw new Error(`Could not find SHA-256 entry for '${tarballName}' in SHA256SUMS.`);
    }
    const actualHash = crypto.createHash("sha256").update(fs.readFileSync(tarballPath)).digest("hex").toLowerCase();
    if (actualHash !== expectedHash) {
      throw new Error(`SHA-256 verification failed for ${tarballName}: expected ${expectedHash}, got ${actualHash}`);
    }
    console.log(`[self-update] SHA-256 verified (${actualHash.slice(0, 16)}…).`);

    const releasesDir = path.join(layout.clidockHome, "releases");
    const targetReleaseDir = path.join(releasesDir, tagName);
    const tmpExtractDir = `${targetReleaseDir}.tmp.${process.pid}`;
    fs.rmSync(tmpExtractDir, { recursive: true, force: true });
    fs.mkdirSync(tmpExtractDir, { recursive: true, mode: 0o755 });

    execFileSync("tar", ["-xzf", tarballPath, "--strip-components=1", "-C", tmpExtractDir]);

    // Sanity check new release before flipping symlink
    const verOut = execFileSync(process.execPath, [path.join(tmpExtractDir, "src", "main.ts"), "--version"], {
      encoding: "utf8",
      timeout: 10_000,
    }).trim();
    if (!verOut.includes(latestVersion)) {
      throw new Error(`Extracted release failed --version check (got '${verOut}', expected '${latestVersion}').`);
    }

    fs.rmSync(targetReleaseDir, { recursive: true, force: true });
    fs.renameSync(tmpExtractDir, targetReleaseDir);

    const currentLink = path.join(layout.clidockHome, "current");
    if (process.platform === "win32") {
      fs.rmSync(currentLink, { recursive: true, force: true });
      fs.symlinkSync(targetReleaseDir, currentLink, "junction");
    } else {
      const tmpLink = `${currentLink}.tmp.${process.pid}`;
      fs.rmSync(tmpLink, { force: true });
      fs.symlinkSync(path.join("releases", tagName), tmpLink);
      fs.renameSync(tmpLink, currentLink);
    }

    pruneOldReleases(releasesDir, new Set([tagName, `v${CLIDOCK_VERSION}`]));

    console.log(
      JSON.stringify(
        {
          previousVersion: CLIDOCK_VERSION,
          updatedVersion: latestVersion,
          tagName,
          updated: true,
          releasePath: targetReleaseDir,
          note: "Existing ~/.clidock/bin binaries and ~/.clidock/state isolated logins were preserved untouched.",
        },
        null,
        2,
      ),
    );
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("[self-update] Error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
