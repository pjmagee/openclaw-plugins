/**
 * Agent → server scope. This is the security point of the plugin.
 *
 * Every OpenClaw agent that may use these tools is bound to exactly one game
 * server in plugins.entries.dragonwilds-ops.config.agents. The server is looked
 * up from the agent id the gateway puts in the tool-factory context — never
 * from anything the model sends. No tool takes a server argument, so there is
 * nothing for a prompt to aim at another guild's server.
 */

export type ServerScope = {
  /** The agent id this scope was resolved for. */
  agentId: string;
  /** Docker container name of the game server. */
  container: string;
  /** Display name of the world, e.g. "PBIGS WORLD". */
  world: string;
  /** Compose project dir as the gateway sees it (for recreate). */
  composeDir: string;
  /** HOST path of the server dir (holds .last_backup_date). */
  serverDir: string;
  /** HOST path of the save dir that gets tarred. */
  savePath: string;
  /** HOST path of the backup dir (the game's own scheduled backups land here too). */
  backupDir: string;
  /** HOST path of the agent-workspace backups dir (second copy, attachable). */
  agentBackupHost: string;
  /** The same dir as the gateway sees it — what goes in a message filePath. */
  agentBackupInner: string;
  /** On-demand backups kept in backupDir at create time. */
  keepBackups: number;
  /** On-demand backups kept in the agent workspace copy. */
  agentBackupKeep: number;
  /** Public link to the backup dir, offered when a file is too big to attach. */
  copypartyUrl?: string;
  /** Discord upload ceiling for this guild, in MB. */
  discordMaxMb: number;
};

export type ScopeResult =
  | { ok: true; server: ServerScope }
  | { ok: false; reason: string };

type RawServer = Partial<Record<keyof ServerScope, unknown>>;

// Container names go into docker argv and backup file names; keep them plain.
const CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/**
 * Host paths become `-v <path>:/x` arguments. Absolute, and none of the
 * characters that change what `-v` means (`:` `,`) or that have no business in
 * a path (quotes, newlines, NUL).
 */
function isSafeAbsPath(v: unknown): v is string {
  return (
    typeof v === "string" &&
    v.startsWith("/") &&
    !v.includes("..") &&
    !/[:,'"`\\\n\r\0]/.test(v)
  );
}

function posInt(v: unknown, fallback: number, min = 1): number {
  return typeof v === "number" && Number.isInteger(v) && v >= min ? v : fallback;
}

export function normalizeAgentId(id: unknown): string {
  return typeof id === "string" ? id.trim().toLowerCase() : "";
}

/** Validate one server entry. Returns the problems, or the parsed scope. */
export function parseServer(
  agentId: string,
  raw: unknown,
): { ok: true; server: ServerScope } | { ok: false; problems: string[] } {
  const r = (raw ?? {}) as RawServer;
  const problems: string[] = [];
  if (typeof r.container !== "string" || !CONTAINER_RE.test(r.container))
    problems.push("container must be a plain container name");
  if (typeof r.world !== "string" || !r.world.trim()) problems.push("world is required");
  for (const k of [
    "composeDir",
    "serverDir",
    "savePath",
    "backupDir",
    "agentBackupHost",
    "agentBackupInner",
  ] as const) {
    if (!isSafeAbsPath(r[k])) problems.push(`${k} must be an absolute path without : , quotes or ..`);
  }
  if (r.copypartyUrl !== undefined && (typeof r.copypartyUrl !== "string" || !/^https?:\/\//.test(r.copypartyUrl)))
    problems.push("copypartyUrl must be an http(s) URL");
  if (problems.length) return { ok: false, problems };
  return {
    ok: true,
    server: {
      agentId,
      container: r.container as string,
      world: (r.world as string).trim(),
      composeDir: (r.composeDir as string).replace(/\/+$/, ""),
      serverDir: r.serverDir as string,
      savePath: r.savePath as string,
      backupDir: r.backupDir as string,
      agentBackupHost: r.agentBackupHost as string,
      agentBackupInner: (r.agentBackupInner as string).replace(/\/+$/, ""),
      keepBackups: posInt(r.keepBackups, 10),
      agentBackupKeep: posInt(r.agentBackupKeep, 2),
      copypartyUrl: r.copypartyUrl as string | undefined,
      discordMaxMb: typeof r.discordMaxMb === "number" && r.discordMaxMb > 0 ? r.discordMaxMb : 10,
    },
  };
}

/**
 * Resolve the calling agent's one server. Refuses (ok:false) when the agent id
 * is missing, unmapped, or its entry is invalid. Keys are matched after the
 * same trim+lowercase the gateway applies to agent ids.
 */
export function resolveScope(agents: unknown, agentId: unknown): ScopeResult {
  const id = normalizeAgentId(agentId);
  if (!id) return { ok: false, reason: "no agent id in the tool context" };
  if (!agents || typeof agents !== "object" || Array.isArray(agents))
    return { ok: false, reason: "plugin config has no agents map" };
  const entry = Object.entries(agents as Record<string, unknown>).find(
    ([k]) => normalizeAgentId(k) === id,
  );
  if (!entry) return { ok: false, reason: `agent "${id}" is not bound to any Dragonwilds server` };
  const parsed = parseServer(id, entry[1]);
  if (!parsed.ok)
    return { ok: false, reason: `agent "${id}" has an invalid server entry: ${parsed.problems.join("; ")}` };
  return parsed;
}
