/**
 * HTTP client for the companion manager.
 *
 * The manager is loopback-only and authenticates every route except
 * GET /health with a bearer token. This client never logs that token and
 * strips it from any error text or JSON it returns.
 *
 * Follow routes are landing in the manager in parallel with this plugin.
 * A 404 that is not "unknown companion" means the route is not there yet,
 * and the client falls back to POST /companions/:name/command.
 */

export type ErrorKind = "unreachable" | "unknown" | "auth" | "http" | "cancelled" | "timeout" | "config";

export class ManagerClientError extends Error {
  readonly kind: ErrorKind;

  constructor(message: string, kind: ErrorKind) {
    super(message);
    this.name = "ManagerClientError";
    this.kind = kind;
  }
}

export interface CompanionClientOptions {
  baseUrl: string;
  token: string;
  timeoutMs: number;
  /** Aborted when the agent run is cancelled. */
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface FollowOneResult {
  name: string;
  via: "endpoint" | "command" | "error";
  body?: unknown;
  error?: string;
}

export interface PartyResult {
  via: "endpoint" | "fallback";
  body?: unknown;
  results?: FollowOneResult[];
}

interface HttpResult {
  status: number;
  json: unknown;
}

const COMMAND_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export class CompanionClient {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly #token: string;
  readonly #signal: AbortSignal | undefined;
  readonly #fetch: typeof fetch;

  constructor(options: CompanionClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs;
    this.#token = options.token;
    this.#signal = options.signal;
    this.#fetch = options.fetchImpl ?? fetch;
  }

  list(): Promise<unknown> {
    return this.send("GET", "/companions");
  }

  get(name: string): Promise<unknown> {
    return this.send("GET", `/companions/${encodeURIComponent(name)}`, undefined, name);
  }

  start(name: string): Promise<unknown> {
    return this.send("POST", `/companions/${encodeURIComponent(name)}/start`, {}, name);
  }

  startAll(): Promise<unknown> {
    return this.send("POST", "/companions/start", {});
  }

  stop(name: string): Promise<unknown> {
    return this.send("POST", `/companions/${encodeURIComponent(name)}/stop`, {}, name);
  }

  stopAll(): Promise<unknown> {
    return this.send("POST", "/companions/stop", {});
  }

  setProfile(name: string, profile: string, options?: Record<string, unknown>): Promise<unknown> {
    const body: Record<string, unknown> = { profile };
    if (options) body.options = options;
    return this.send("POST", `/companions/${encodeURIComponent(name)}/profile`, body, name);
  }

  setLeader(name: string, leader: string): Promise<unknown> {
    return this.send("POST", `/companions/${encodeURIComponent(name)}/leader`, { name: leader }, name);
  }

  command(name: string, body: Record<string, unknown>): Promise<unknown> {
    const cmd = body.cmd;
    if (typeof cmd !== "string" || !COMMAND_NAME.test(cmd)) {
      throw new ManagerClientError("cmd must be a command name (letters, digits, underscore)", "http");
    }
    if (cmd === "logout") {
      throw new ManagerClientError("use stop to log a companion out", "http");
    }
    return this.send("POST", `/companions/${encodeURIComponent(name)}/command`, body, name);
  }

  /**
   * POST /companions/:name/follow. On a missing route, send
   * {"cmd":"follow","target":leader} through the command endpoint.
   */
  async follow(name: string, leader: string): Promise<FollowOneResult> {
    const res = await this.request("POST", `/companions/${encodeURIComponent(name)}/follow`, { target: leader });
    if (isUnknownCompanion(res)) throw unknownCompanion(name);
    if (isMissingRoute(res)) {
      const body = await this.command(name, { cmd: "follow", target: leader });
      return { name, via: "command", body };
    }
    return { name, via: "endpoint", body: this.unwrap(res, name) };
  }

  /** POST /companions/:name/stop-follow, or {"cmd":"stop"} when that route is missing. */
  async stopFollow(name: string): Promise<FollowOneResult> {
    const res = await this.request("POST", `/companions/${encodeURIComponent(name)}/stop-follow`, {});
    if (isUnknownCompanion(res)) throw unknownCompanion(name);
    if (isMissingRoute(res)) {
      const body = await this.command(name, { cmd: "stop" });
      return { name, via: "command", body };
    }
    return { name, via: "endpoint", body: this.unwrap(res, name) };
  }

  /** POST /companions/party/follow. A missing route follows each companion. */
  async partyFollow(leader: string): Promise<PartyResult> {
    const res = await this.request("POST", "/companions/party/follow", { target: leader });
    if (!isMissingRoute(res)) return { via: "endpoint", body: this.unwrap(res) };
    return { via: "fallback", results: await this.eachCompanion((name) => this.follow(name, leader)) };
  }

  /** POST /companions/party/stop. A missing route stop-follows each companion. */
  async partyStop(): Promise<PartyResult> {
    const res = await this.request("POST", "/companions/party/stop", {});
    if (!isMissingRoute(res)) return { via: "endpoint", body: this.unwrap(res) };
    return { via: "fallback", results: await this.eachCompanion((name) => this.stopFollow(name)) };
  }

  private async eachCompanion(fn: (name: string) => Promise<FollowOneResult>): Promise<FollowOneResult[]> {
    const listed = await this.list();
    const names = companionNames(listed);
    const results: FollowOneResult[] = [];
    for (const name of names) {
      try {
        results.push(await fn(name));
      } catch (err) {
        // The manager is one process. A dead connection or a bad token will
        // fail every remaining name the same way, so stop. One character
        // being offline or unknown should not cancel the rest of the party.
        if (
          err instanceof ManagerClientError &&
          (err.kind === "unreachable" || err.kind === "timeout" || err.kind === "auth" || err.kind === "cancelled")
        ) {
          throw err;
        }
        const message = err instanceof Error ? err.message : String(err);
        results.push({ name, via: "error", error: message });
      }
    }
    return results;
  }

  private async send(method: string, path: string, body?: unknown, companion?: string): Promise<unknown> {
    const res = await this.request(method, path, body);
    return this.unwrap(res, companion);
  }

  private async request(method: string, path: string, body?: unknown): Promise<HttpResult> {
    const token = this.#token;
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = this.#signal;
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await this.#fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: combined,
      });
    } catch (err) {
      throw this.transportError(err);
    }
    const text = await res.text();
    let json: unknown = null;
    if (text.trim()) {
      try {
        json = JSON.parse(text) as unknown;
      } catch {
        json = { error: text.slice(0, 300) };
      }
    }
    return { status: res.status, json: redactValue(json, token) };
  }

  private transportError(err: unknown): ManagerClientError {
    if (this.#signal?.aborted) return new ManagerClientError("the run was cancelled", "cancelled");
    const name = err instanceof Error ? err.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      return new ManagerClientError(
        `companion manager at ${displayBase(this.baseUrl)} did not respond within ${this.timeoutMs}ms`,
        "timeout",
      );
    }
    const message = err instanceof Error ? err.message : String(err);
    return new ManagerClientError(
      `cannot reach the companion manager at ${displayBase(this.baseUrl)} (${redactText(message, this.#token)})`,
      "unreachable",
    );
  }

  private unwrap(res: HttpResult, companion?: string): unknown {
    if (res.status >= 200 && res.status < 300) return res.json;
    if (res.status === 404 && companion && isUnknownCompanion(res)) throw unknownCompanion(companion);
    if (res.status === 401 || res.status === 403) {
      throw new ManagerClientError("companion manager rejected the bearer token", "auth");
    }
    const message = errorMessage(res.json);
    throw new ManagerClientError(
      message
        ? `companion manager returned HTTP ${res.status}: ${redactText(message, this.#token)}`
        : `companion manager returned HTTP ${res.status}`,
      "http",
    );
  }
}

