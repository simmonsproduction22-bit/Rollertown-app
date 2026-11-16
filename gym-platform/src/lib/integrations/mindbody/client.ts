/**
 * Minimal, read-only Mindbody Public API client. Server only.
 *
 * - Credentials come from server env (src/lib/env.ts) and never leave this module.
 * - Every error message is passed through redact() so a key, password or token
 *   can't end up in logs, sync_runs.error or the UI.
 * - Retries 429 / 5xx / network errors with backoff (honouring Retry-After),
 *   refreshes the staff token once on 401, and caps paging.
 * - Only GET calls plus the token request. There is no code path that writes to Mindbody.
 *
 * Endpoint and field names are assumptions until verified; see capabilities.ts.
 */
import "server-only";
import { log } from "@/lib/log";

export interface MindbodyConfig { apiKey: string; siteId: string; username: string; password: string; baseUrl: string }

export type MindbodyErrorCode = "auth" | "forbidden" | "not_found" | "rate_limited" | "server" | "network" | "bad_response" | "too_many_pages";

export class MindbodyError extends Error {
  constructor(message: string, readonly code: MindbodyErrorCode, readonly status: number | null = null) {
    super(message);
    this.name = "MindbodyError";
  }
}

export interface MindbodyDeps {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  pageSize?: number;
  maxPages?: number;
}

export interface MindbodyClient {
  get<T = unknown>(path: string, params?: Record<string, string | number | readonly (string | number)[]>): Promise<T>;
  /** All pages of a list endpoint. `key` is the array field in each page. */
  paged<T = unknown>(path: string, key: string, params?: Record<string, string | number | readonly (string | number)[]>): Promise<T[]>;
  readonly calls: number;
}

export function createMindbodyClient(cfg: MindbodyConfig, deps: MindbodyDeps = {}): MindbodyClient {
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const maxAttempts = deps.maxAttempts ?? 4;
  const pageSize = deps.pageSize ?? 200;
  const maxPages = deps.maxPages ?? 500;
  const secrets = [cfg.apiKey, cfg.password, cfg.username].filter((s) => s.length >= 4);
  let token: string | null = null;
  let calls = 0;

  const redact = (s: string) => {
    let out = s;
    for (const v of [...secrets, ...(token ? [token] : [])]) out = out.split(v).join("[redacted]");
    return out;
  };
  const base = cfg.baseUrl.replace(/\/+$/, "");

  async function request(method: "GET" | "POST", path: string, opts: { params?: Record<string, unknown>; body?: unknown; auth: boolean }): Promise<unknown> {
    const url = new URL(base + path);
    for (const [k, v] of Object.entries(opts.params ?? {})) {
      if (Array.isArray(v)) for (const x of v) url.searchParams.append(k, String(x));
      else url.searchParams.set(k, String(v));
    }
    let refreshed = false;
    for (let attempt = 1; ; attempt++) {
      const headers: Record<string, string> = { "Api-Key": cfg.apiKey, SiteId: cfg.siteId, Accept: "application/json" };
      if (opts.body) headers["Content-Type"] = "application/json";
      if (opts.auth) headers.Authorization = await ensureToken();
      let res: Response;
      try {
        calls++;
        res = await doFetch(url.toString(), { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined, cache: "no-store" });
      } catch (e) {
        if (attempt < maxAttempts) { await sleep(backoff(attempt, null)); continue; }
        throw new MindbodyError(redact(`Network error calling Mindbody ${path}: ${(e as Error).message}`), "network");
      }
      if (res.status === 401 && opts.auth && !refreshed) { token = null; refreshed = true; continue; }
      if ((res.status === 429 || res.status >= 500) && attempt < maxAttempts) {
        log.warn("mindbody.retry", { path, status: res.status, attempt });
        await sleep(backoff(attempt, res.headers.get("retry-after")));
        continue;
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        const code: MindbodyErrorCode = res.status === 401 ? "auth" : res.status === 403 ? "forbidden" : res.status === 404 ? "not_found" : res.status === 429 ? "rate_limited" : "server";
        throw new MindbodyError(redact(`Mindbody ${path} returned ${res.status}${text ? `: ${text.slice(0, 300)}` : ""}`), code, res.status);
      }
      try { return await res.json(); }
      catch { throw new MindbodyError(`Mindbody ${path} returned a response that isn't JSON`, "bad_response", res.status); }
    }
  }

  async function ensureToken(): Promise<string> {
    if (token) return `Bearer ${token}`;
    const json = (await request("POST", "/usertoken/issue", { body: { Username: cfg.username, Password: cfg.password }, auth: false })) as { AccessToken?: unknown };
    if (typeof json?.AccessToken !== "string" || !json.AccessToken) throw new MindbodyError("Mindbody didn't return a staff token. Check the staff login and its permissions.", "auth");
    token = json.AccessToken;
    return `Bearer ${token}`;
  }

  return {
    get calls() { return calls; },
    async get<T>(path: string, params?: Record<string, unknown>) {
      return (await request("GET", path, { params, auth: true })) as T;
    },
    async paged<T>(path: string, key: string, params: Record<string, unknown> = {}) {
      const out: T[] = [];
      for (let page = 0, offset = 0; ; page++) {
        if (page >= maxPages) throw new MindbodyError(`Stopped paging ${path} after ${maxPages} pages`, "too_many_pages");
        const json = (await request("GET", path, { params: { ...params, Limit: pageSize, Offset: offset }, auth: true })) as Record<string, unknown>;
        const items = json?.[key];
        if (!Array.isArray(items)) throw new MindbodyError(`Mindbody ${path} response has no "${key}" list`, "bad_response");
        out.push(...(items as T[]));
        const total = Number((json.PaginationResponse as { TotalResults?: unknown } | undefined)?.TotalResults);
        offset += items.length;
        if (items.length === 0 || items.length < pageSize || (Number.isFinite(total) && offset >= total)) return out;
      }
    },
  };
}

function backoff(attempt: number, retryAfter: string | null): number {
  const s = retryAfter ? Number(retryAfter) : NaN;
  if (Number.isFinite(s) && s >= 0) return Math.min(s * 1000, 30_000);
  return Math.min(500 * 2 ** (attempt - 1), 8_000);
}
