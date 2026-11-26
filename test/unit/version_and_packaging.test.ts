import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildReleaseTarball } from "../../scripts/release.ts";
import { CLIDOCK_DEFAULT_REPO, CLIDOCK_VERSION } from "../../src/core/version.ts";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

describe("Version Single-Source & Release Packaging", () => {
  it("loads CLIDOCK_VERSION dynamically from package.json", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8")) as { version: string };
    assert.equal(CLIDOCK_VERSION, pkg.version);
    assert.match(CLIDOCK_VERSION, /^\d+\.\d+\.\d+/);
    assert.match(CLIDOCK_DEFAULT_REPO, /^[^/]+\/[^/]+$/);
  });

  it("packs a deterministic release tarball with SHA256SUMS and required files", () => {
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "clidock-test-pack-"));
    try {
      const built = buildReleaseTarball(`v${CLIDOCK_VERSION}`, tmpOut);
      assert.ok(fs.existsSync(built.tarballPath), "tarball should exist");
      assert.ok(fs.existsSync(built.sumsPath), "SHA256SUMS should exist");
      assert.match(built.sha256, /^[a-f0-9]{64}$/);
      const sumsText = fs.readFileSync(built.sumsPath, "utf8");
      assert.ok(sumsText.includes(`${built.sha256}  clidock-v${CLIDOCK_VERSION}.tar.gz`));
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });
});
