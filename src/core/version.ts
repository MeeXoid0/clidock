import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface PackageManifestShape {
  version?: unknown;
  repository?: unknown;
}

function loadPackageMetadata(): { version: string; defaultRepo: string } {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../package.json");
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as PackageManifestShape;
    const version =
      typeof parsed.version === "string" && parsed.version.trim().length > 0 ? parsed.version.trim() : "0.2.1";

    let defaultRepo = "MeeXoid0/clidock";
    const repoField = parsed.repository;
    const repoUrl =
      typeof repoField === "string"
        ? repoField
        : repoField && typeof repoField === "object" && typeof (repoField as { url?: unknown }).url === "string"
          ? ((repoField as { url: string }).url ?? "")
          : "";
    const match = repoUrl.match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/i);
    if (match?.[1]) {
      defaultRepo = match[1];
    }

    return { version, defaultRepo };
  } catch {
    return { version: "0.2.1", defaultRepo: "MeeXoid0/clidock" };
  }
}

const META = loadPackageMetadata();

export const CLIDOCK_VERSION: string = META.version;
export const CLIDOCK_DEFAULT_REPO: string = META.defaultRepo;
