import { accessSync, constants, existsSync } from "node:fs";
import type {
  OpenClawPluginApi,
  OpenClawPluginToolContext,
  OpenClawToolDefinition,
} from "openclaw/plugin-sdk/plugin-entry";
import { formatNews, newsUrl } from "./news.ts";
import { run, type RunResult } from "./run.ts";
import { resolveScope, type ServerScope } from "./scope.ts";

/**
 * dragonwilds-ops — status, logs, patch notes, backups and restarts for ONE
 * RuneScape: Dragonwilds dedicated server per agent.
 *
 * Replaces the dragonwilds-*.sh helpers those agents ran through `exec`. The
 * server is picked by the gateway-supplied agent id (tool factory context),
 * never by a tool argument: an agent without a mapping gets no tools at all,
 * and a mapped agent's tools can only ever name its own container.
 */

export const TOOL_NAMES = [
  "dragonwilds_status",
  "dragonwilds_news",
  "dragonwilds_logs",
  "dragonwilds_backup",
  "dragonwilds_restart",
] as const;

type PluginCfg = {
  dockerPath?: string;
  composePath?: string;
  steamAppId?: number;
  newsCount?: number;
  newsMaxLength?: number;
  agents?: Record<string, unknown>;
};

type Cfg = {
  docker: string;
  compose: string;
  appId: number;
  newsCount: number;
  newsMaxLength: number;
  agents: Record<string, unknown>;
};

export function resolveCfg(raw: unknown): Cfg {
  const r = (raw ?? {}) as PluginCfg;
  const int = (v: unknown, d: number) => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : d);
  return {
    docker: r.dockerPath?.trim() || "/usr/bin/docker",
    compose: r.composePath?.trim() || "/root/.openclaw/cli-plugins/docker-compose",
    appId: int(r.steamAppId, 1374490),
    newsCount: int(r.newsCount, 3),
    newsMaxLength: int(r.newsMaxLength, 1500),
    agents: r.agents && typeof r.agents === "object" ? r.agents : {},
  };
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

const errText = (r: RunResult) => (r.error ? `${r.error}\n` : "") + r.combined.trim();

/** Images that can run the copy step: alpine:3 first, else one already on the host. */
const COPY_IMAGES = ["alpine:3", "alpine/socat:latest"];

