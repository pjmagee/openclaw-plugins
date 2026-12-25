/** Sonarr / Radarr: ports of bin/arr.sh, arr-find.sh and arr-remove.sh. */
import { bytes, formatBody, httpRequest, isOk, parseJson, type HttpResponse } from "./util.ts";

export type ArrApp = "sonarr" | "radarr";

export type ArrClient = {
  app: ArrApp;
  base: string;
  apiKey: string;
  signal?: AbortSignal;
};

/** arr.sh used curl --max-time 60; arr-find/arr-remove used 120 s. */
export const ARR_API_TIMEOUT_MS = 60_000;
export const ARR_LIBRARY_TIMEOUT_MS = 120_000;

export async function arrRequest(
  c: ArrClient,
  method: string,
  path: string,
  body?: string,
  timeoutMs = ARR_API_TIMEOUT_MS,
): Promise<HttpResponse> {
  const headers: Record<string, string> = { "X-Api-Key": c.apiKey, Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return httpRequest(c.base + path, { method, headers, body }, timeoutMs, c.signal);
}

/** Same shape arr.sh printed: a status line, then the (pretty) body. */
export function formatArrCall(app: ArrApp, method: string, path: string, res: HttpResponse): string {
  const body = formatBody(res.text);
  return `HTTP ${res.status} ${method} ${app} ${path}` + (body ? `\n${body}` : "");
}

// ---------------------------------------------------------------- arr-find

type ArrItem = {
  id?: number;
  title?: string;
  originalTitle?: string;
  sortTitle?: string;
  alternateTitles?: Array<{ title?: string } | string>;
  year?: number;
  monitored?: boolean;
  path?: string;
  tvdbId?: number;
  tmdbId?: number;
  hasFile?: boolean;
  sizeOnDisk?: number;
  statistics?: { episodeFileCount?: number; episodeCount?: number; sizeOnDisk?: number };
};

export function norm(s: unknown): string {
  return String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function titlesOf(item: ArrItem): string[] {
  const names: unknown[] = [item.title, item.originalTitle, item.sortTitle];
  if (Array.isArray(item.alternateTitles)) {
    for (const alt of item.alternateTitles) names.push(typeof alt === "string" ? alt : alt.title || alt);
  }
  return names.filter(Boolean).map(norm);
}

function row(app: ArrApp, item: ArrItem) {
  if (app === "sonarr") {
    const stats = item.statistics || {};
    const files = stats.episodeFileCount;
    const total = stats.episodeCount;
    return {
      files: files == null ? "unknown" : `${files}/${total ?? "?"}`,
      size: bytes(stats.sizeOnDisk),
      externalId: item.tvdbId,
    };
  }
  return { files: item.hasFile ? "yes" : "no", size: bytes(item.sizeOnDisk), externalId: item.tmdbId };
}

export function formatMatches(app: ArrApp, items: ArrItem[]): string {
  const limit = 15;
  const shown = items.slice(0, limit);
  const lines = [`MATCHES ${shown.length} of ${items.length} ${app}`];
  for (const item of shown) {
    const r = row(app, item);
    lines.push(
      `- id=${item.id} year=${item.year ?? "?"} title=${JSON.stringify(item.title)} ` +
        `monitored=${item.monitored} files=${r.files} size=${r.size} ` +
        `externalId=${r.externalId ?? "?"} path=${JSON.stringify(item.path)}`,
    );
  }
  if (items.length > limit) lines.push("narrow the title; more matches were omitted");
  return lines.join("\n");
}

function sortMatches(items: Iterable<ArrItem>): ArrItem[] {
  return [...items].sort((a, b) => {
    const yearDelta = (a.year || 0) - (b.year || 0);
    if (yearDelta) return yearDelta;
    return String(a.title || "").localeCompare(String(b.title || ""));
  });
}

/** Title search: optional trailing year ("Dune 2021"), substring match over all titles. */
export function matchByTitle(items: ArrItem[], query: string): ArrItem[] {
  const qn = norm(query);
  let year: number | null = null;
  let titleQuery = qn;
  const yearMatch = qn.match(/^(.*?)(?:\s)((?:19|20)\d{2})$/);
  if (yearMatch && yearMatch[1].trim()) {
    titleQuery = yearMatch[1].trim();
    year = Number(yearMatch[2]);
  }
  const found = new Map<number, ArrItem>();
  for (const item of items) {
    if (year != null && item.year !== year) continue;
    if (typeof item.id !== "number") continue;
    if (titlesOf(item).some((t) => t.includes(titleQuery))) found.set(item.id, item);
  }
  return sortMatches(found.values());
}

export class ArrError extends Error {}

export async function arrGetJson(c: ArrClient, path: string): Promise<unknown> {
  const res = await arrRequest(c, "GET", path, undefined, ARR_LIBRARY_TIMEOUT_MS);
  const body = parseJson(res.text);
  if (!isOk(res.status)) {
    const msg = body && typeof body === "object" && "message" in body ? (body as { message: unknown }).message : res.status;
    throw new ArrError(`HTTP ${res.status} GET ${path} (${msg})`);
  }
  return body;
}

/** Find a movie/series already in the library. Read-only, never deletes. */
export async function arrFind(c: ArrClient, query: string): Promise<string> {
  const q = query.trim();
  const qn = norm(q);
  const numeric = /^[0-9]+$/.test(q);
  if (!numeric && qn.replace(/ /g, "").length < 2) throw new ArrError("query too short");

  const itemPath = c.app === "sonarr" ? "/api/v3/series" : "/api/v3/movie";
  const externalName = c.app === "sonarr" ? "tvdbId" : "tmdbId";
  const found = new Map<number, ArrItem>();
  const add = (item: unknown) => {
    const i = item as ArrItem;
    if (i && typeof i.id === "number") found.set(i.id, i);
  };

  if (numeric) {
    // A number may be the library id or the TVDB/TMDB id; try both, then titles.
    const byId = await arrRequest(c, "GET", `${itemPath}/${q}`, undefined, ARR_LIBRARY_TIMEOUT_MS);
    if (byId.status === 200) add(parseJson(byId.text));
    else if (byId.status !== 404) throw new ArrError(`HTTP ${byId.status} GET ${itemPath}/${q}`);
    const external = await arrGetJson(c, `${itemPath}?${externalName}=${q}`);
    if (Array.isArray(external)) external.forEach(add);
    if (found.size === 0) {
      const all = await arrGetJson(c, itemPath);
      if (!Array.isArray(all)) throw new ArrError("library response was not a list");
      for (const item of all as ArrItem[]) {
        if (titlesOf(item).some((t) => t.includes(qn))) add(item);
      }
    }
    return formatMatches(c.app, sortMatches(found.values()));
  }

  const all = await arrGetJson(c, itemPath);
  if (!Array.isArray(all)) throw new ArrError("library response was not a list");
  return formatMatches(c.app, matchByTitle(all as ArrItem[], q));
}

// ---------------------------------------------------------------- arr-remove

export type RemoveOptions = { id: number; deleteFiles: boolean; exclude: boolean };

export function removePaths(app: ArrApp, o: RemoveOptions) {
  const item = app === "sonarr" ? `/api/v3/series/${o.id}` : `/api/v3/movie/${o.id}`;
  const excludeName = app === "sonarr" ? "addImportListExclusion" : "addImportExclusion";
  return { item, del: `${item}?deleteFiles=${o.deleteFiles}&${excludeName}=${o.exclude}` };
}

function describe(app: ArrApp, item: ArrItem) {
  if (app === "sonarr") {
    const stats = item.statistics || {};
    const files = stats.episodeFileCount;
    const total = stats.episodeCount;
    return {
      files: files == null ? "unknown" : `${files}/${total ?? "?"} episode files`,
      size: bytes(stats.sizeOnDisk),
    };
  }
  return { files: item.hasFile ? "movie file present" : "no movie file", size: bytes(item.sizeOnDisk) };
}

export type PreviewResult = { found: boolean; text: string };

/** GET the record and describe what a delete would do. Sends nothing destructive. */
export async function arrRemovePreview(c: ArrClient, o: RemoveOptions): Promise<PreviewResult> {
  const p = removePaths(c.app, o);
  const current = await arrRequest(c, "GET", p.item, undefined, ARR_LIBRARY_TIMEOUT_MS);
  if (current.status === 404) return { found: false, text: `NOT FOUND ${c.app} ${p.item}\nDELETE not sent` };
  const body = parseJson(current.text) as ArrItem | null | undefined;
  if (!isOk(current.status) || !body) throw new ArrError(`HTTP ${current.status} GET ${p.item}`);
  const info = describe(c.app, body);
  return {
    found: true,
    text:
      `PREVIEW ${c.app} id=${body.id} year=${body.year ?? "?"} ` +
      `title=${JSON.stringify(body.title)} files=${info.files} size=${info.size} ` +
      `path=${JSON.stringify(body.path)}\n` +
      `would DELETE ${p.del} deleteFiles=${o.deleteFiles} exclude=${o.exclude}`,
  };
}

/** Send the DELETE, then verify the record is gone (GET must return 404). */
export async function arrRemoveExecute(c: ArrClient, o: RemoveOptions): Promise<{ ok: boolean; text: string }> {
  const p = removePaths(c.app, o);
  const removed = await arrRequest(c, "DELETE", p.del, undefined, ARR_LIBRARY_TIMEOUT_MS);
  const lines = [`HTTP ${removed.status} DELETE ${p.del}`];
  if (!isOk(removed.status)) {
    lines.push("NOT DELETED");
    return { ok: false, text: lines.join("\n") };
  }
  const after = await arrRequest(c, "GET", p.item, undefined, ARR_LIBRARY_TIMEOUT_MS);
  if (after.status !== 404) {
    lines.push(`verify GET HTTP ${after.status} — record still present`);
    return { ok: false, text: lines.join("\n") };
  }
  lines.push("DELETED", `verify GET HTTP 404 ${p.item}`);
  return { ok: true, text: lines.join("\n") };
}
