import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(THIS_DIR, "..");
const PKG_PATH = path.join(PROJECT_ROOT, "package.json");

type BumpKind = "patch" | "minor" | "major" | "alpha" | "beta" | "rc";

function bumpSemver(current: string, spec: string): string {
  if (/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(spec)) {
    return spec;
  }
  const match = current.match(/^(\d+)\.(\d+)\.(\d+)(?:-([A-Za-z]+)\.(\d+))?/);
  if (!match) {
    throw new Error(`Current package.json version '${current}' is not valid SemVer.`);
  }
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = Number.parseInt(match[3], 10);
  const preLabel = match[4];
  const preNum = match[5] ? Number.parseInt(match[5], 10) : 0;

  if (spec === "alpha" || spec === "beta" || spec === "rc") {
    if (preLabel === spec) {
      return `${major}.${minor}.${patch}-${spec}.${preNum + 1}`;
    }
    if (preLabel) {
      return `${major}.${minor}.${patch}-${spec}.1`;
    }
    return `${major}.${minor}.${patch + 1}-${spec}.1`;
  }

  // Promoting out of pre-release (e.g. 0.1.0-alpha.3 + patch -> 0.1.0)
  if (preLabel && spec === "patch") {
    return `${major}.${minor}.${patch}`;
  }
  if (spec === "patch") return `${major}.${minor}.${patch + 1}`;
  if (spec === "minor") return `${major}.${minor + 1}.0`;
  if (spec === "major") return `${major + 1}.0.0`;

  throw new Error(`Invalid release target '${spec}'. Expected patch | minor | major | alpha | beta | rc | X.Y.Z.`);
}

