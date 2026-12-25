/** Shared helpers: text results, HTTP, output limits and secret scrubbing. */

export function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export type HttpResponse = { status: number; text: string };

/** fetch with a timeout, combined with the run's abort signal. Never throws on HTTP status. */
export async function httpRequest(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<HttpResponse> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const res = await fetch(url, {
    ...init,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  return { status: res.status, text: await res.text() };
}

export function parseJson(text: string): unknown {
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function isOk(status: number): boolean {
  return status >= 200 && status < 300;
}

/**
 * The helper scripts printed a pretty JSON body capped at 120000 characters, or
 * the raw body capped at 20000 when it was not JSON. Kept identical.
 */
export function formatBody(text: string): string {
  if (!text.trim()) return "";
  const parsed = parseJson(text);
  if (parsed === undefined) return text.slice(0, 20000);
  return JSON.stringify(redactSecretFields(parsed), null, 2).slice(0, 120000);
}

const SECRET_KEY = /(api[-_]?key|password|passwordconfirmation|passwd|secret|token)$/i;

/**
 * Masks credential-looking fields in API responses before they reach the model:
 * plain keys (`apiKey`, `password`, `*Token`) and the *arr settings shape
 * `{ name: "apiKey", value: "…" }`. Sonarr's /config/host, indexer and
 * download-client settings would otherwise hand the agent other services'
 * credentials.
 */
export function redactSecretFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecretFields);
  if (!value || typeof value !== "object") return value;
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const namedSecret = typeof obj.name === "string" && SECRET_KEY.test(obj.name);
  for (const [k, v] of Object.entries(obj)) {
    if (SECRET_KEY.test(k) && (typeof v === "string" || typeof v === "number") && v !== "") {
      out[k] = "[redacted]";
    } else if (namedSecret && k === "value" && v !== null && v !== undefined && v !== "") {
      out[k] = "[redacted]";
    } else {
      out[k] = redactSecretFields(v);
    }
  }
  return out;
}

/** Last line of defence: no configured secret value ever appears in tool output. */
export function scrub(text: string, secrets: Iterable<string>): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join("[redacted]");
  }
  return out;
}

export function bytes(n: unknown): string {
  if (typeof n !== "number" || !Number.isFinite(n)) return "unknown";
  return `${n} (${(n / 1024 / 1024 / 1024).toFixed(2)} GiB)`;
}

export function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

const CONTROL_OR_DEL = /[\u0000-\u001f\u007f]/;

export type NormalizedPath = { ok: true; path: string } | { ok: false; error: string };

/**
 * Accept an agent-supplied API path. Query values may contain spaces
 * (`?term=Harry Potter`); those are percent-encoded before the request.
 * The path before `?` still cannot contain whitespace, `..`, `\\`, `#` or
 * control characters, so the old `/api/` prefix check stays a real guard.
 */
export function normalizeToolPath(
  raw: unknown,
  opts: { prefix: string; rejectDoubleSlash?: boolean; error: string },
): NormalizedPath {
  const path = typeof raw === "string" ? raw.trim() : "";
  if (!path.startsWith(opts.prefix) || (opts.rejectDoubleSlash && path.startsWith("//"))) {
    return { ok: false, error: opts.error };
  }
  if (path.includes("..") || path.includes("\\") || path.includes("#") || CONTROL_OR_DEL.test(path)) {
    return { ok: false, error: opts.error };
  }
  const q = path.indexOf("?");
  const pathname = q === -1 ? path : path.slice(0, q);
  if (/\s/.test(pathname)) return { ok: false, error: opts.error };
  return { ok: true, path: encodeToolPath(path) };
}

const URL_SAFE = /[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=]/;

/** Encode illegal URL characters without turning an existing `%20` into `%2520`. */
function encodeToolPath(path: string): string {
  return path.replace(/%[0-9A-Fa-f]{2}|./gs, (chunk) => {
    if (chunk.length === 3 || URL_SAFE.test(chunk)) return chunk;
    return encodeURIComponent(chunk);
  });
}
