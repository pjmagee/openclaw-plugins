/** UI-style Sonarr/Radarr actions: lookup, add, search missing, change profile/monitor. */
import {
  ArrError,
  arrGetJson,
  arrRequest,
  ARR_LIBRARY_TIMEOUT_MS,
  formatMatches,
  matchByTitle,
  norm,
  type ArrApp,
  type ArrClient,
} from "./arr.ts";
import { isOk, parseJson } from "./util.ts";

type Rec = Record<string, unknown>;

type LookupItem = Rec & {
  id?: number | null;
  title?: string;
  year?: number;
  tvdbId?: number;
  tmdbId?: number;
  overview?: string;
  network?: string;
  studio?: string;
  status?: string;
  seriesType?: string;
  languageProfileId?: number;
};

type Profile = { id: number; name: string };
type Root = { id?: number; path: string };

export type AddOptions = {
  query?: string;
  externalId?: number;
  qualityProfile?: string;
  rootFolderPath?: string;
  monitored?: boolean;
  search?: boolean;
};

export type UpdateOptions = {
  id: number;
  qualityProfile?: string;
  monitored?: boolean;
};

export type SearchOptions = {
  id: number;
  season?: number;
};

export type SearchStart = {
  started: string;
  commandId: number | null;
  title: string;
  status: string;
};

export type SearchFollowup = {
  foregroundMs: number;
  pollMs: number;
  maxMs: number;
};

const DONE_COMMAND = new Set(["completed", "complete", "failed", "aborted", "cancelled", "canceled"]);

function asList(body: unknown, what: string): Rec[] {
  if (!Array.isArray(body)) throw new ArrError(`${what} response was not a list`);
  return body as Rec[];
}

function itemPath(app: ArrApp): string {
  return app === "sonarr" ? "/api/v3/series" : "/api/v3/movie";
}

function lookupPath(app: ArrApp, term: string): string {
  const base = app === "sonarr" ? "/api/v3/series/lookup" : "/api/v3/movie/lookup";
  return `${base}?term=${encodeURIComponent(term)}`;
}

function externalKey(app: ArrApp): "tvdbId" | "tmdbId" {
  return app === "sonarr" ? "tvdbId" : "tmdbId";
}

function lookupTerm(app: ArrApp, query: string | undefined, externalId: number | undefined): string {
  if (typeof externalId === "number" && Number.isInteger(externalId) && externalId > 0) {
    return app === "sonarr" ? `tvdb:${externalId}` : `tmdb:${externalId}`;
  }
  const q = (query ?? "").trim();
  if (!q) throw new ArrError("query or externalId is required");
  return q;
}

function inLibrary(item: LookupItem): number | null {
  return typeof item.id === "number" && item.id > 0 ? item.id : null;
}

function titlesOf(item: LookupItem): string[] {
  return [item.title, item.originalTitle, item.sortTitle]
    .concat(
      Array.isArray(item.alternateTitles)
        ? item.alternateTitles.map((alt) => (typeof alt === "string" ? alt : (alt as Rec)?.title))
        : [],
    )
    .filter(Boolean)
    .map(norm);
}

function splitYear(query: string): { title: string; year: number | null } {
  const qn = norm(query);
  const m = qn.match(/^(.*?)(?:\s)((?:19|20)\d{2})$/);
  if (m && m[1].trim()) return { title: m[1].trim(), year: Number(m[2]) };
  return { title: qn, year: null };
}

/** Pick one lookup hit the way a person would: exact id, then a unique title, otherwise ask. */
export function chooseLookup(
  items: LookupItem[],
  query: string | undefined,
  externalId: number | undefined,
  app: ArrApp,
): { match?: LookupItem; choices: LookupItem[] } {
  if (typeof externalId === "number") {
    const key = externalKey(app);
    const hit = items.find((i) => i[key] === externalId);
    return hit ? { match: hit, choices: items } : { choices: items };
  }
  const { title, year } = splitYear(query ?? "");
  const pool = year == null ? items : items.filter((i) => i.year === year);
  const exact = pool.filter((i) => titlesOf(i).some((t) => t === title));
  if (exact.length === 1) return { match: exact[0], choices: pool };
  if (exact.length > 1) return { choices: exact };
  if (pool.length === 1) return { match: pool[0], choices: pool };
  return { choices: pool.length ? pool : items };
}

