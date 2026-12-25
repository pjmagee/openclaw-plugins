/** qBittorrent Web API, read-only: torrent list and transfer progress. */
import { httpRequest, parseJson, type HttpResponse } from "./util.ts";

export type QbitClient = { base: string; signal?: AbortSignal };

export const QBIT_TIMEOUT_MS = 15_000;

type Rec = Record<string, unknown>;

async function qbitGet(c: QbitClient, path: string): Promise<HttpResponse> {
  return httpRequest(c.base + path, { method: "GET", headers: { Accept: "application/json" } }, QBIT_TIMEOUT_MS, c.signal);
}

function pct(n: unknown): string {
  return typeof n === "number" && Number.isFinite(n) ? `${Math.round(n * 100)}%` : "?";
}

export function summarizeTorrents(version: string, transfer: Rec, torrents: Rec[]): string {
  const lines = [
    `QBITTORRENT version=${version || "?"}`,
    `download=${transfer.dl_info_speed ?? "?"} B/s upload=${transfer.up_info_speed ?? "?"} B/s connection=${transfer.connection_status ?? "?"}`,
    `TORRENTS ${torrents.length}`,
  ];
  for (const t of torrents.slice(0, 25)) {
    lines.push(
      `- name=${JSON.stringify(t.name)} state=${t.state ?? "?"} progress=${pct(t.progress)} ` +
        `dlspeed=${t.dlspeed ?? "?"} eta=${t.eta ?? "?"} category=${JSON.stringify(t.category ?? "")} size=${t.size ?? "?"}`,
    );
  }
  return lines.join("\n");
}

/** Read-only snapshot. Never logs in, never pauses, never deletes. */
export async function qbitProgress(c: QbitClient): Promise<string> {
  const versionRes = await qbitGet(c, "/api/v2/app/version");
  if (versionRes.status === 401 || versionRes.status === 403) {
    throw new Error(`HTTP ${versionRes.status} from qBittorrent (WebUI auth refused this host)`);
  }
  if (versionRes.status < 200 || versionRes.status >= 300) {
    throw new Error(`HTTP ${versionRes.status} GET qBittorrent /api/v2/app/version`);
  }
  const [transferRes, torrentsRes] = await Promise.all([
    qbitGet(c, "/api/v2/transfer/info"),
    qbitGet(c, "/api/v2/torrents/info"),
  ]);
  const transfer = (parseJson(transferRes.text) ?? {}) as Rec;
  const torrents = parseJson(torrentsRes.text);
  if (!Array.isArray(torrents)) throw new Error(`HTTP ${torrentsRes.status} GET qBittorrent /api/v2/torrents/info`);
  return summarizeTorrents(versionRes.text.trim(), transfer, torrents as Rec[]);
}
