const REQUIRED_LOOPBACK_NO_PROXY = ["127.0.0.1", "localhost", "::1"] as const;

/**
 * Merges both uppercase `NO_PROXY` and lowercase `no_proxy` values from an environment record
 * without losing user entries, while guaranteeing loopback hosts (`127.0.0.1`, `localhost`, `::1`)
 * always bypass upstream HTTP/HTTPS proxies so local MCP & gateway calls never fail.
 */
export function mergeNoProxyValue(upper?: string, lower?: string): string {
  const seen = new Set<string>();
  const ordered: string[] = [];

  const pushPart = (raw: string): void => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    ordered.push(trimmed);
  };

  for (const src of [upper, lower]) {
    if (!src) continue;
    for (const part of src.split(",")) {
      pushPart(part);
    }
  }

  for (const host of REQUIRED_LOOPBACK_NO_PROXY) {
    pushPart(host);
  }

  return ordered.join(",");
}

/**
 * Applies merged `NO_PROXY` and `no_proxy` loopback protection to a child environment object.
 */
export function applyLoopbackNoProxy(env: NodeJS.ProcessEnv): void {
  const merged = mergeNoProxyValue(env.NO_PROXY, env.no_proxy);
  env.NO_PROXY = merged;
  env.no_proxy = merged;
}

/**
 * Returns true if any standard HTTP/HTTPS/ALL proxy environment variable is configured
 * in the supplied environment map.
 */
export function hasConfiguredProxy(env: Record<string, string | undefined>): boolean {
  const keys = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"];
  for (const k of keys) {
    const v = env[k];
    if (typeof v === "string" && v.trim().length > 0) {
      return true;
    }
  }
  return false;
}