function profileLine(profiles: Profile[], libraryDefault: Profile | null): string {
  const bits = profiles.map((p) => `${p.id}=${p.name}${libraryDefault && p.id === libraryDefault.id ? " (library default)" : ""}`);
  return `qualityProfiles: ${bits.join(", ") || "none"}`;
}

function formatLookup(app: ArrApp, query: string, items: LookupItem[], profiles: Profile[], roots: Root[], libraryDefault: Profile | null): string {
  const key = externalKey(app);
  const shown = items.slice(0, 15);
  const lines = [`LOOKUP ${shown.length} of ${items.length} ${app} query=${JSON.stringify(query)}`];
  for (const item of shown) {
    const lib = inLibrary(item);
    lines.push(
      `- ${key}=${item[key] ?? "?"} year=${item.year ?? "?"} title=${JSON.stringify(item.title)} ` +
        `inLibrary=${lib ?? "no"} status=${item.status ?? "?"} ` +
        `${app === "sonarr" ? `network=${JSON.stringify(item.network ?? "")}` : `studio=${JSON.stringify(item.studio ?? "")}`}`,
    );
  }
  if (items.length > 15) lines.push("narrow the title; more matches were omitted");
  lines.push(profileLine(profiles, libraryDefault));
  lines.push(`rootFolders: ${roots.map((r) => r.path).join(", ") || "none"}`);
  return lines.join("\n");
}

async function loadProfiles(c: ArrClient): Promise<Profile[]> {
  return asList(await arrGetJson(c, "/api/v3/qualityprofile"), "qualityprofile")
    .filter((p) => typeof p.id === "number" && typeof p.name === "string")
    .map((p) => ({ id: p.id as number, name: p.name as string }));
}

async function loadRoots(c: ArrClient): Promise<Root[]> {
  return asList(await arrGetJson(c, "/api/v3/rootfolder"), "rootfolder")
    .filter((r) => typeof r.path === "string" && r.path)
    .map((r) => ({ id: typeof r.id === "number" ? r.id : undefined, path: r.path as string }));
}

async function libraryDefaultProfile(c: ArrClient, profiles: Profile[]): Promise<Profile | null> {
  if (profiles.length === 0) return null;
  const library = asList(await arrGetJson(c, itemPath(c.app)), "library");
  const counts = new Map<number, number>();
  for (const item of library) {
    if (typeof item.qualityProfileId === "number") {
      counts.set(item.qualityProfileId, (counts.get(item.qualityProfileId) ?? 0) + 1);
    }
  }
  let best: Profile | null = null;
  let bestN = -1;
  for (const p of profiles) {
    const n = counts.get(p.id) ?? 0;
    if (n > bestN) {
      best = p;
      bestN = n;
    }
  }
  return bestN > 0 ? best : profiles[0];
}

export function resolveProfile(profiles: Profile[], requested: string | undefined, fallback: Profile | null): Profile {
  if (!requested || !requested.trim()) {
    if (!fallback) throw new ArrError("no quality profile is configured");
    return fallback;
  }
  const raw = requested.trim();
  if (/^[0-9]+$/.test(raw)) {
    const id = Number(raw);
    const hit = profiles.find((p) => p.id === id);
    if (!hit) throw new ArrError(`quality profile id ${id} does not exist`);
    return hit;
  }
  const n = norm(raw);
  const exact = profiles.filter((p) => norm(p.name) === n);
  if (exact.length === 1) return exact[0];
  const partial = profiles.filter((p) => norm(p.name).includes(n));
  if (partial.length === 1) return partial[0];
  throw new ArrError(
    `quality profile ${JSON.stringify(requested)} is not unique. Use one of: ${profiles.map((p) => p.name).join(", ")}`,
  );
}