export function displayBase(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return "(invalid baseUrl)";
  }
}

export function redactText(text: string, token: string): string {
  if (!token) return text;
  return text.split(token).join("[redacted]");
}

function redactValue(value: unknown, token: string): unknown {
  if (!token) return value;
  if (typeof value === "string") return redactText(value, token);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, token));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = redactValue(item, token);
    return out;
  }
  return value;
}

function errorMessage(json: unknown): string {
  if (json && typeof json === "object" && "error" in json) {
    const error = (json as { error?: unknown }).error;
    if (typeof error === "string" && error.trim()) return error.trim().slice(0, 300);
  }
  return "";
}

function isUnknownCompanion(res: HttpResult): boolean {
  return res.status === 404 && /unknown companion/i.test(errorMessage(res.json));
}

/** A 404 that is the router's "not found", not a lookup miss for a character. */
function isMissingRoute(res: HttpResult): boolean {
  return res.status === 404 && !isUnknownCompanion(res);
}

function unknownCompanion(name: string): ManagerClientError {
  return new ManagerClientError(`unknown companion ${name}`, "unknown");
}

function companionNames(payload: unknown): string[] {
  if (!payload || typeof payload !== "object" || !("companions" in payload)) {
    throw new ManagerClientError("companion manager list response has no companions array", "http");
  }
  const companions = (payload as { companions?: unknown }).companions;
  if (!Array.isArray(companions)) {
    throw new ManagerClientError("companion manager list response has no companions array", "http");
  }
  const names: string[] = [];
  for (const item of companions) {
    if (item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string") {
      const name = (item as { name: string }).name.trim();
      if (name) names.push(name);
    }
  }
  return names;
}
