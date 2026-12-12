/** NZBGet JSON-RPC: ports of bin/nzbget.sh and bin/nzbget-health.sh. */
import { httpRequest, parseJson, type HttpResponse } from "./util.ts";

export type NzbgetClient = {
  base: string;
  user: string;
  password: string;
  signal?: AbortSignal;
};

/** nzbget.sh used --max-time 60; nzbget-health.sh used 45 s per call. */
export const NZBGET_TIMEOUT_MS = 60_000;
export const NZBGET_HEALTH_TIMEOUT_MS = 45_000;

/**
 * Read-only methods the agent may call. `config` is deliberately absent: it
 * returns every NZBGet option, news-server and control passwords included.
 */
export const READ_METHODS = ["status", "version", "listgroups", "history", "log"] as const;
export type ReadMethod = (typeof READ_METHODS)[number];

/** Queue/history edits the workspace documented. Always behind confirmation. */
export const EDIT_COMMANDS = [
  "GroupPause",
  "GroupResume",
  "GroupDelete",
  "HistoryDelete",
  "HistoryReturn",
] as const;
export type EditCommand = (typeof EDIT_COMMANDS)[number];

export async function nzbgetCall(
  c: NzbgetClient,
  method: string,
  params: unknown[],
  timeoutMs = NZBGET_TIMEOUT_MS,
): Promise<HttpResponse> {
  const auth = Buffer.from(`${c.user}:${c.password}`).toString("base64");
  return httpRequest(
    `${c.base}/jsonrpc`,
    {
      method: "POST",
      headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }),
    },
    timeoutMs,
    c.signal,
  );
}

export class NzbgetError extends Error {}

/** Call and unwrap `result`, throwing on HTTP or JSON-RPC errors. */
export async function nzbgetResult(
  c: NzbgetClient,
  method: string,
  params: unknown[] = [],
  timeoutMs = NZBGET_TIMEOUT_MS,
): Promise<unknown> {
  const res = await nzbgetCall(c, method, params, timeoutMs);
  if (res.status === 401) throw new NzbgetError(`HTTP 401 nzbget ${method} (check nzbget.username / nzbget.password)`);
  const j = parseJson(res.text) as { result?: unknown; error?: unknown } | null | undefined;
  if (!j) throw new NzbgetError(`HTTP ${res.status} nzbget ${method}: response was not JSON`);
  if (j.error) throw new NzbgetError(`nzbget ${method} error: ${JSON.stringify(j.error)}`);
  return j.result;
}

export function readParams(
  method: ReadMethod,
  o: { includeHidden?: boolean; from?: number; count?: number },
): unknown[] {
  if (method === "history") return [o.includeHidden === true];
  if (method === "log") return [o.from ?? 0, o.count ?? 40];
  return [];
}

// ---------------------------------------------------------------- health

type Rec = Record<string, any>;

export function isProblem(h: Rec): boolean {
  const s = String(h.Status || "").toUpperCase();
  // Intentional removes are not broken downloads
  if (s.startsWith("DELETED")) return false;
  if (s.includes("FAILURE") || s.includes("WARNING")) return true;
  if (h.Health != null && h.CriticalHealth != null && h.Health < h.CriticalHealth) return true;
  if ((h.FailedArticles || 0) > 0 && !s.startsWith("SUCCESS")) return true;
  if (String(h.ParStatus || "").toUpperCase().includes("FAIL")) return true;
  if (String(h.UnpackStatus || "").toUpperCase().includes("FAIL")) return true;
  if (String(h.ScriptStatus || "").toUpperCase().includes("FAIL")) return true;
  return false;
}