export function resolveRoot(roots: Root[], requested: string | undefined): Root {
  if (roots.length === 0) throw new ArrError("no root folder is configured");
  if (!requested || !requested.trim()) {
    if (roots.length === 1) return roots[0];
    throw new ArrError(`several root folders exist; pass rootFolderPath as one of: ${roots.map((r) => r.path).join(", ")}`);
  }
  const want = requested.trim().replace(/\/+$/, "");
  const hit = roots.find((r) => r.path.replace(/\/+$/, "") === want);
  if (!hit) throw new ArrError(`root folder ${JSON.stringify(requested)} does not exist`);
  return hit;
}

async function lookupItems(c: ArrClient, term: string): Promise<LookupItem[]> {
  return asList(await arrGetJson(c, lookupPath(c.app, term)), "lookup") as LookupItem[];
}

export async function arrLookup(c: ArrClient, query: string, externalId?: number): Promise<string> {
  const term = lookupTerm(c.app, query, externalId);
  const [items, profiles, roots] = await Promise.all([lookupItems(c, term), loadProfiles(c), loadRoots(c)]);
  const fallback = await libraryDefaultProfile(c, profiles);
  return formatLookup(c.app, term, items, profiles, roots, fallback);
}

function addPayload(
  app: ArrApp,
  item: LookupItem,
  profile: Profile,
  root: Root,
  monitored: boolean,
  search: boolean,
): Rec {
  const body: Rec = { ...item };
  delete body.id;
  body.qualityProfileId = profile.id;
  body.rootFolderPath = root.path;
  body.monitored = monitored;
  if (app === "sonarr") {
    body.seasonFolder = item.seasonFolder !== false;
    body.seriesType = typeof item.seriesType === "string" ? item.seriesType : "standard";
    if (typeof item.languageProfileId === "number") body.languageProfileId = item.languageProfileId;
    body.addOptions = {
      monitor: monitored ? "all" : "none",
      searchForMissingEpisodes: search && monitored,
      searchForCutoffUnmetEpisodes: false,
    };
  } else {
    body.minimumAvailability = "released";
    body.addOptions = { searchForMovie: search && monitored };
  }
  return body;
}

export async function arrAdd(c: ArrClient, o: AddOptions): Promise<string> {
  const term = lookupTerm(c.app, o.query, o.externalId);
  const items = await lookupItems(c, term);
  if (items.length === 0) return `NOT ADDED — no ${c.app} lookup matches for ${JSON.stringify(term)}`;
  const profiles = await loadProfiles(c);
  const roots = await loadRoots(c);
  const fallback = await libraryDefaultProfile(c, profiles);
  const picked = chooseLookup(items, o.query, o.externalId, c.app);
  if (!picked.match) {
    return [
      formatLookup(c.app, term, picked.choices, profiles, roots, fallback),
      `NOT ADDED — several titles match. Call again with ${externalKey(c.app)}.`,
    ].join("\n");
  }
  const already = inLibrary(picked.match);
  if (already) {
    return `ALREADY IN LIBRARY ${c.app} id=${already} title=${JSON.stringify(picked.match.title)} year=${picked.match.year ?? "?"}`;
  }
  const profile = resolveProfile(profiles, o.qualityProfile, fallback);
  const root = resolveRoot(roots, o.rootFolderPath);
  const monitored = o.monitored !== false;
  const search = o.search !== false;
  const payload = addPayload(c.app, picked.match, profile, root, monitored, search);
  const res = await arrRequest(c, "POST", itemPath(c.app), JSON.stringify(payload), ARR_LIBRARY_TIMEOUT_MS);
  const body = parseJson(res.text) as LookupItem | null | undefined;
  if (!isOk(res.status) || !body) {
    const msg = body && typeof body === "object" && "message" in body ? body.message : res.text.slice(0, 500);
    throw new ArrError(`HTTP ${res.status} POST ${itemPath(c.app)} (${msg})`);
  }
  return [
    `ADDED ${c.app} id=${body.id} year=${body.year ?? picked.match.year ?? "?"} title=${JSON.stringify(body.title ?? picked.match.title)}`,
    `quality=${JSON.stringify(profile.name)} root=${JSON.stringify(root.path)} monitored=${monitored} search=${search && monitored}`,
    `path=${JSON.stringify(body.path ?? "")}`,
  ].join("\n");
}