export function buildReleaseTarball(tag: string, outDir: string): { tarballPath: string; sumsPath: string; sha256: string } {
  const cleanTag = tag.startsWith("v") ? tag : `v${tag}`;
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), `clidock-pkg-${cleanTag}-`));
  const prefixDirName = `clidock-${cleanTag}`;
  const bundleDir = path.join(stageRoot, prefixDirName);

  try {
    fs.mkdirSync(bundleDir, { recursive: true, mode: 0o755 });
    const includePaths = [
      "src",
      "scripts",
      "bin/clidock.mjs",
      "clidock",
      "clidock.cmd",
      "install.sh",
      "install.ps1",
      "package.json",
      "tsconfig.json",
      "README.md",
      "README.zh-CN.md",
      "CHANGELOG.md",
      "CLIDOCK_PROVIDER_PROFILE_GUIDE.md",
      "LICENSE",
      "test/unit",
      "test/fixtures",
    ];

    for (const rel of includePaths) {
      const src = path.join(PROJECT_ROOT, rel);
      if (!fs.existsSync(src)) continue;
      const dst = path.join(bundleDir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.cpSync(src, dst, { recursive: true });
    }

    if (process.platform !== "win32") {
      for (const execRel of ["clidock", "bin/clidock.mjs", "install.sh", "scripts/pin-claude.sh"]) {
        const p = path.join(bundleDir, execRel);
        if (fs.existsSync(p)) fs.chmodSync(p, 0o755);
      }
    }

    fs.mkdirSync(outDir, { recursive: true });
    const tarballName = `clidock-${cleanTag}.tar.gz`;
    const tarballPath = path.join(outDir, tarballName);
    execFileSync("tar", ["-czf", tarballPath, "-C", stageRoot, prefixDirName]);

    const sha256 = crypto.createHash("sha256").update(fs.readFileSync(tarballPath)).digest("hex").toLowerCase();
    const sumsPath = path.join(outDir, "SHA256SUMS");
    fs.writeFileSync(sumsPath, `${sha256}  ${tarballName}\n`, "utf8");

    return { tarballPath, sumsPath, sha256 };
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
}

function main(): void {
  const argv = process.argv.slice(2);
  const packOnlyIdx = argv.indexOf("--pack");
  if (packOnlyIdx !== -1) {
    const pkg = JSON.parse(fs.readFileSync(PKG_PATH, "utf8")) as { version: string };
    const tag = argv[packOnlyIdx + 1] && !argv[packOnlyIdx + 1].startsWith("--") ? argv[packOnlyIdx + 1] : `v${pkg.version}`;
    const outIdx = argv.indexOf("--out-dir");
    const outDir = outIdx !== -1 && argv[outIdx + 1] ? path.resolve(argv[outIdx + 1]) : path.join(PROJECT_ROOT, "dist");
    const built = buildReleaseTarball(tag, outDir);
    console.log(JSON.stringify(built, null, 2));
    return;
  }

  const dryRun = argv.includes("--dry-run");
  const positional = argv.filter((a) => !a.startsWith("--"));
  const targetSpec = (positional[0] ?? "patch") as BumpKind | string;

  const originalPkgRaw = fs.readFileSync(PKG_PATH, "utf8");
  const pkg = JSON.parse(originalPkgRaw) as Record<string, unknown> & { version: string };
  const currentVersion = String(pkg.version);
  const nextVersion = bumpSemver(currentVersion, targetSpec);
  const nextTag = `v${nextVersion}`;

  if (!dryRun) {
    const dirty = execFileSync("git", ["status", "--porcelain"], { cwd: PROJECT_ROOT, encoding: "utf8" }).trim();
    if (dirty) {
      throw new Error("Git working tree is not clean. Commit or stash changes before running 'npm run release'.");
    }
  }

  console.log(`[release] Running unit & quarantine test suite before bumping ${currentVersion} -> ${nextVersion}...`);
  const unitDir = path.join(PROJECT_ROOT, "test", "unit");
  const unitFiles = fs
    .readdirSync(unitDir)
    .filter((f) => f.endsWith(".test.ts"))
    .sort()
    .map((f) => path.join(unitDir, f));
  execFileSync(process.execPath, ["--test", "--test-concurrency=12", ...unitFiles], {
    cwd: PROJECT_ROOT,
    stdio: "inherit",
  });

  pkg.version = nextVersion;
  fs.writeFileSync(PKG_PATH, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");

  try {
    const cliVer = execFileSync(process.execPath, [path.join(PROJECT_ROOT, "src", "main.ts"), "--version"], {
      cwd: PROJECT_ROOT,
      encoding: "utf8",
    }).trim();
    if (cliVer !== `clidock ${nextVersion}`) {
      throw new Error(`Version verification mismatch: expected 'clidock ${nextVersion}', got '${cliVer}'`);
    }

    if (dryRun) {
      const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "clidock-release-dryrun-"));
      try {
        const built = buildReleaseTarball(nextTag, tmpOut);
        console.log(
          JSON.stringify(
            {
              dryRun: true,
              previousVersion: currentVersion,
              nextVersion,
              tag: nextTag,
              verifiedTarballSha256: built.sha256,
            },
            null,
            2,
          ),
        );
      } finally {
        fs.rmSync(tmpOut, { recursive: true, force: true });
      }
      fs.writeFileSync(PKG_PATH, originalPkgRaw, "utf8");
      return;
    }

    execFileSync("git", ["add", "package.json"], { cwd: PROJECT_ROOT, stdio: "inherit" });
    execFileSync("git", ["commit", "-m", `chore(release): ${nextTag}`], { cwd: PROJECT_ROOT, stdio: "inherit" });
    execFileSync("git", ["tag", "-a", nextTag, "-m", `CliDock ${nextTag}`], { cwd: PROJECT_ROOT, stdio: "inherit" });

    console.log(`\n[release] Tagged ${nextTag}. Push to trigger GitHub Release asset build:`);
    console.log(`  git push origin main --follow-tags`);
  } catch (err) {
    if (dryRun) {
      fs.writeFileSync(PKG_PATH, originalPkgRaw, "utf8");
    }
    throw err;
  }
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
  main();
}
