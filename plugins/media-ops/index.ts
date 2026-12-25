import type {
  OpenClawPluginApi,
  OpenClawPluginToolContext,
  OpenClawToolDefinition,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  arrFind,
  arrGetJson,
  arrRemoveExecute,
  arrRemovePreview,
  arrRequest,
  formatArrCall,
  type ArrApp,
  type ArrClient,
} from "./arr.ts";
import {
  arrActivity,
  arrAdd,
  arrLookup,
  arrUpdate,
  arrWanted,
  commandDone,
  searchSnapshot,
  startArrSearch,
  summarizeQueue,
  waitForArrCommand,
  type SearchFollowup,
} from "./arr-library.ts";
import { ConfirmGate, type RunContext } from "./confirm.ts";
import { resolveEndpoints, SECRET_PATHS, type Endpoints } from "./config.ts";
import {
  describeEditTargets,
  EDIT_COMMANDS,
  nzbgetCall,
  nzbgetHealth,
  READ_METHODS,
  readParams,
  type EditCommand,
  type NzbgetClient,
  type ReadMethod,
} from "./nzbget.ts";
import { formatPlexCall, plexGet, plexSearch, type PlexClient } from "./plex.ts";
import { qbitProgress, type QbitClient } from "./qbit.ts";
import { resolveSecret } from "./secrets.ts";
import { errorMessage, formatBody, isOk, normalizeToolPath, parseJson, scrub, textResult } from "./util.ts";

/**
 * media-ops — Sonarr, Radarr, Plex (read-only), NZBGet and qBittorrent as typed agent tools.
 *
 * Replaces the media agent's shell helpers (bin/arr*.sh, plex*.sh, nzbget*.sh)
 * so that agent no longer needs `exec`. Credentials come from this plugin's
 * config as SecretInputs (a SecretRef or a plain string), resolved by the
 * gateway — never from a file on disk, never echoed back to the model.
 *
 * Guard rails that used to live only in AGENTS.md/SOUL.md are enforced here:
 * Plex is GET-only; library removal and NZBGet edits need a preview in an
 * earlier turn before a confirmed call; the generic *arr call cannot DELETE
 * anything except a download-queue entry, and that also needs confirmation;
 * NZBGet `config` (which holds passwords) is not callable.
 */

const gate = new ConfirmGate();

type Ctx = RunContext & { agentId?: string };

function ctxOf(c: OpenClawPluginToolContext | undefined): Ctx {
  return { sessionKey: c?.sessionKey, runId: c?.runId, agentId: c?.agentId };
}

type SystemRuntime = {
  captureSessionEventTarget?: (agentId: string, sessionKey: string) => Promise<unknown>;
  enqueueSessionEvent?: (
    text: string,
    opts: { agentId: string; sessionKey: string; expectedTarget?: unknown },
  ) => { accepted: Promise<{ ok: boolean; error?: string }> };
};

function num(v: unknown, d: number, min: number, max: number): number {
  return typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : d;
}

function searchFollowupOf(raw: unknown): SearchFollowup {
  const r = raw && typeof raw === "object" ? (raw as { searchFollowup?: Record<string, unknown> }).searchFollowup : undefined;
  return {
    foregroundMs: num(r?.foregroundSeconds, 45, 0, 600) * 1000,
    pollMs: num(r?.pollSeconds, 2, 0, 30) * 1000,
    maxMs: num(r?.maxMinutes, 10, 1, 30) * 60_000,
  };
}

function agentIdOf(ctx: Ctx): string {
  if (ctx.agentId?.trim()) return ctx.agentId.trim();
  const m = /^agent:([^:]+):/.exec(ctx.sessionKey ?? "");
  return m?.[1] || "media";
}

function app(v: unknown): ArrApp | null {
  return v === "sonarr" || v === "radarr" ? v : null;
}

const APP_PARAM = {
  type: "string",
  enum: ["sonarr", "radarr"],
  description: "sonarr for TV series, radarr for movies.",
};