export async function arrSearch(c: ArrClient, o: SearchOptions): Promise<string> {
  return (await startArrSearch(c, o)).started;
}

export async function startArrSearch(c: ArrClient, o: SearchOptions): Promise<SearchStart> {
  const current = await arrRequest(c, "GET", `${itemPath(c.app)}/${o.id}`, undefined, ARR_LIBRARY_TIMEOUT_MS);
  if (current.status === 404) {
    return {
      started: `NOT SEARCHED — ${c.app} id=${o.id} is not in the library`,
      commandId: null,
      title: "",
      status: "missing",
    };
  }
  const item = parseJson(current.text) as LookupItem | null | undefined;
  if (!isOk(current.status) || !item) throw new ArrError(`HTTP ${current.status} GET ${itemPath(c.app)}/${o.id}`);

  let command: Rec;
  if (c.app === "sonarr") {
    command =
      typeof o.season === "number"
        ? { name: "SeasonSearch", seriesId: o.id, seasonNumber: o.season }
        : { name: "SeriesSearch", seriesId: o.id };
  } else {
    if (typeof o.season === "number") throw new ArrError("season is only for sonarr");
    command = { name: "MoviesSearch", movieIds: [o.id] };
  }
  const res = await arrRequest(c, "POST", "/api/v3/command", JSON.stringify(command), ARR_LIBRARY_TIMEOUT_MS);
  const body = parseJson(res.text) as Rec | null | undefined;
  if (!isOk(res.status) || !body) {
    const msg = body && typeof body === "object" && "message" in body ? body.message : res.text.slice(0, 500);
    throw new ArrError(`HTTP ${res.status} POST /api/v3/command (${msg})`);
  }
  const commandId = typeof body.id === "number" ? body.id : null;
  const status = typeof body.status === "string" ? body.status : "?";
  return {
    started: [
      `SEARCH ${c.app} id=${o.id} title=${JSON.stringify(item.title)} command=${JSON.stringify(command.name)}`,
      typeof o.season === "number" ? `season=${o.season}` : "",
      `commandId=${commandId ?? "?"} status=${status}`,
    ]
      .filter(Boolean)
      .join("\n"),
    commandId,
    title: typeof item.title === "string" ? item.title : "",
    status,
  };
}

export function commandDone(status: string | undefined): boolean {
  return DONE_COMMAND.has((status ?? "").trim().toLowerCase());
}

export async function readArrCommand(c: ArrClient, commandId: number): Promise<Rec> {
  const res = await arrRequest(c, "GET", `/api/v3/command/${commandId}`, undefined, ARR_LIBRARY_TIMEOUT_MS);
  const body = parseJson(res.text) as Rec | null | undefined;
  if (!isOk(res.status) || !body) {
    const msg = body && typeof body === "object" && "message" in body ? body.message : res.text.slice(0, 500);
    throw new ArrError(`HTTP ${res.status} GET /api/v3/command/${commandId} (${msg})`);
  }
  return body;
}

export async function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function waitForArrCommand(
  c: ArrClient,
  commandId: number,
  timeoutMs: number,
  pollMs: number,
): Promise<Rec> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let last = await readArrCommand(c, commandId);
  while (!commandDone(typeof last.status === "string" ? last.status : undefined) && Date.now() < deadline) {
    await sleepMs(pollMs, c.signal);
    last = await readArrCommand(c, commandId);
  }
  return last;
}

