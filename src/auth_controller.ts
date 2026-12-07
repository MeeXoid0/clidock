import { spawn } from "node:child_process";
import fs from "node:fs";
import { buildChildEnv, ensureIsolatedDirectories } from "./child_env.ts";
import { childSpawnDefaults, killProcessTree, resolveSpawnCommand } from "./core/platform.ts";
import {
  buildAuthLoginArgs,
  buildAuthLogoutArgs,
  buildAuthStatusArgs,
  type AuthLoginArgsOptions,
} from "./version_adapter.ts";

export interface AuthControllerConfig {
  binaryPath: string;
  configDir: string;
  workdir: string;
  tmpDir: string;
  baseEnv?: Record<string, string | undefined>;
  onAuthStateChange?: (status: AuthStatusResult) => void;
}

export interface AuthStatusResult {
  loggedIn: boolean;
  authMethod: string;
  apiProvider: string;
  configDirectory: string;
  projectsDirectory: string | null;
  loginExpiresAt: string | null;
  email: string | null;
  orgId: string | null;
  orgName: string | null;
  subscriptionType: string | null;
  raw: Record<string, unknown>;
}

export interface AuthLoginOptions extends AuthLoginArgsOptions {
  interactive?: boolean;
  timeoutMs?: number;
}

export interface AuthLoginCompletion {
  ok: boolean;
  exitCode: number | null;
  authUrl: string | null;
  status: AuthStatusResult;
  stdout: string;
  stderr: string;
}

export interface AuthLoginHandle {
  pid: number | undefined;
  authUrlPromise: Promise<string | null>;
  submitCode: (code: string) => boolean;
  waitForCompletion: () => Promise<AuthLoginCompletion>;
  cancel: () => void;
}

export interface AuthLogoutResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  status: AuthStatusResult;
}