export function buildTools(cfg: Cfg, s: ServerScope): OpenClawToolDefinition[] {
  const docker = (args: string[], timeoutMs: number, signal?: AbortSignal) =>
    run(cfg.docker, args, { timeoutMs, signal });

  const scopeLine = `${s.world} (${s.container})`;

  /** Anchored filter: a bare name=dragonwilds would list every server. */
  const ps = async (signal?: AbortSignal) =>
    (
      await docker(
        ["ps", "-a", "--filter", `name=^/${s.container}$`, "--format", "table {{.Names}}\t{{.Status}}\t{{.Ports}}"],
        20_000,
        signal,
      )
    ).combined.trimEnd();

  const containerExists = async (signal?: AbortSignal) =>
    (await docker(["inspect", s.container], 20_000, signal)).code === 0;

  const inspectState = async (signal?: AbortSignal) => {
    const r = await docker(
      ["inspect", "-f", "Status={{.State.Status}} Running={{.State.Running}} Started={{.State.StartedAt}}", s.container],
      20_000,
      signal,
    );
    return r.code === 0 ? r.stdout.trim() : `inspect failed: ${errText(r)}`;
  };

  const pickImage = async (signal?: AbortSignal) => {
    for (const img of COPY_IMAGES) {
      if ((await docker(["image", "inspect", img], 20_000, signal)).code === 0) return img;
    }
    return COPY_IMAGES[0];
  };

  /** Throwaway container: `docker run --rm --entrypoint sh -v … IMG -c SCRIPT sh ARGS…` */
  const copyRun = (
    img: string,
    mounts: string[],
    script: string,
    args: string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ) =>
    docker(
      ["run", "--rm", "--entrypoint", "sh", ...mounts.flatMap((m) => ["-v", m]), img, "-c", script, "sh", ...args],
      timeoutMs,
      signal,
    );

  // ---------------------------------------------------------------- status
  const status: OpenClawToolDefinition = {
    name: "dragonwilds_status",
    label: "Dragonwilds server status",
    catalogMode: "direct-only",
    description:
      `Status of this agent's one Dragonwilds server, ${scopeLine}: container state, uptime, ` +
      "restart count, OOM flag and the last 8 log lines. Takes no arguments — there is no other server.",
    parameters: { type: "object", additionalProperties: false, properties: {} },
    async execute(_id, _params, signal) {
      const out = [`=== ${s.world} — ${s.container} ===`, await ps(signal), ""];
      if (!(await containerExists(signal))) {
        out.push("missing (container not found)");
        return textResult(out.join("\n"));
      }
      const st = await docker(
        [
          "inspect",
          "-f",
          "Status={{.State.Status}} Running={{.State.Running}} Started={{.State.StartedAt}} RestartCount={{.RestartCount}} OOM={{.State.OOMKilled}} ExitCode={{.State.ExitCode}}",
          s.container,
        ],
        20_000,
        signal,
      );
      out.push(st.code === 0 ? st.stdout.trim() : `inspect failed: ${errText(st)}`);
      out.push("-- last 8 log lines --");
      out.push((await docker(["logs", "--tail", "8", s.container], 20_000, signal)).combined.trimEnd());
      return textResult(out.join("\n"));
    },
  };

  // ------------------------------------------------------------------ news
  const news: OpenClawToolDefinition = {
    name: "dragonwilds_news",
    label: "Dragonwilds patch notes",
    catalogMode: "direct-only",
    description:
      "Official RuneScape: Dragonwilds patch notes from the Steam News API: TITLE, DATE, TAGS, " +
      "RESTART_SERVERS (whether the post says dedicated servers need a restart), URL and BODY, newest first. " +
      `Use this for any 'latest update / patch notes / do we need a restart' question. News is game-wide; the only server you may act on is ${scopeLine}.`,
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        count: {
          type: "integer",
          minimum: 1,
          maximum: 10,
          description: `How many posts, newest first (default ${cfg.newsCount}).`,
        },
      },
    },
    async execute(_id, params: { count?: unknown }, signal) {
      const count =
        typeof params.count === "number" && Number.isInteger(params.count)
          ? Math.min(10, Math.max(1, params.count))
          : cfg.newsCount;
      const banner =
        `SCOPE: patch notes are game-wide. The only server you may restart or discuss\n` +
        `       is ${scopeLine}.\n`;
      const timeout = AbortSignal.timeout(20_000);
      let res: Response;
      try {
        res = await fetch(newsUrl(cfg.appId, count, cfg.newsMaxLength), {
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      } catch (e) {
        return textResult(`${banner}\nerror: Steam News API unreachable (${e instanceof Error ? e.message : String(e)})`);
      }
      if (!res.ok) return textResult(`${banner}\nerror: Steam News API answered HTTP ${res.status}`);
      let payload: unknown;
      try {
        payload = await res.json();
      } catch {
        return textResult(`${banner}\nerror: Steam News API returned a non-JSON body`);
      }
      return textResult(`${banner}\n${formatNews(payload)}`);
    },
  };

  // ------------------------------------------------------------------ logs
  const logs: OpenClawToolDefinition = {
    name: "dragonwilds_logs",
    label: "Dragonwilds server logs",
    catalogMode: "direct-only",
    description:
      `Recent log lines from ${scopeLine}, optionally filtered by a case-insensitive regex ` +
      "(e.g. 'connect|login|join|player|disconnect'). A filter that matches nothing is NORMAL, " +
      "not a server error — tell the user calmly that there were no matching lines.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        tail: {
          type: "integer",
          minimum: 1,
          maximum: 2000,
          description: "How many of the newest log lines to read (default 80).",
        },
        filter: {
          type: "string",
          maxLength: 200,
          description: "Optional case-insensitive regex; only matching lines are returned.",
        },
      },
    },
    async execute(_id, params: { tail?: unknown; filter?: unknown }, signal) {
      let tail = 80;
      if (params.tail !== undefined) {
        if (typeof params.tail !== "number" || !Number.isInteger(params.tail) || params.tail < 1)
          return textResult("error: tail must be a positive whole number");
        tail = Math.min(2000, params.tail);
      }
      const filter = typeof params.filter === "string" ? params.filter.trim() : "";
      let re: RegExp | undefined;
      if (filter) {
        if (filter.length > 200) return textResult("error: filter is longer than 200 characters");
        try {
          re = new RegExp(filter, "i");
        } catch (e) {
          return textResult(`error: invalid filter regex (${e instanceof Error ? e.message : String(e)})`);
        }
      }
      if (!(await containerExists(signal))) return textResult(`error: Container not found: ${s.container}`);

      const st = await docker(
        ["inspect", "-f", "{{.State.Status}} running={{.State.Running}} started={{.State.StartedAt}}", s.container],
        20_000,
        signal,
      );
      const head = `=== ${s.world} — ${s.container} (${st.code === 0 ? st.stdout.trim() : "unknown"}) tail=${tail} filter=${filter || "none"} ===`;

      const r = await docker(["logs", "--tail", String(tail), s.container], 30_000, signal);
      if (r.code !== 0) return textResult(`${head}\nerror: docker logs failed for ${s.container}\n${errText(r)}`);

      if (!re) return textResult(`${head}\n${r.combined.trimEnd()}\n\n=== end (${tail} lines requested) ===`);

      const matches = r.combined.split(/\r?\n/).filter((l) => l && re!.test(l));
      if (!matches.length)
        return textResult(
          `${head}\n(no lines matched filter: ${filter})\n` +
            "Hint: empty filter result is normal — not a server error. Report that to the user calmly.",
        );
      return textResult(`${head}\n${matches.join("\n")}\n\n=== matched ${matches.length} line(s) for /${filter}/i ===`);
    },
  };

  // ---------------------------------------------------------------- backup
  const backupList = async (signal?: AbortSignal) => {
    const img = await pickImage(signal);
    const out = [`=== backups for ${s.world} (${s.container}) ===`];
    const ls = await copyRun(img, [`${s.backupDir}:/dst`], "ls -lht /dst 2>/dev/null | head -30 || true", [], 60_000, signal);
    out.push(ls.code === 0 ? ls.stdout.trimEnd() : `error listing backups: ${errText(ls)}`);
    out.push(
      "",
      "SaveGames_* dirs are the game's own scheduled backups (daily 04:00 + after",
      "update). *.tar.gz are on-demand ones taken through dragonwilds_backup create.",
      "Backups older than 7 days are removed; the newest one is always kept.",
      `host: ${s.backupDir}`,
    );
    if (s.copypartyUrl) out.push(`copyparty: ${s.copypartyUrl}`);
    // The scheduled daily backup waits for an empty server; on a busy world it
    // can defer for days, so surface how stale it actually is.
    const last = await copyRun(
      img,
      [`${s.serverDir}:/srv:ro`],
      "cat /srv/.last_backup_date 2>/dev/null || echo unknown",
      [],
      60_000,
      signal,
    );
    const lastDate = last.code === 0 ? last.stdout.trim() || "unknown" : "unknown";
    out.push(
      `last scheduled daily backup: ${lastDate} (today is ${new Date().toISOString().slice(0, 10)})`,
      "If that date is not recent, the daily backup has been deferring because",
      "players were online — take one now with dragonwilds_backup action=create.",
    );
    return out.join("\n");
  };

  const backupCreate = async (signal?: AbortSignal) => {
    if (!(await containerExists(signal))) return `error: Container not found: ${s.container}`;
    const running = await docker(["inspect", "-f", "{{.State.Running}}", s.container], 20_000, signal);
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const file = `${s.container}-saved-${stamp}.tar.gz`;
    const img = await pickImage(signal);

    const out = [
      `=== backup ${s.world} (${s.container}) ===`,
      `source (host): ${s.savePath}`,
      `target (host): ${s.backupDir}/${file}`,
    ];
    if (running.stdout.trim() === "true")
      out.push(
        "note: server is RUNNING — this is a hot copy. The game writes its save",
        "      periodically and on graceful stop, so a backup taken shortly after",
        "      a restart is the cleanest. Good enough for routine safety copies.",
      );
    out.push("");

    // /agent is the agent's own workspace — the only place OpenClaw can read the
    // result from, and so the only way it can attach the file to Discord.
    const tar = await copyRun(
      img,
      [`${s.savePath}:/src:ro`, `${s.backupDir}:/dst`, `${s.agentBackupHost}:/agent`],
      'set -eu; cd /src && tar czf "/dst/$1" . && cp "/dst/$1" "/agent/$1" && ls -lh "/dst/$1"',
      [file],
      15 * 60_000,
      signal,
    );
    if (tar.code !== 0) {
      out.push(`BACKUP FAILED: ${errText(tar)}`);
      return out.join("\n");
    }
    out.push(tar.combined.trimEnd(), "", "=== pruning ===");

    const prune = await copyRun(
      img,
      [`${s.backupDir}:/dst`, `${s.agentBackupHost}:/agent`],
      [
        "set -eu",
        "prune() {",
        '  cd "$1" || return 0',
        '  ls -1t -- "$3"-saved-*.tar.gz 2>/dev/null | tail -n +$(($2 + 1)) \\',
        '    | while read -r f; do echo "  removing old: $1/$f"; rm -f -- "$f"; done',
        '  echo "  kept in $1: $(ls -1 -- "$3"-saved-*.tar.gz 2>/dev/null | wc -l)"',
        "}",
        'prune /dst "$1" "$3"',
        'prune /agent "$2" "$3"',
      ].join("\n"),
      [String(s.keepBackups), String(s.agentBackupKeep), s.container],
      120_000,
      signal,
    );
    out.push(prune.code === 0 ? prune.combined.trimEnd() : `prune failed (backup itself is fine): ${errText(prune)}`);

    // Sized inside a throwaway container — the host path is not visible from the gateway.
    const size = await copyRun(img, [`${s.agentBackupHost}:/agent`], 'wc -c < "/agent/$1"', [file], 60_000, signal);
    const bytes = size.code === 0 ? Number.parseInt(size.stdout.trim(), 10) : Number.NaN;
    const sizeMb = Number.isFinite(bytes) ? (bytes / 1048576).toFixed(1) : "?";

    out.push(
      "",
      "=== Discord ===",
      `attachable copy: ${s.agentBackupInner}/${file}  (${sizeMb} MB, guild limit ${s.discordMaxMb} MB)`,
    );
    if (sizeMb !== "?" && Number(sizeMb) > s.discordMaxMb)
      out.push("TOO LARGE to attach — send the copyparty link instead:", `  ${s.copypartyUrl ?? "<copyparty>"}`);
    else out.push("small enough to attach — see AGENTS.md 'Attaching a backup in Discord'.");
    out.push(
      "",
      "Backup complete. Restoring is a Patrick-on-Tower job — it means stopping the",
      "server and replacing live save files, which this tool deliberately cannot do.",
    );
    return out.join("\n");
  };

  const backup: OpenClawToolDefinition = {
    name: "dragonwilds_backup",
    label: "Dragonwilds save backup",
    catalogMode: "direct-only",
    description:
      `Back up the save data of ${scopeLine}, or list existing backups. ` +
      "action=create (default) tars the save dir into the backup folder (copyparty) and drops an attachable copy " +
      "in this agent's workspace, reporting its path and whether it fits Discord's upload limit. " +
      "action=list shows backups newest first and how stale the scheduled daily backup is. Restore is not possible here.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["create", "list"], description: "create (default) or list" },
      },
    },
    async execute(_id, params: { action?: unknown }, signal) {
      const action = params.action ?? "create";
      if (action === "create") return textResult(await backupCreate(signal));
      if (action === "list") return textResult(await backupList(signal));
      return textResult("error: action must be create or list");
    },
  };

  // --------------------------------------------------------------- restart
  const doRestart = async (out: string[], signal?: AbortSignal) => {
    if (!(await containerExists(signal))) {
      out.push(`error: Container not found: ${s.container}`);
      return false;
    }
    out.push(`=== restart ${s.container} — ${s.world} (stop -t 120; SteamCMD on next start) ===`);
    const stop = await docker(["stop", "-t", "120", s.container], 180_000, signal);
    if (stop.code !== 0) {
      out.push(`docker stop failed: ${errText(stop)}`);
      return false;
    }
    out.push(stop.combined.trimEnd());
    const start = await docker(["start", s.container], 120_000, signal);
    if (start.code !== 0) {
      out.push(`docker start failed — the server is STOPPED: ${errText(start)}`);
      return false;
    }
    out.push(start.combined.trimEnd(), await inspectState(signal));
    return true;
  };

  const composeUsable = async (signal?: AbortSignal) => {
    try {
      accessSync(cfg.compose, constants.X_OK);
    } catch {
      return false;
    }
    return (await run(cfg.compose, ["version"], { timeoutMs: 20_000, signal })).code === 0;
  };

  const doRecreate = async (out: string[], signal?: AbortSignal) => {
    if (!(await composeUsable(signal))) {
      out.push(`WARN: docker compose unavailable — falling back to restart for ${s.container}`);
      return doRestart(out, signal);
    }
    const file = `${s.composeDir}/docker-compose.yml`;
    if (!existsSync(file)) {
      out.push(`error: Compose file missing: ${file}`);
      return false;
    }
    out.push(`=== force-recreate ${s.container} — ${s.world} (${s.composeDir}) ===`);
    // The compose binary run standalone is the same CLI plugin `docker compose`
    // uses; project name and override files come from the dir, as before.
    const up = await run(cfg.compose, ["up", "-d", "--force-recreate"], {
      cwd: s.composeDir,
      timeoutMs: 15 * 60_000,
      signal,
    });
    out.push(up.combined.trimEnd());
    if (up.code !== 0) {
      out.push(`compose up failed: ${up.error ?? `exit ${up.code}`}`);
      return false;
    }
    out.push(await inspectState(signal));
    return true;
  };

  const restart: OpenClawToolDefinition = {
    name: "dragonwilds_restart",
    label: "Dragonwilds server restart",
    catalogMode: "direct-only",
    description:
      `Restart ${scopeLine}. mode=restart (default): graceful stop (120 s) and start; SteamCMD updates the game ` +
      "on start, so use this for game patches. mode=recreate: docker compose up -d --force-recreate, only for image or " +
      "environment changes (falls back to restart if compose is unavailable). Players are disconnected either way.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        mode: { type: "string", enum: ["restart", "recreate"], description: "restart (default) or recreate" },
      },
    },
    async execute(_id, params: { mode?: unknown }, signal) {
      const mode = params.mode ?? "restart";
      if (mode !== "restart" && mode !== "recreate") return textResult("error: mode must be restart or recreate");
      const out: string[] = [];
      const ok = mode === "restart" ? await doRestart(out, signal) : await doRecreate(out, signal);
      out.push("", "=== post status ===", await ps(signal));
      if (!ok) out.unshift("FAILED — see below.");
      return textResult(out.join("\n"));
    },
  };

  return [status, news, logs, backup, restart];
}

export default function register(api: OpenClawPluginApi) {
  const cfg = resolveCfg(api.pluginConfig);
  const bound = Object.keys(cfg.agents);
  api.logger?.info?.(`[dragonwilds-ops] agents=${bound.join(",") || "(none)"}`);
  for (const id of bound) {
    const r = resolveScope(cfg.agents, id);
    if (!r.ok) api.logger?.warn?.(`[dragonwilds-ops] ${r.reason}`);
  }
  const warned = new Set<string>();

  api.registerTool(
    (ctx: OpenClawPluginToolContext) => {
      // The agent id comes from the gateway (session key → agent), not the model.
      const scope = resolveScope(cfg.agents, ctx?.agentId);
      if (!scope.ok) {
        // Only bound agents get these tools. Log invalid entries once; an
        // unmapped agent simply has no Dragonwilds tools.
        if (bound.length && !warned.has(scope.reason) && /invalid/.test(scope.reason)) {
          warned.add(scope.reason);
          api.logger?.warn?.(`[dragonwilds-ops] refusing: ${scope.reason}`);
        }
        return null;
      }
      return buildTools(cfg, scope.server);
    },
    { names: [...TOOL_NAMES] },
  );
}