export async function searchSnapshot(c: ArrClient, title: string, command: Rec, id?: number): Promise<string> {
  const status = typeof command.status === "string" ? command.status : "?";
  const result = typeof command.result === "string" ? command.result : "";
  const message = typeof command.message === "string" ? command.message : "";
  const lines = [
    `SEARCH DONE ${c.app} commandId=${command.id ?? "?"} status=${status}` +
      (result ? ` result=${JSON.stringify(result)}` : "") +
      (message ? ` message=${JSON.stringify(message)}` : ""),
  ];
  try {
    lines.push(await arrWanted(c, title || undefined, id));
  } catch (e) {
    lines.push(`WANTED error: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    lines.push(summarizeQueue(c.app, await arrGetJson(c, queuePath(c.app)), id));
  } catch (e) {
    lines.push(`QUEUE error: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    if (typeof id === "number") lines.push(await arrHistory(c, id));
  } catch (e) {
    lines.push(`HISTORY error: ${e instanceof Error ? e.message : String(e)}`);
  }
  return lines.join("\n");
}

export async function arrUpdate(c: ArrClient, o: UpdateOptions): Promise<string> {
  if (o.qualityProfile === undefined && o.monitored === undefined) {
    const current = await arrRequest(c, "GET", `${itemPath(c.app)}/${o.id}`, undefined, ARR_LIBRARY_TIMEOUT_MS);
    if (current.status === 404) return `NOT FOUND ${c.app} id=${o.id}`;
    const item = parseJson(current.text) as Rec | null | undefined;
    if (!isOk(current.status) || !item) throw new ArrError(`HTTP ${current.status} GET ${itemPath(c.app)}/${o.id}`);
    const profiles = await loadProfiles(c);
    const profile = profiles.find((p) => p.id === item.qualityProfileId);
    return [
      `CURRENT ${c.app} id=${item.id} title=${JSON.stringify(item.title)} year=${item.year ?? "?"}`,
      `quality=${JSON.stringify(profile?.name ?? item.qualityProfileId)} monitored=${item.monitored}`,
      profileLine(profiles, await libraryDefaultProfile(c, profiles)),
    ].join("\n");
  }

  const current = await arrRequest(c, "GET", `${itemPath(c.app)}/${o.id}`, undefined, ARR_LIBRARY_TIMEOUT_MS);
  if (current.status === 404) return `NOT UPDATED — ${c.app} id=${o.id} is not in the library`;
  const item = parseJson(current.text) as Rec | null | undefined;
  if (!isOk(current.status) || !item) throw new ArrError(`HTTP ${current.status} GET ${itemPath(c.app)}/${o.id}`);

  const profiles = await loadProfiles(c);
  if (o.qualityProfile !== undefined) {
    item.qualityProfileId = resolveProfile(profiles, o.qualityProfile, null).id;
  }
  if (typeof o.monitored === "boolean") item.monitored = o.monitored;

  const res = await arrRequest(c, "PUT", `${itemPath(c.app)}/${o.id}`, JSON.stringify(item), ARR_LIBRARY_TIMEOUT_MS);
  const body = parseJson(res.text) as Rec | null | undefined;
  if (!isOk(res.status) || !body) {
    const msg = body && typeof body === "object" && "message" in body ? body.message : res.text.slice(0, 500);
    throw new ArrError(`HTTP ${res.status} PUT ${itemPath(c.app)}/${o.id} (${msg})`);
  }
  const profile = profiles.find((p) => p.id === body.qualityProfileId);
  return [
    `UPDATED ${c.app} id=${body.id} title=${JSON.stringify(body.title)}`,
    `quality=${JSON.stringify(profile?.name ?? body.qualityProfileId)} monitored=${body.monitored}`,
  ].join("\n");
}

function queuePath(app: ArrApp): string {
  return app === "sonarr"
    ? "/api/v3/queue?page=1&pageSize=50&includeUnknownSeriesItems=true"
    : "/api/v3/queue?page=1&pageSize=50&includeUnknownMovieItems=true";
}

function wantedPath(app: ArrApp, page: number): string {
  return app === "sonarr"
    ? `/api/v3/wanted/missing?page=${page}&pageSize=50&sortKey=airDateUtc&sortDirection=descending&monitored=true&includeSeries=true`
    : `/api/v3/wanted/missing?page=${page}&pageSize=50&sortKey=title&sortDirection=ascending&monitored=true`;
}

async function wantedRecords(c: ArrClient): Promise<{ records: Rec[]; total: number }> {
  const records: Rec[] = [];
  let total = 0;
  for (let page = 1; page <= 8; page++) {
    const body = (await arrGetJson(c, wantedPath(c.app, page))) as Rec;
    const batch = Array.isArray(body.records) ? (body.records as Rec[]) : [];
    total = typeof body.totalRecords === "number" ? body.totalRecords : records.length + batch.length;
    records.push(...batch);
    if (batch.length === 0 || records.length >= total) break;
  }
  return { records, total };
}

function recordSeriesId(r: Rec): number | undefined {
  if (typeof r.seriesId === "number") return r.seriesId;
  const series = r.series && typeof r.series === "object" ? (r.series as Rec) : {};
  return typeof series.id === "number" ? series.id : undefined;
}

function wantedMatches(c: ArrClient, r: Rec, query: string, id?: number): boolean {
  if (typeof id === "number") {
    return c.app === "sonarr" ? recordSeriesId(r) === id : r.id === id;
  }
  const qn = norm(query);
  if (!qn) return true;
  const series = r.series && typeof r.series === "object" ? (r.series as Rec) : {};
  return [r.title, series.title, r.movieTitle].some((v) => norm(v).includes(qn));
}

function formatWanted(c: ArrClient, records: Rec[], total: number, query?: string, id?: number): string {
  const filtered = query || typeof id === "number" ? records.filter((r) => wantedMatches(c, r, query ?? "", id)) : records;
  const scope = typeof id === "number" ? ` id=${id}` : query ? ` query=${JSON.stringify(query)}` : "";
  const lines = [`WANTED ${filtered.length} matching${scope} of ${total} missing ${c.app}`];
  for (const r of filtered.slice(0, 30)) {
    if (c.app === "sonarr") {
      const series = r.series && typeof r.series === "object" ? (r.series as Rec) : {};
      lines.push(
        `- seriesId=${recordSeriesId(r) ?? "?"} episodeId=${r.id ?? "?"} ` +
          `title=${JSON.stringify(series.title ?? "")} S${r.seasonNumber ?? "?"}E${r.episodeNumber ?? "?"} ` +
          `${JSON.stringify(r.title ?? "")} air=${r.airDate ?? "?"}`,
      );
    } else {
      lines.push(
        `- id=${r.id ?? "?"} year=${r.year ?? "?"} title=${JSON.stringify(r.title)} hasFile=${r.hasFile} monitored=${r.monitored}`,
      );
    }
  }
  return lines.join("\n");
}

export async function arrWanted(c: ArrClient, query?: string, id?: number): Promise<string> {
  const { records, total } = await wantedRecords(c);
  return formatWanted(c, records, total, query, id);
}

function queueMessages(r: Rec): string[] {
  const groups = Array.isArray(r.statusMessages) ? r.statusMessages : [];
  const out: string[] = [];
  for (const group of groups) {
    if (!group || typeof group !== "object") continue;
    const messages = (group as Rec).messages;
    if (!Array.isArray(messages)) continue;
    for (const message of messages) if (typeof message === "string" && message.trim()) out.push(message.trim());
  }
  if (typeof r.errorMessage === "string" && r.errorMessage.trim()) out.push(r.errorMessage.trim());
  return out;
}

export function summarizeQueue(app: ArrApp, body: unknown, id?: number): string {
  const rec = (body && typeof body === "object" ? body : {}) as Rec;
  const records = Array.isArray(rec.records) ? (rec.records as Rec[]) : [];
  const filtered =
    typeof id === "number"
      ? records.filter((r) => (app === "sonarr" ? r.seriesId === id : r.movieId === id))
      : records;
  const scope = typeof id === "number" ? ` id=${id}` : "";
  const lines = [`QUEUE ${filtered.length} matching${scope} of ${rec.totalRecords ?? records.length} ${app}`];
  for (const r of filtered.slice(0, 20)) {
    const size = typeof r.size === "number" ? r.size : 0;
    const left = typeof r.sizeleft === "number" ? r.sizeleft : 0;
    const pct = size > 0 ? Math.max(0, Math.min(100, Math.round(((size - left) / size) * 100))) : null;
    lines.push(
      `- title=${JSON.stringify(r.title)} status=${r.status ?? "?"} state=${r.trackedDownloadState ?? "?"} ` +
        `download=${r.trackedDownloadStatus ?? "?"} client=${JSON.stringify(r.downloadClient ?? "")} protocol=${r.protocol ?? "?"} ` +
        `progress=${pct == null ? "?" : `${pct}%`} sizeleft=${left} timeleft=${JSON.stringify(r.timeleft ?? "")}`,
    );
    for (const message of queueMessages(r)) lines.push(`  message=${JSON.stringify(message)}`);
  }
  return lines.join("\n");
}

async function arrHistory(c: ArrClient, id: number): Promise<string> {
  const path =
    c.app === "sonarr"
      ? `/api/v3/history/series?seriesId=${id}&pageSize=15`
      : `/api/v3/history/movie?movieId=${id}&pageSize=15`;
  const body = await arrGetJson(c, path);
  const records = Array.isArray(body) ? (body as Rec[]) : Array.isArray((body as Rec).records) ? ((body as Rec).records as Rec[]) : [];
  const lines = [`HISTORY ${records.length} ${c.app} id=${id}`];
  for (const r of records.slice(0, 15)) {
    const quality = r.quality && typeof r.quality === "object" ? ((r.quality as Rec).quality as Rec | undefined) : undefined;
    lines.push(
      `- date=${r.date ?? "?"} event=${r.eventType ?? "?"} title=${JSON.stringify(r.sourceTitle ?? "")}` +
        (quality?.name ? ` quality=${JSON.stringify(quality.name)}` : ""),
    );
  }
  return lines.join("\n");
}

export async function arrActivity(c: ArrClient, o: { id?: number; query?: string }): Promise<string> {
  const itemPath = c.app === "sonarr" ? "/api/v3/series" : "/api/v3/movie";
  let item: Rec | undefined;
  if (typeof o.id === "number") {
    const current = await arrRequest(c, "GET", `${itemPath}/${o.id}`, undefined, ARR_LIBRARY_TIMEOUT_MS);
    if (current.status === 404) return `NOT FOUND ${c.app} id=${o.id}`;
    const body = parseJson(current.text) as Rec | null | undefined;
    if (!isOk(current.status) || !body) throw new ArrError(`HTTP ${current.status} GET ${itemPath}/${o.id}`);
    item = body;
  } else {
    const query = (o.query ?? "").trim();
    if (!query) return "error: query or id is required";
    const all = await arrGetJson(c, itemPath);
    if (!Array.isArray(all)) throw new ArrError("library response was not a list");
    const matches = matchByTitle(all as Parameters<typeof matchByTitle>[0], query);
    if (matches.length === 0) return `NOT IN LIBRARY ${c.app} query=${JSON.stringify(query)}`;
    if (matches.length > 1) return `${formatMatches(c.app, matches)}\nactivity needs one library id`;
    item = matches[0] as Rec;
  }
  const id = typeof item.id === "number" ? item.id : undefined;
  if (id === undefined) return `NOT FOUND ${c.app}`;
  const stats = item.statistics && typeof item.statistics === "object" ? (item.statistics as Rec) : {};
  const files =
    c.app === "sonarr"
      ? `${stats.episodeFileCount ?? "?"}/${stats.episodeCount ?? "?"} episode files`
      : item.hasFile
        ? "movie file present"
        : "no movie file";
  const lines = [
    `ACTIVITY ${c.app} id=${id} title=${JSON.stringify(item.title)} monitored=${item.monitored} files=${files}`,
  ];
  lines.push(await arrWanted(c, undefined, id));
  lines.push(summarizeQueue(c.app, await arrGetJson(c, queuePath(c.app)), id));
  lines.push(await arrHistory(c, id));
  return lines.join("\n");
}
