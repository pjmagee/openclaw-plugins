/** Plex Media Server, read-only: ports of bin/plex.sh and bin/plex-search.sh. */
import { formatBody, httpRequest, parseJson, type HttpResponse } from "./util.ts";

export type PlexClient = { base: string; token: string; signal?: AbortSignal };

/** plex.sh used --max-time 60, plex-search.sh 30 s. */
export const PLEX_TIMEOUT_MS = 60_000;
export const PLEX_SEARCH_TIMEOUT_MS = 30_000;

/**
 * GET only — Plex is read-only for this agent. The token travels in the
 * X-Plex-Token header, never in the URL, so it cannot leak through an error
 * message that quotes the URL.
 */
export async function plexGet(c: PlexClient, path: string, timeoutMs = PLEX_TIMEOUT_MS): Promise<HttpResponse> {
  return httpRequest(
    c.base + path,
    { method: "GET", headers: { Accept: "application/json", "X-Plex-Token": c.token } },
    timeoutMs,
    c.signal,
  );
}

export function formatPlexCall(path: string, res: HttpResponse): string {
  const body = formatBody(res.text);
  return `HTTP ${res.status} GET plex ${path}` + (body ? `\n${body}` : "");
}

type Rec = Record<string, any>;

/** The JSON plex-search.sh printed, from a /hubs/search response body. */
export function summarizeSearch(raw: unknown, query: string, typeFilter: string) {
  const j = (raw || {}) as Rec;
  const hubs: Rec[] = (j.MediaContainer && j.MediaContainer.Hub) || [];
  const out: Rec[] = [];
  for (const h of hubs) {
    const items: Rec[] = h.Metadata || [];
    for (const m of items) {
      if (typeFilter && m.type !== typeFilter) continue;
      // only library-owned media (not remote agents noise)
      if (!m.librarySectionID && !m.librarySectionTitle) continue;
      const media = (m.Media && m.Media[0]) || {};
      const part = (media.Part && media.Part[0]) || {};
      out.push({
        onPlex: true,
        type: m.type,
        title: m.title,
        year: m.year || null,
        library: m.librarySectionTitle || null,
        libraryId: m.librarySectionID || null,
        ratingKey: m.ratingKey,
        contentRating: m.contentRating || null,
        durationMs: m.duration || media.duration || null,
        videoResolution: media.videoResolution || null,
        videoCodec: media.videoCodec || null,
        audioCodec: media.audioCodec || null,
        container: media.container || part.container || null,
        file: part.file || null,
        score: m.score || null,
        originallyAvailableAt: m.originallyAvailableAt || null,
      });
    }
  }
  // prefer movies/shows/episodes over people/genres noise
  const rank: Record<string, number> = { movie: 0, show: 1, episode: 2, season: 3 };
  out.sort(
    (a, b) => (rank[a.type] ?? 9) - (rank[b.type] ?? 9) || String(b.score || 0).localeCompare(String(a.score || 0)),
  );
  return {
    query,
    typeFilter: typeFilter || null,
    found: out.length > 0,
    count: out.length,
    message: out.length
      ? `Yes — ${out.length} match(es) on Plex for "${query}".`
      : `No library matches on Plex for "${query}".`,
    matches: out.slice(0, 15),
  };
}

export async function plexSearch(c: PlexClient, query: string, typeFilter: string, limit: number): Promise<string> {
  const path = `/hubs/search?query=${encodeURIComponent(query)}&limit=${limit}`;
  const res = await plexGet(c, path, PLEX_SEARCH_TIMEOUT_MS);
  const parsed = parseJson(res.text);
  if (res.status === 401) throw new Error("HTTP 401 from Plex (check plex.token)");
  if (parsed === undefined || parsed === null) throw new Error(`Bad JSON from Plex (HTTP ${res.status})`);
  return JSON.stringify(summarizeSearch(parsed, query, typeFilter), null, 2);
}