/** The exact summary nzbget-health.sh printed, from raw RPC results. */
export function summarizeHealth(st: Rec, groups: Rec[], hist: Rec[], logs: Rec[], histLimit: number) {
  const rateBps = st.DownloadRate || 0;
  const rateMBps = (rateBps / 1024 / 1024).toFixed(2);

  const queue = groups.map((g) => ({
    id: g.NZBID || g.LastID || g.FirstID,
    name: g.NZBName || g.NZBNicename || g.Name,
    status: g.Status,
    category: g.Category || "",
    health: g.Health,
    criticalHealth: g.CriticalHealth,
    remainingMB: g.RemainingSizeMB,
    fileSizeMB: g.FileSizeMB,
    failedArticles: g.FailedArticles,
    totalArticles: g.TotalArticles,
    successArticles: g.SuccessArticles,
    destDir: g.DestDir || "",
  }));

  const problems = hist
    .filter(isProblem)
    .slice(0, histLimit)
    .map((h) => ({
      id: h.NZBID || h.ID,
      name: h.NZBName || h.Name,
      status: h.Status,
      category: h.Category || "",
      health: h.Health,
      criticalHealth: h.CriticalHealth,
      failedArticles: h.FailedArticles,
      totalArticles: h.TotalArticles,
      successArticles: h.SuccessArticles,
      parStatus: h.ParStatus,
      unpackStatus: h.UnpackStatus,
      scriptStatus: h.ScriptStatus,
      deleteStatus: h.DeleteStatus,
      fileSizeMB: h.FileSizeMB,
      destDir: h.DestDir || h.FinalDir || "",
      historyTime: h.HistoryTime,
      retryData: h.RetryData,
    }));

  const recent = hist.slice(0, Math.min(15, hist.length)).map((h) => ({
    id: h.NZBID || h.ID,
    name: h.NZBName || h.Name,
    status: h.Status,
    health: h.Health,
    failedArticles: h.FailedArticles,
    category: h.Category || "",
  }));

  const errorLogs = logs
    .filter((l) => {
      const k = String(l.Kind || "").toUpperCase();
      const t = String(l.Text || "").toLowerCase();
      return (
        k === "ERROR" ||
        k === "WARNING" ||
        (t.includes("article") && (t.includes("fail") || t.includes("missing"))) ||
        t.includes("health") ||
        t.includes("par-check") ||
        t.includes("repair failed") ||
        t.includes("unpack failed") ||
        t.includes("damaged")
      );
    })
    .slice(-20)
    .map((l) => ({ kind: l.Kind, time: l.Time, text: l.Text }));

  return {
    ok:
      problems.length === 0 &&
      queue.every((g) => g.health == null || g.criticalHealth == null || g.health >= g.criticalHealth),
    server: {
      versionHint: "see media_nzbget_query method=version",
      downloadRateMBps: Number(rateMBps),
      remainingMB: st.RemainingSizeMB,
      downloadPaused: !!st.DownloadPaused,
      download2Paused: !!st.Download2Paused,
      postPaused: !!st.PostPaused,
      serverStandBy: !!st.ServerStandBy,
      serverTime: st.ServerTime,
      uptimeSec: st.UpTimeSec,
      threadCount: st.ThreadCount,
      downloadedTodayMB: st.DaySizeMB,
      freeDiskSpaceMB: st.FreeDiskSpaceMB,
      queueCount: queue.length,
      historyCount: hist.length,
      problemCount: problems.length,
    },
    queue,
    problems,
    recentHistory: recent,
    recentWarningsOrErrors: errorLogs,
    guidance: {
      unhealthyNzb:
        "Status FAILURE/* or WARNING/*, Health < CriticalHealth, FailedArticles > 0 with non-SUCCESS, or Par/Unpack FAIL usually means bad/missing usenet articles (dead NZB).",
      nextSteps: [
        "Report problem NZBs with id + status + health + failedArticles.",
        "Cross-check Sonarr/Radarr queue/history for the same title.",
        "If user wants: remove failed from NZBGet history (media_nzbget_edit HistoryDelete, preview then confirm in a later turn) and re-search/grab a different release in *arr — do not invent NZBs.",
        "Do not paste NZBGet password.",
      ],
    },
  };
}

export async function nzbgetHealth(c: NzbgetClient, histLimit: number, logLimit: number): Promise<string> {
  const t = NZBGET_HEALTH_TIMEOUT_MS;
  const [st, groups, history, log] = await Promise.all([
    nzbgetResult(c, "status", [], t),
    nzbgetResult(c, "listgroups", [], t),
    nzbgetResult(c, "history", [false], t),
    nzbgetResult(c, "log", [0, logLimit], t),
  ]);
  const out = summarizeHealth(
    (st as Rec) || {},
    (groups as Rec[]) || [],
    (history as Rec[]) || [],
    (log as Rec[]) || [],
    histLimit,
  );
  return JSON.stringify(out, null, 2);
}

// ---------------------------------------------------------------- edits

/** Name and status for each id, from the queue (Group*) or history (History*). */
export async function describeEditTargets(c: NzbgetClient, command: EditCommand, ids: number[]): Promise<string[]> {
  const fromHistory = command.startsWith("History");
  const list = ((await nzbgetResult(c, fromHistory ? "history" : "listgroups", fromHistory ? [false] : [])) ||
    []) as Rec[];
  return ids.map((id) => {
    const hit = list.find((x) => (x.NZBID ?? x.ID) === id);
    if (!hit) return `- id=${id} NOT FOUND in ${fromHistory ? "history" : "queue"}`;
    return (
      `- id=${id} name=${JSON.stringify(hit.NZBName || hit.Name)} status=${hit.Status} ` +
      `category=${JSON.stringify(hit.Category || "")} health=${hit.Health}/${hit.CriticalHealth}`
    );
  });
}
