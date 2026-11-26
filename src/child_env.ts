import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureIsolatedGitBarrier } from "./core/warm_session_pool.ts";
import {
  getEnvPolicy,
  getForbiddenCustomHeaders,
  validateIsolatedConfigDir,
} from "./version_adapter.ts";

export class HeaderValidationError extends Error {
  public readonly statusCode: number = 400;
  public readonly errorType: string = "invalid_request_error";

  constructor(message: string) {
    super(message);
    this.name = "HeaderValidationError";
  }
}

export class IsolationError extends Error {
  public readonly statusCode: number = 503;
  public readonly errorType: string = "api_error";

  constructor(message: string) {
    super(message);
    this.name = "IsolationError";
  }
}

export interface IsolatedPaths {
  configDir: string;
  workdir: string;
  tmpDir: string;
}

export interface BuildChildEnvOptions {
  configDir: string;
  tmpDir: string;
  baseEnv?: Record<string, string | undefined>;
  customHeaders?: Record<string, string>;
}

const HTTP_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function ensureIsolatedDirectories(paths: IsolatedPaths): IsolatedPaths {
  const isoCheck = validateIsolatedConfigDir(paths.configDir);
  if (!isoCheck.ok) {
    throw new IsolationError(isoCheck.reason);
  }

  const resolvedConfigDir = isoCheck.resolved;
  const resolvedWorkdir = path.resolve(paths.workdir);
  const resolvedTmpDir = path.resolve(paths.tmpDir);

  const stateParent = path.dirname(resolvedConfigDir);
  if (fs.existsSync(stateParent) && path.basename(stateParent) === ".state") {
    try {
      fs.chmodSync(stateParent, 0o700);
    } catch {
      // ignore if parent permissions cannot be modified
    }
  }

  for (const dir of [resolvedConfigDir, resolvedWorkdir, resolvedTmpDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
  ensureIsolatedGitBarrier(resolvedWorkdir);

  return {
    configDir: resolvedConfigDir,
    workdir: resolvedWorkdir,
    tmpDir: resolvedTmpDir,
  };
}

export function validateCustomHeaders(headers: Record<string, string>): Array<[string, string]> {
  const forbidden = new Set(getForbiddenCustomHeaders().map((h) => h.toLowerCase()));
  const validated: Array<[string, string]> = [];

  for (const [rawName, rawValue] of Object.entries(headers)) {
    if (!HTTP_TOKEN_RE.test(rawName)) {
      throw new HeaderValidationError(`Invalid custom header name: ${JSON.stringify(rawName)}`);
    }
    const lowerName = rawName.toLowerCase();
    if (forbidden.has(lowerName)) {
      throw new HeaderValidationError(`Forbidden custom header override rejected: ${rawName}`);
    }
    if (typeof rawValue !== "string") {
      throw new HeaderValidationError(`Custom header value for ${rawName} must be a string`);
    }
    for (let i = 0; i < rawValue.length; i += 1) {
      const code = rawValue.charCodeAt(i);
      if (code === 0x00 || code === 0x0a || code === 0x0d || code > 0xff) {
        throw new HeaderValidationError(
          `Invalid byte/character in custom header ${rawName} at offset ${i} (code 0x${code.toString(16)})`,
        );
      }
    }
    validated.push([rawName, rawValue]);
  }

  return validated;
}

export function buildChildEnv(options: BuildChildEnvOptions): NodeJS.ProcessEnv {
  const isoCheck = validateIsolatedConfigDir(options.configDir);
  if (!isoCheck.ok) {
    throw new IsolationError(isoCheck.reason);
  }

  const policy = getEnvPolicy();
  const scrubLower = new Set(policy.scrub.map((k) => k.toLowerCase()));

  const nodeBinDir = path.dirname(process.execPath);
  const source: Record<string, string | undefined> = options.baseEnv ?? {
    HOME: os.homedir(),
    USER: os.userInfo().username,
    PATH: `${nodeBinDir}:/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin`,
  };

  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (scrubLower.has(key.toLowerCase())) continue;
    env[key] = value;
  }

  for (const [key, value] of Object.entries(policy.forced)) {
    env[key] = value;
  }

  env[policy.configDirVar] = isoCheck.resolved;
  env.TMPDIR = path.resolve(options.tmpDir);
  env.NO_PROXY = env.NO_PROXY ? `${env.NO_PROXY},127.0.0.1,localhost` : "127.0.0.1,localhost";
  env.no_proxy = env.NO_PROXY;

  if (options.customHeaders && Object.keys(options.customHeaders).length > 0) {
    const pairs = validateCustomHeaders(options.customHeaders);
    env[policy.customHeadersVar] = pairs.map(([k, v]) => `${k}: ${v}`).join("\n");
  }

  // Final strict post-condition isolation invariants
  if (policy.directTransportVar in env) {
    delete env[policy.directTransportVar];
  }
  if (!env[policy.configDirVar]) {
    throw new IsolationError("Failed to enforce isolated config directory in child environment.");
  }

  return env;
}

export function sweepTempDirectory(tmpDir: string, maxAgeMs: number = 0): number {
  const resolved = path.resolve(tmpDir);
  if (!fs.existsSync(resolved)) return 0;
  let removed = 0;
  const now = Date.now();
  for (const entry of fs.readdirSync(resolved)) {
    const full = path.join(resolved, entry);
    try {
      const st = fs.lstatSync(full);
      if (maxAgeMs > 0 && now - st.mtimeMs < maxAgeMs) continue;
      fs.rmSync(full, { recursive: true, force: true });
      removed += 1;
    } catch {
      // ignore races
    }
  }
  return removed;
}