const OAUTH_URL_RE = /https:\/\/[^\s"'<>]+/g;

function extractJsonObject(text: string): Record<string, unknown> | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function asStringOrNull(val: unknown): string | null {
  return typeof val === "string" && val.length > 0 ? val : null;
}

export class AuthController {
  private readonly config: AuthControllerConfig;

  constructor(config: AuthControllerConfig) {
    this.config = config;
  }

  private getIsolatedEnv(): { env: NodeJS.ProcessEnv; workdir: string; configDir: string } {
    const paths = ensureIsolatedDirectories({
      configDir: this.config.configDir,
      workdir: this.config.workdir,
      tmpDir: this.config.tmpDir,
    });
    const env = buildChildEnv({
      configDir: paths.configDir,
      tmpDir: paths.tmpDir,
      baseEnv: this.config.baseEnv,
    });
    return { env, workdir: paths.workdir, configDir: paths.configDir };
  }

  public async status(timeoutMs: number = 10000): Promise<AuthStatusResult> {
    const { env, workdir, configDir } = this.getIsolatedEnv();
    const args = buildAuthStatusArgs();

    const result = await new Promise<{ stdout: string; stderr: string; exitCode: number | null }>((resolve, reject) => {
      const cmd = resolveSpawnCommand(this.config.binaryPath, args);
      const child = spawn(cmd.command, cmd.args, {
        cwd: workdir,
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          reject(new Error(`Auth status command timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      timer.unref();

      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
      child.on("close", (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ stdout, stderr, exitCode: code });
        }
      });
    });

    const parsed = extractJsonObject(result.stdout) ?? extractJsonObject(result.stderr) ?? {};
    return {
      loggedIn: parsed.loggedIn === true,
      authMethod: asStringOrNull(parsed.authMethod) ?? "none",
      apiProvider: asStringOrNull(parsed.apiProvider) ?? "unknown",
      configDirectory: asStringOrNull(parsed.configDirectory) ?? configDir,
      projectsDirectory: asStringOrNull(parsed.projectsDirectory),
      loginExpiresAt: asStringOrNull(parsed.loginExpiresAt),
      email: asStringOrNull(parsed.email),
      orgId: asStringOrNull(parsed.orgId),
      orgName: asStringOrNull(parsed.orgName),
      subscriptionType: asStringOrNull(parsed.subscriptionType),
      raw: parsed,
    };
  }

  public startLogin(options: AuthLoginOptions = {}): AuthLoginHandle {
    const { env, workdir } = this.getIsolatedEnv();
    if (!fs.existsSync(this.config.binaryPath)) {
      const msg = `Claude Code CLI binary is not installed at ${this.config.binaryPath}. Run 'clidock install claude' (or '/install claude') to download it.`;
      return {
        pid: undefined,
        authUrlPromise: Promise.resolve(null),
        submitCode: () => false,
        waitForCompletion: () => Promise.reject(new Error(msg)),
        cancel: () => {},
      };
    }
    const args = buildAuthLoginArgs(options);
    const interactive = options.interactive === true;
    const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;

    const loginCmd = resolveSpawnCommand(this.config.binaryPath, args);
    const child = spawn(loginCmd.command, loginCmd.args, {
      cwd: workdir,
      env,
      ...childSpawnDefaults(!interactive),
      stdio: interactive ? ["inherit", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let detectedUrl: string | null = null;
    let urlResolved = false;
    let resolveUrl!: (url: string | null) => void;

    const authUrlPromise = new Promise<string | null>((resolve) => {
      resolveUrl = resolve;
    });

    const scanForUrl = (chunk: string): void => {
      if (urlResolved) return;
      const matches = chunk.match(OAUTH_URL_RE);
      if (matches && matches.length > 0) {
        detectedUrl = matches[0];
        urlResolved = true;
        resolveUrl(detectedUrl);
      }
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      if (interactive) {
        process.stdout.write(chunk);
      }
      scanForUrl(chunk);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
      if (interactive) {
        process.stderr.write(chunk);
      }
      scanForUrl(chunk);
    });

    const submitCode = (code: string): boolean => {
      if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
        return false;
      }
      try {
        child.stdin.write(`${code.trim()}\n`);
        return true;
      } catch {
        return false;
      }
    };

    const cancel = (): void => {
      try {
        if (!interactive && child.pid) {
          killProcessTree(child.pid, "SIGTERM");
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        // ignore
      }
    };

    const completionPromise = new Promise<AuthLoginCompletion>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cancel();
          if (!urlResolved) {
            urlResolved = true;
            resolveUrl(detectedUrl);
          }
          reject(new Error(`Login timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      timer.unref();

      child.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (!urlResolved) {
            urlResolved = true;
            resolveUrl(detectedUrl);
          }
          reject(err);
        }
      });

      child.on("close", async (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!urlResolved) {
          urlResolved = true;
          resolveUrl(detectedUrl);
        }
        let status: AuthStatusResult;
        try {
          status = await this.status();
        } catch {
          status = {
            loggedIn: false,
            authMethod: "none",
            apiProvider: "unknown",
            configDirectory: this.config.configDir,
            projectsDirectory: null,
            loginExpiresAt: null,
            email: null,
            orgId: null,
            orgName: null,
            subscriptionType: null,
            raw: {},
          };
        }
        if (this.config.onAuthStateChange) {
          this.config.onAuthStateChange(status);
        }
        resolve({
          ok: code === 0 && status.loggedIn,
          exitCode: code,
          authUrl: detectedUrl,
          status,
          stdout,
          stderr,
        });
      });
    });

    return {
      pid: child.pid,
      authUrlPromise,
      submitCode,
      waitForCompletion: () => completionPromise,
      cancel,
    };
  }

  public async logout(timeoutMs: number = 15000): Promise<AuthLogoutResult> {
    const { env, workdir } = this.getIsolatedEnv();
    const args = buildAuthLogoutArgs();

    const result = await new Promise<{ stdout: string; stderr: string; exitCode: number | null }>((resolve, reject) => {
      const cmd = resolveSpawnCommand(this.config.binaryPath, args);
      const child = spawn(cmd.command, cmd.args, {
        cwd: workdir,
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          reject(new Error(`Logout timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      timer.unref();

      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
      child.on("close", (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ stdout, stderr, exitCode: code });
        }
      });
    });

    const status = await this.status();
    if (this.config.onAuthStateChange) {
      this.config.onAuthStateChange(status);
    }

    return {
      ok: result.exitCode === 0 && !status.loggedIn,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      status,
    };
  }
}