export default function register(api: OpenClawPluginApi) {
  const ep: Endpoints = resolveEndpoints(api);
  api.logger?.info?.(
    `[media-ops] sonarr=${ep.sonarrUrl} radarr=${ep.radarrUrl} plex=${ep.plexUrl} nzbget=${ep.nzbgetUrl} qbit=${ep.qbitUrl}`,
  );

  // ------------------------------------------------------------ clients

  async function arrClient(a: ArrApp, signal?: AbortSignal): Promise<ArrClient> {
    const key = await resolveSecret(api, a === "sonarr" ? SECRET_PATHS.sonarrApiKey : SECRET_PATHS.radarrApiKey);
    if (!key.ok) throw new Error(key.error);
    return { app: a, base: a === "sonarr" ? ep.sonarrUrl : ep.radarrUrl, apiKey: key.value, signal };
  }

  async function plexClient(signal?: AbortSignal): Promise<PlexClient> {
    const token = await resolveSecret(api, SECRET_PATHS.plexToken);
    if (!token.ok) throw new Error(token.error);
    return { base: ep.plexUrl, token: token.value, signal };
  }

  async function nzbClient(signal?: AbortSignal): Promise<NzbgetClient> {
    const pass = await resolveSecret(api, SECRET_PATHS.nzbgetPassword);
    if (!pass.ok) throw new Error(pass.error);
    return { base: ep.nzbgetUrl, user: ep.nzbgetUser, password: pass.value, signal };
  }

  function qbitClient(signal?: AbortSignal): QbitClient {
    return { base: ep.qbitUrl, signal };
  }

  function positiveId(v: unknown, name: string): number | string {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1) return `error: ${name} must be a positive integer`;
    return v;
  }

  /**
   * Run a tool body; whatever it returns or throws is scrubbed of every secret
   * it resolved before the model sees it.
   */
  async function run(body: (secrets: Set<string>) => Promise<string>): Promise<ReturnType<typeof textResult>> {
    const secrets = new Set<string>();
    try {
      return textResult(scrub(await body(secrets), secrets));
    } catch (e) {
      return textResult(scrub(`error: ${errorMessage(e)}`, secrets));
    }
  }

  const reg = (tool: OpenClawToolDefinition) => api.registerTool({ catalogMode: "direct-only", ...tool });
  const regWithCtx = (name: string, make: (ctx: Ctx) => Omit<OpenClawToolDefinition, "name">) =>
    api.registerTool((c) => ({ name, catalogMode: "direct-only", ...make(ctxOf(c)) }), { names: [name] });

  // ------------------------------------------------------------ status

  reg({
    name: "media_status",
    label: "Media stack status",
    description:
      "One health snapshot of the whole media stack: Sonarr and Radarr system status and download queues, " +
      "Plex identity and libraries, NZBGet download health, and qBittorrent torrent progress. Read-only. " +
      "Use first for 'is everything up?', 'what is downloading?', or a stuck queue.",
    parameters: { type: "object", additionalProperties: false, properties: {} },
    async execute(_id, _params, signal) {
      return run(async (secrets) => {
        const section = async (title: string, limit: number, f: () => Promise<string>) => {
          try {
            return `=== ${title} ===\n${(await f()).slice(0, limit)}`;
          } catch (e) {
            return `=== ${title} ===\nerror: ${errorMessage(e)}`;
          }
        };
        const arr = async (a: ArrApp, path: string) => {
          const c = await arrClient(a, signal);
          secrets.add(c.apiKey);
          return formatArrCall(a, "GET", path, await arrRequest(c, "GET", path));
        };
        const plex = async (path: string) => {
          const c = await plexClient(signal);
          secrets.add(c.token);
          return formatPlexCall(path, await plexGet(c, path));
        };
        const parts = await Promise.all([
          section("Sonarr system", 1500, () => arr("sonarr", "/api/v3/system/status")),
          section("Sonarr queue", 4000, () =>
            arr("sonarr", "/api/v3/queue?page=1&pageSize=20&includeUnknownSeriesItems=true"),
          ),
          section("Radarr system", 1500, () => arr("radarr", "/api/v3/system/status")),
          section("Radarr queue", 4000, () =>
            arr("radarr", "/api/v3/queue?page=1&pageSize=20&includeUnknownMovieItems=true"),
          ),
          section("Plex identity", 800, () => plex("/identity")),
          section("Plex libraries", 3000, () => plex("/library/sections")),
          section("NZBGet health", 12000, async () => {
            const c = await nzbClient(signal);
            secrets.add(c.password);
            return nzbgetHealth(c, 25, 20);
          }),
          section("qBittorrent", 4000, () => qbitProgress(qbitClient(signal))),
        ]);
        return parts.join("\n");
      });
    },
  });

  // ------------------------------------------------------------ *arr

  reg({
    name: "media_arr_find",
    label: "Find in Sonarr/Radarr",
    description:
      "Find a movie (radarr) or series (sonarr) that is already in the library. Read-only, never deletes. " +
      "query is a title, a title with a year ('Dune 2021'), or a number (library id, or TMDB id for radarr / TVDB id for sonarr). " +
      "Returns up to 15 rows with id, year, title, monitored, files, size, externalId and path.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["app", "query"],
      properties: {
        app: APP_PARAM,
        query: { type: "string", description: "Title, 'Title YYYY', or a numeric id." },
      },
    },
    async execute(_id, params, signal) {
      return run(async (secrets) => {
        const a = app(params.app);
        if (!a) return "error: app must be sonarr or radarr";
        const query = typeof params.query === "string" ? params.query : "";
        if (!query.trim()) return "error: query is required";
        const c = await arrClient(a, signal);
        secrets.add(c.apiKey);
        return arrFind(c, query);
      });
    },
  });

  reg({
    name: "media_arr_lookup",
    label: "Look up a title to add",
    description:
      "Search TVDB (sonarr) or TMDB (radarr) the way the Add New page does. Read-only. " +
      "query is a title, optionally with a year. Returns matches with tvdbId/tmdbId, whether it is already in the library, " +
      "the quality profiles, and the root folders. Use this before media_arr_add when the title is ambiguous.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["app"],
      properties: {
        app: APP_PARAM,
        query: { type: "string", description: "Title, or 'Title YYYY'." },
        externalId: { type: "integer", minimum: 1, description: "TVDB id for sonarr or TMDB id for radarr." },
      },
    },
    async execute(_id, params, signal) {
      return run(async (secrets) => {
        const a = app(params.app);
        if (!a) return "error: app must be sonarr or radarr";
        const query = typeof params.query === "string" ? params.query : "";
        const externalId = typeof params.externalId === "number" ? params.externalId : undefined;
        if (!query.trim() && externalId === undefined) return "error: query or externalId is required";
        const c = await arrClient(a, signal);
        secrets.add(c.apiKey);
        return arrLookup(c, query, externalId);
      });
    },
  });

  reg({
    name: "media_arr_add",
    label: "Add a series or movie",
    description:
      "Add a series (sonarr) or movie (radarr) the way the UI Add button does. " +
      "Pass query, or externalId from media_arr_lookup when several titles match. " +
      "The plugin fills quality profile, root folder, monitored and search-on-add from the library defaults unless you override them. " +
      "If several titles match, nothing is added and the lookup list is returned.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["app"],
      properties: {
        app: APP_PARAM,
        query: { type: "string", description: "Title, or 'Title YYYY'." },
        externalId: { type: "integer", minimum: 1, description: "TVDB id for sonarr or TMDB id for radarr." },
        qualityProfile: { type: "string", description: "Quality profile name or id. Default: the profile most of the library already uses." },
        rootFolderPath: { type: "string", description: "Root folder path. Default: the only root folder, if there is one." },
        monitored: { type: "boolean", description: "Default true." },
        search: { type: "boolean", description: "Search for missing episodes or the movie after adding. Default true." },
      },
    },
    async execute(_id, params, signal) {
      return run(async (secrets) => {
        const a = app(params.app);
        if (!a) return "error: app must be sonarr or radarr";
        const query = typeof params.query === "string" ? params.query : "";
        const externalId = typeof params.externalId === "number" ? params.externalId : undefined;
        if (!query.trim() && externalId === undefined) return "error: query or externalId is required";
        const c = await arrClient(a, signal);
        secrets.add(c.apiKey);
        return arrAdd(c, {
          query,
          externalId,
          qualityProfile: typeof params.qualityProfile === "string" ? params.qualityProfile : undefined,
          rootFolderPath: typeof params.rootFolderPath === "string" ? params.rootFolderPath : undefined,
          monitored: params.monitored === false ? false : true,
          search: params.search === false ? false : true,
        });
      });
    },
  });

  const followup = searchFollowupOf(api.pluginConfig);
  const system = (api.runtime as { system?: SystemRuntime } | undefined)?.system;
  const log = (m: string) => api.logger?.warn?.(m);

  regWithCtx("media_arr_search", (ctx) => ({
    label: "Search for missing files",
    description:
      "Ask Sonarr or Radarr to search indexers again for a title already in the library, the same as Search Monitored / Search Movie in the UI. " +
      "id is the library id from media_arr_find. Optional season is Sonarr-only. " +
      "Waits for the search to finish, then reports wanted/missing and queue. " +
      "If it is still running, the result is STILL RUNNING: tell the channel the search is underway and end your turn; " +
      "you are woken with the result when it finishes. Do not poll it or start the same search again.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["app", "id"],
      properties: {
        app: APP_PARAM,
        id: { type: "integer", minimum: 1, description: "Library id from media_arr_find." },
        season: { type: "integer", minimum: 0, description: "Sonarr only: search one season instead of the whole series." },
      },
    },
    async execute(_id, params, signal) {
      return run(async (secrets) => {
        const a = app(params.app);
        if (!a) return "error: app must be sonarr or radarr";
        const id = positiveId(params.id, "id");
        if (typeof id === "string") return id;
        const c = await arrClient(a, signal);
        secrets.add(c.apiKey);
        const started = await startArrSearch(c, { id, season: typeof params.season === "number" ? params.season : undefined });
        if (started.commandId == null) return started.started;

        const sessionKey = ctx.sessionKey;
        const agentId = agentIdOf(ctx);
        let target: unknown;
        const canWake = !!(sessionKey && system?.captureSessionEventTarget && system?.enqueueSessionEvent);
        if (canWake) {
          try {
            target = await system!.captureSessionEventTarget!(agentId, sessionKey!);
          } catch (e) {
            log(`[media-ops] cannot capture session target: ${e instanceof Error ? e.message : String(e)}`);
          }
        }

        const finish = async (command: Record<string, unknown>) =>
          `${started.started}\n${await searchSnapshot(c, started.title, command, id)}`;

        if (commandDone(started.status)) {
          return finish({ id: started.commandId, status: started.status });
        }

        const waitMs = target ? followup.foregroundMs : followup.maxMs;
        const current = await waitForArrCommand(c, started.commandId, waitMs, followup.pollMs);
        if (commandDone(typeof current.status === "string" ? current.status : undefined)) {
          return finish(current);
        }
        if (!target) {
          return `${started.started}\nSEARCH TIMEOUT commandId=${started.commandId} status=${current.status ?? "?"}`;
        }

        const startedAt = new Date().toISOString().slice(11, 16);
        const background = { ...c, signal: undefined };
        void (async () => {
          try {
            const done = await waitForArrCommand(background, started.commandId!, followup.maxMs, followup.pollMs);
            const text =
              `[media search finished — this is the result of the search you started at ${startedAt} UTC, not a new request]\n` +
              `${started.started}\n${await searchSnapshot(background, started.title, done, id)}` +
              "\n\nReport it to the channel now, in your own words. Never answer NO_REPLY to this.";
            const receipt = system!.enqueueSessionEvent!(text, {
              agentId,
              sessionKey: sessionKey!,
              expectedTarget: target,
            });
            const adm = await receipt.accepted;
            if (!adm.ok) log(`[media-ops] wake refused for ${sessionKey}: ${adm.error ?? "unknown"}`);
          } catch (e) {
            log(`[media-ops] wake failed for ${sessionKey}: ${e instanceof Error ? e.message : String(e)}`);
          }
        })();
        return (
          `${started.started}\n` +
          `STILL RUNNING — ${a} search for id=${id} (started ${startedAt} UTC). Tell the channel the search is underway and end your turn. ` +
          "You will be woken with wanted/missing and queue when it finishes. Do not poll it or start the same search again."
        );
      });
    },
  }));

  reg({
    name: "media_arr_update",
    label: "Change quality or monitoring",
    description:
      "Change a library series or movie the way the UI edit dialog does: quality profile and/or monitored. " +
      "Call with only app and id to see the current settings and the available quality profiles. " +
      "qualityProfile is a profile name or id.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["app", "id"],
      properties: {
        app: APP_PARAM,
        id: { type: "integer", minimum: 1, description: "Library id from media_arr_find." },
        qualityProfile: { type: "string", description: "Quality profile name or id." },
        monitored: { type: "boolean" },
      },
    },
    async execute(_id, params, signal) {
      return run(async (secrets) => {
        const a = app(params.app);
        if (!a) return "error: app must be sonarr or radarr";
        const id = positiveId(params.id, "id");
        if (typeof id === "string") return id;
        const c = await arrClient(a, signal);
        secrets.add(c.apiKey);
        return arrUpdate(c, {
          id,
          qualityProfile: typeof params.qualityProfile === "string" ? params.qualityProfile : undefined,
          monitored: typeof params.monitored === "boolean" ? params.monitored : undefined,
        });
      });
    },
  });

  reg({
    name: "media_arr_wanted",
    label: "Missing monitored items",
    description:
      "List monitored episodes (sonarr) or movies (radarr) that still have no file, the same as Wanted → Missing. Read-only. Optional query filters by series or movie title, including the series name. A missing episode can still be downloaded and waiting in the queue, so also call media_arr_activity or media_progress before saying nothing was found.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["app"],
      properties: {
        app: APP_PARAM,
        query: { type: "string", description: "Optional title filter." },
      },
    },
    async execute(_id, params, signal) {
      return run(async (secrets) => {
        const a = app(params.app);
        if (!a) return "error: app must be sonarr or radarr";
        const c = await arrClient(a, signal);
        secrets.add(c.apiKey);
        return arrWanted(c, typeof params.query === "string" ? params.query : undefined);
      });
    },
  });

  reg({
    name: "media_arr_activity",
    label: "Title download and import status",
    description:
      "One read-only status for a library title: file count, missing episodes, Sonarr or Radarr queue rows including importBlocked and the status message, and recent grab/import history. " +
      "Pass app and query, or app and library id. Use this for 'check again', 'did it download', 'is it in NZBGet', or 'why is it not in the library'. " +
      "Do not answer those questions from memory or from media_arr_wanted alone.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["app"],
      properties: {
        app: APP_PARAM,
        query: { type: "string", description: "Library title. Use this or id." },
        id: { type: "integer", minimum: 1, description: "Library id from media_arr_find." },
      },
    },
    async execute(_id, params, signal) {
      return run(async (secrets) => {
        const a = app(params.app);
        if (!a) return "error: app must be sonarr or radarr";
        const id = params.id === undefined ? undefined : positiveId(params.id, "id");
        if (typeof id === "string") return id;
        const c = await arrClient(a, signal);
        secrets.add(c.apiKey);
        return arrActivity(c, {
          id,
          query: typeof params.query === "string" ? params.query : undefined,
        });
      });
    },
  });

  reg({
    name: "media_progress",
    label: "Download progress",
    description:
      "Read-only download progress: Sonarr and Radarr queues (percent, client, import state, and the queue status message), NZBGet queue health, and qBittorrent torrents. " +
      "Call this before saying a download is missing, finished, or absent from NZBGet. For one title, media_arr_activity is the shorter check. " +
      "Sonarr and Radarr manage the library; this tool only watches the download clients.",
    parameters: { type: "object", additionalProperties: false, properties: {} },
    async execute(_id, _params, signal) {
      return run(async (secrets) => {
        const section = async (title: string, f: () => Promise<string>) => {
          try {
            return `=== ${title} ===\n${await f()}`;
          } catch (e) {
            return `=== ${title} ===\nerror: ${errorMessage(e)}`;
          }
        };
        const queue = async (a: ArrApp) => {
          const c = await arrClient(a, signal);
          secrets.add(c.apiKey);
          const path =
            a === "sonarr"
              ? "/api/v3/queue?page=1&pageSize=20&includeUnknownSeriesItems=true"
              : "/api/v3/queue?page=1&pageSize=20&includeUnknownMovieItems=true";
          return summarizeQueue(a, await arrGetJson(c, path));
        };
        const parts = await Promise.all([
          section("Sonarr queue", () => queue("sonarr")),
          section("Radarr queue", () => queue("radarr")),
          section("NZBGet", async () => {
            const c = await nzbClient(signal);
            secrets.add(c.password);
            return nzbgetHealth(c, 15, 10);
          }),
          section("qBittorrent", () => qbitProgress(qbitClient(signal))),
        ]);
        return parts.join("\n");
      });
    },
  });

  regWithCtx("media_arr_remove", (ctx) => ({
    label: "Remove from Sonarr/Radarr",
    description:
      "Remove ONE whole movie (radarr) or ONE whole series (sonarr) by library id. Never a single episode; does not touch Plex or NZBGet. " +
      "Two steps, enforced: (1) call without confirm to get a PREVIEW (title, year, path, files, size); show it and ask the user, " +
      "including whether the files on disk should be deleted too. (2) Only in a LATER turn, after an explicit yes for that exact title, " +
      "call again with confirm=true. A confirm in the same turn as the preview is refused. " +
      "deleteFiles=true only when the user confirmed disk deletion; exclude=true only when they asked to stop import lists re-adding it.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["app", "id"],
      properties: {
        app: APP_PARAM,
        id: { type: "integer", minimum: 1, description: "Library id from media_arr_find (not a title, not a TMDB/TVDB id)." },
        confirm: { type: "boolean", description: "true only in a later turn, after the user said yes to the preview. Default false = preview." },
        deleteFiles: { type: "boolean", description: "Also delete the media folder on disk. Default false (keep files)." },
        exclude: { type: "boolean", description: "Add an import-list exclusion so it is not re-added. Default false." },
      },
    },
    async execute(_id, params, signal) {
      return run(async (secrets) => {
        const a = app(params.app);
        if (!a) return "error: app must be sonarr or radarr";
        const id = params.id;
        if (typeof id !== "number" || !Number.isInteger(id) || id < 1) {
          return "error: id must be a positive integer library id, not a title";
        }
        const opts = { id, deleteFiles: params.deleteFiles === true, exclude: params.exclude === true };
        const action = `arr-remove:${a}:${id}`;
        const c = await arrClient(a, signal);
        secrets.add(c.apiKey);

        if (params.confirm !== true) {
          const preview = await arrRemovePreview(c, opts);
          if (!preview.found) return preview.text;
          const recorded = gate.recordPreview(ctx, action);
          return [
            preview.text,
            "NOT DELETED",
            recorded
              ? "Show this to the user. Ask whether to delete the files on disk too. Call again with confirm=true only in a later turn, after an explicit yes for this exact title."
              : "warning: this run has no session/run id, so a confirmed removal cannot be accepted from this chat.",
          ].join("\n");
        }

        const refusal = gate.checkConfirm(ctx, action);
        if (refusal) return `NOT DELETED — refused: ${refusal}.`;
        // Re-read before deleting: the record must still exist.
        const preview = await arrRemovePreview(c, opts);
        if (!preview.found) {
          gate.consume(ctx, action);
          return preview.text;
        }
        gate.consume(ctx, action);
        const result = await arrRemoveExecute(c, opts);
        return `${preview.text}\n${result.text}`;
      });
    },
  }));

  regWithCtx("media_arr_api", (ctx) => ({
    label: "Sonarr/Radarr API",
    description:
      "Call the Sonarr (TV) or Radarr (movies) v3 API for anything the other tools do not cover: queue details, history, calendar, episode lists. " +
      "Adding, searching, quality changes and missing lists have their own tools. " +
      "Removing a movie or series is NOT done here: use media_arr_remove. DELETE is only accepted for a download-queue entry " +
      "(/api/v3/queue/{id}?removeFromClient=…&blocklist=…), and it needs a preview call first and confirm=true in a later turn after the user's yes. " +
      "Credential fields in responses are redacted.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["app", "method", "path"],
      properties: {
        app: APP_PARAM,
        method: { type: "string", enum: ["GET", "POST", "PUT", "DELETE"] },
        path: {
          type: "string",
          description:
            "Path and query starting with /api/, e.g. /api/v3/movie?tmdbId=603 or /api/v3/series/lookup?term=Harry Potter. Spaces in query values are accepted.",
        },
        body: { type: "string", description: "JSON request body as a string, for POST/PUT." },
        confirm: { type: "boolean", description: "DELETE only: true in a later turn after the user confirmed. Default false = preview." },
      },
    },
    async execute(_id, params, signal) {
      return run(async (secrets) => {
        const a = app(params.app);
        if (!a) return "error: app must be sonarr or radarr";
        const method = String(params.method ?? "");
        if (!["GET", "POST", "PUT", "DELETE"].includes(method)) return "error: method must be GET, POST, PUT or DELETE";
        const normalized = normalizeToolPath(params.path, {
          prefix: "/api/",
          error: "error: path must start with /api/ (e.g. /api/v3/system/status)",
        });
        if (!normalized.ok) return normalized.error;
        const path = normalized.path;
        let body: string | undefined;
        if (params.body !== undefined && params.body !== "") {
          if (method !== "POST" && method !== "PUT") return "error: body is only for POST or PUT";
          if (typeof params.body !== "string" || parseJson(params.body) === undefined) {
            return "error: body must be a JSON string";
          }
          body = params.body;
        }

        if (method === "DELETE") {
          const m = path.match(/^\/api\/v3\/queue\/(\d+)(\?.*)?$/);
          if (!m) {
            return (
              "error: DELETE is only allowed for a download-queue entry (/api/v3/queue/{id}). " +
              "To remove a movie or series use media_arr_remove."
            );
          }
          const action = `arr-api-delete:${a}:${path}`;
          if (params.confirm !== true) {
            const recorded = gate.recordPreview(ctx, action);
            return [
              `PREVIEW would DELETE ${a} ${path}`,
              "NOT SENT",
              recorded
                ? "Show the queue entry (GET /api/v3/queue) to the user and ask. Repeat this exact call with confirm=true only in a later turn, after their yes."
                : "warning: this run has no session/run id, so a confirmed delete cannot be accepted from this chat.",
            ].join("\n");
          }
          const refusal = gate.checkConfirm(ctx, action);
          if (refusal) return `NOT SENT — refused: ${refusal}.`;
          gate.consume(ctx, action);
        }

        const c = await arrClient(a, signal);
        secrets.add(c.apiKey);
        const res = await arrRequest(c, method, path, body);
        const text = formatArrCall(a, method, path, res);
        return isOk(res.status) ? text : `error: ${text}`;
      });
    },
  }));

  // ------------------------------------------------------------ Plex

  reg({
    name: "media_plex_search",
    label: "Is it on Plex?",
    description:
      "Answer 'is this already on Plex?': searches the Plex libraries (Films, TV Programmes) and returns only library-owned matches " +
      "with library, year, resolution, codecs and file path. Check this first for availability questions.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", description: "Title to search for." },
        type: {
          type: "string",
          enum: ["movie", "show", "season", "episode"],
          description: "Optional filter on the Plex item type.",
        },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Results per Plex hub (default 10)." },
      },
    },
    async execute(_id, params, signal) {
      return run(async (secrets) => {
        const query = typeof params.query === "string" ? params.query.trim() : "";
        if (!query) return "error: query is required";
        const type = typeof params.type === "string" ? params.type : "";
        const limit = typeof params.limit === "number" && params.limit >= 1 ? Math.min(50, Math.floor(params.limit)) : 10;
        const c = await plexClient(signal);
        secrets.add(c.token);
        return plexSearch(c, query, type, limit);
      });
    },
  });

  reg({
    name: "media_plex_get",
    label: "Plex API (read-only)",
    description:
      "Read-only GET against the Plex Media Server API, e.g. /identity, /library/sections, " +
      "/library/sections/1/all?title=Inception, /status/sessions. Plex is never written to or deleted from.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: {
          type: "string",
          description: "Path and query starting with /, e.g. /library/sections or /library/sections/1/all?title=Harry Potter. Spaces in query values are accepted.",
        },
      },
    },
    async execute(_id, params, signal) {
      return run(async (secrets) => {
        const normalized = normalizeToolPath(params.path, {
          prefix: "/",
          rejectDoubleSlash: true,
          error: "error: path must start with / (e.g. /library/sections)",
        });
        if (!normalized.ok) return normalized.error;
        const path = normalized.path;
        const c = await plexClient(signal);
        secrets.add(c.token);
        const res = await plexGet(c, path);
        const text = formatPlexCall(path, res);
        return isOk(res.status) ? text : `error: ${text}`;
      });
    },
  });

  // ------------------------------------------------------------ NZBGet

  reg({
    name: "media_nzbget_health",
    label: "NZBGet download health",
    description:
      "Download health snapshot from NZBGet: server state, active queue with health vs criticalHealth, failed/warning history items, " +
      "and recent warning/error log lines. Use when a download failed, has artifacts, or 'the NZB is dead'. Read-only.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        historyLimit: { type: "integer", minimum: 1, maximum: 500, description: "Max problem history items (default 40)." },
        logLimit: { type: "integer", minimum: 1, maximum: 500, description: "Log lines to scan (default 30)." },
      },
    },
    async execute(_id, params, signal) {
      return run(async (secrets) => {
        const hist = typeof params.historyLimit === "number" && params.historyLimit >= 1 ? Math.floor(params.historyLimit) : 40;
        const logs = typeof params.logLimit === "number" && params.logLimit >= 1 ? Math.floor(params.logLimit) : 30;
        const c = await nzbClient(signal);
        secrets.add(c.password);
        return nzbgetHealth(c, Math.min(hist, 500), Math.min(logs, 500));
      });
    },
  });

  reg({
    name: "media_nzbget_query",
    label: "NZBGet query",
    description:
      "Read-only NZBGet JSON-RPC: status, version, listgroups (active queue), history (includeHidden optional), " +
      "log (from, count). Use to drill into what media_nzbget_health reported.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["method"],
      properties: {
        method: { type: "string", enum: [...READ_METHODS] },
        includeHidden: { type: "boolean", description: "history only: include hidden records (default false)." },
        from: { type: "integer", minimum: 0, description: "log only: first line id (default 0)." },
        count: { type: "integer", minimum: 1, maximum: 1000, description: "log only: number of lines (default 40)." },
      },
    },
    async execute(_id, params, signal) {
      return run(async (secrets) => {
        const method = params.method as ReadMethod;
        if (!READ_METHODS.includes(method)) return `error: method must be one of ${READ_METHODS.join(", ")}`;
        const c = await nzbClient(signal);
        secrets.add(c.password);
        const res = await nzbgetCall(
          c,
          method,
          readParams(method, {
            includeHidden: params.includeHidden === true,
            from: typeof params.from === "number" ? Math.max(0, Math.floor(params.from)) : undefined,
            count: typeof params.count === "number" ? Math.min(1000, Math.max(1, Math.floor(params.count))) : undefined,
          }),
        );
        const j = parseJson(res.text) as { result?: unknown; error?: unknown } | null | undefined;
        if (j && typeof j === "object" && j.error) return `error: HTTP ${res.status} nzbget ${method}\n${JSON.stringify(j.error, null, 2)}`;
        const body =
          j && typeof j === "object" && "result" in j ? formatBody(JSON.stringify(j.result)) : formatBody(res.text);
        const text = `HTTP ${res.status} nzbget ${method}` + (body ? `\n${body}` : "");
        return isOk(res.status) ? text : `error: ${text}`;
      });
    },
  });

  regWithCtx("media_nzbget_edit", (ctx) => ({
    label: "NZBGet queue/history edit",
    description:
      "Change NZBGet queue or history items by NZBID: GroupPause, GroupResume, GroupDelete (queue), HistoryDelete, HistoryReturn (history). " +
      "Two steps, enforced: call without confirm to PREVIEW the named items; show them and ask; only in a LATER turn, after the user's explicit yes, " +
      "repeat with confirm=true. Never invent NZBs; to replace a dead release, re-search in Sonarr/Radarr.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["command", "ids"],
      properties: {
        command: { type: "string", enum: [...EDIT_COMMANDS] },
        ids: {
          type: "array",
          items: { type: "integer", minimum: 1 },
          minItems: 1,
          maxItems: 50,
          description: "NZBIDs from media_nzbget_health / media_nzbget_query.",
        },
        confirm: { type: "boolean", description: "true only in a later turn after the user confirmed. Default false = preview." },
      },
    },
    async execute(_id, params, signal) {
      return run(async (secrets) => {
        const command = params.command as EditCommand;
        if (!EDIT_COMMANDS.includes(command)) return `error: command must be one of ${EDIT_COMMANDS.join(", ")}`;
        const raw = Array.isArray(params.ids) ? params.ids : [];
        const ids = [...new Set(raw)].filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n > 0);
        if (ids.length === 0 || ids.length !== raw.length) return "error: ids must be a non-empty list of distinct positive integer NZBIDs";
        if (ids.length > 50) return "error: at most 50 ids per call";
        const action = `nzbget-edit:${command}:${[...ids].sort((x, y) => x - y).join(",")}`;
        const c = await nzbClient(signal);
        secrets.add(c.password);
        const targets = await describeEditTargets(c, command, ids);

        if (params.confirm !== true) {
          const recorded = gate.recordPreview(ctx, action);
          return [
            `PREVIEW nzbget editqueue ${command} on ${ids.length} item(s):`,
            ...targets,
            "NOT SENT",
            recorded
              ? "Show this to the user and ask. Repeat the same command and ids with confirm=true only in a later turn, after their yes."
              : "warning: this run has no session/run id, so a confirmed edit cannot be accepted from this chat.",
          ].join("\n");
        }

        const refusal = gate.checkConfirm(ctx, action);
        if (refusal) return `NOT SENT — refused: ${refusal}.`;
        gate.consume(ctx, action);
        // NZBGet v18+ signature: editqueue(Command, Param, IDs).
        const res = await nzbgetCall(c, "editqueue", [command, "", ids]);
        const j = parseJson(res.text) as { result?: unknown; error?: unknown } | null | undefined;
        const ok = isOk(res.status) && !!j && !j.error && j.result === true;
        return [
          `HTTP ${res.status} nzbget editqueue ${command} ids=${ids.join(",")}`,
          ...targets,
          j?.error ? `error: ${JSON.stringify(j.error)}` : `result: ${JSON.stringify(j?.result ?? null)}`,
          ok ? "DONE" : "NOT CONFIRMED by NZBGet",
        ].join("\n");
      });
    },
  }));
}
