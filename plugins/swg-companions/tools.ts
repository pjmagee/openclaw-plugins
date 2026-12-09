import { execFile } from "node:child_process";
import type { OpenClawToolDefinition } from "openclaw/plugin-sdk/plugin-entry";
import {
  CompanionClient,
  ManagerClientError,
  redactText,
  type FollowOneResult,
  type PartyResult,
} from "./client.js";
import { formatPayload } from "./format.js";

/**
 * Prepended to every tool description. The plugin drives the companions'
 * own clients. swg.mjs is the GM console: it changes the world.
 */
const HINT =
  "Use this for a companion's own client (the character walks, talks, invites, follows). " +
  "Skills, items, credits, teleport, and spawns are world changes: use swg.mjs, not this tool.";

export interface CompanionSettings {
  baseUrl: string;
  tokenCommand: string;
  timeoutMs: number;
  /** Test seam. Defaults to tokenCommand, then COMPANION_MANAGER_TOKEN. */
  resolveToken?: (command: string) => Promise<string>;
  fetchImpl?: typeof fetch;
}

type PluginCfg = {
  baseUrl?: string;
  tokenCommand?: string;
  timeoutMs?: number;
};

export function resolveSettings(raw: unknown): CompanionSettings {
  const cfg = (raw ?? {}) as PluginCfg;
  return {
    baseUrl: (typeof cfg.baseUrl === "string" && cfg.baseUrl.trim()
      ? cfg.baseUrl.trim()
      : "http://127.0.0.1:8787"
    ).replace(/\/+$/, ""),
    tokenCommand: typeof cfg.tokenCommand === "string" ? cfg.tokenCommand.trim() : "",
    timeoutMs: typeof cfg.timeoutMs === "number" && cfg.timeoutMs > 0 ? cfg.timeoutMs : 30_000,
  };
}

export async function defaultResolveToken(command: string): Promise<string> {
  const value = command ? await runCommand(command) : (process.env.COMPANION_MANAGER_TOKEN ?? "").trim();
  if (!value) {
    throw new ManagerClientError(
      "no companion manager token (set plugins.entries.swg-companions.config.tokenCommand or COMPANION_MANAGER_TOKEN)",
      "config",
    );
  }
  return value;
}

function runCommand(command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("sh", ["-c", command], { timeout: 20_000, maxBuffer: 64 * 1024 }, (err, stdout) => {
      // stdout and stderr can be the token. Never attach them to the error.
      if (err) reject(new ManagerClientError("tokenCommand failed", "config"));
      else resolve(stdout.trim());
    });
  });
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

async function run(
  settings: CompanionSettings,
  signal: AbortSignal | undefined,
  fn: (client: CompanionClient) => Promise<string>,
) {
  const resolveToken = settings.resolveToken ?? defaultResolveToken;
  let token = "";
  try {
    token = await resolveToken(settings.tokenCommand);
    const client = new CompanionClient({
      baseUrl: settings.baseUrl,
      token,
      timeoutMs: settings.timeoutMs,
      signal,
      fetchImpl: settings.fetchImpl,
    });
    return textResult(await fn(client));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return textResult(`error: ${redactText(message, token)}`);
  }
}

type Mode =
  | { kind: "one"; name: string }
  | { kind: "many"; names: string[] }
  | { kind: "all" };

function selection(params: { companion?: string; companions?: unknown; all?: boolean }, allowMany: boolean): Mode | string {
  const one = typeof params.companion === "string" ? params.companion.trim() : "";
  const many = Array.isArray(params.companions) ? cleanNames(params.companions) : [];
  if (typeof many === "string") return many;
  const all = params.all === true;
  const chosen = [Boolean(one), many.length > 0, all].filter(Boolean).length;
  if (chosen !== 1) {
    return allowMany
      ? "pass exactly one of companion, companions, or all"
      : "pass exactly one of companion or all";
  }
  if (!allowMany && many.length > 0) return "pass exactly one of companion or all";
  if (one) return { kind: "one", name: one };
  if (many.length > 0) return { kind: "many", names: many };
  return { kind: "all" };
}

function cleanNames(values: unknown[]): string[] | string {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string") return "companions must be an array of names";
    const name = value.trim();
    if (!name) return "companion name is empty";
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }
  return names;
}

function rethrowIfDown(err: unknown): void {
  if (
    err instanceof ManagerClientError &&
    (err.kind === "unreachable" || err.kind === "timeout" || err.kind === "auth" || err.kind === "cancelled")
  ) {
    throw err;
  }
}

async function eachName(
  names: string[],
  fn: (name: string) => Promise<string>,
): Promise<string> {
  const blocks: string[] = [];
  for (const name of names) {
    try {
      blocks.push(await fn(name));
    } catch (err) {
      rethrowIfDown(err);
      const message = err instanceof Error ? err.message : String(err);
      blocks.push(`error: ${name}: ${message}`);
    }
  }
  return blocks.join("\n\n");
}

function asOptions(value: unknown): Record<string, unknown> | undefined | string {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return "options must be an object";
  return value as Record<string, unknown>;
}

function formatOne(result: FollowOneResult, commandCmd: "follow" | "stop"): string {
  if (result.via === "error") return `${result.name}: error: ${result.error ?? "failed"}`;
  const via =
    result.via === "endpoint"
      ? "endpoint"
      : commandCmd === "follow"
        ? 'command {"cmd":"follow","target":<leader>}'
        : 'command {"cmd":"stop"}';
  return `${result.name}: ${via}\n${formatPayload(result.body)}`;
}

function formatParty(action: string, result: PartyResult, commandCmd: "follow" | "stop"): string {
  if (result.via === "endpoint") return `${action} via party endpoint\n${formatPayload(result.body)}`;
  const lines = (result.results ?? []).map((item) => formatOne(item, commandCmd));
  return `${action} via per-companion fallback (party route returned 404)\n\n${lines.join("\n\n") || "no companions"}`;
}

export function createCompanionTools(settings: CompanionSettings): OpenClawToolDefinition[] {
  return [
    {
      name: "swg_companions_list",
      label: "List SWG companions",
      description:
        `${HINT} List companions with online/offline, profile, leader, where they are, group, and what the profile is doing. ` +
        "Pass companion to read one character.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          companion: { type: "string", description: "First name. Omit for every companion." },
        },
      },
      async execute(_id, params: { companion?: string }, signal) {
        const name = (params.companion ?? "").trim();
        return run(settings, signal, async (client) =>
          formatPayload(name ? await client.get(name) : await client.list()),
        );
      },
    },
    {
      name: "swg_companions_start",
      label: "Start SWG companions",
      description:
        `${HINT} Log in one companion, several, or all of them. ` +
        "Pass exactly one of companion, companions, or all. Starting someone already up is a no-op.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          companion: { type: "string", description: "First name of one companion." },
          companions: {
            type: "array",
            items: { type: "string" },
            description: "First names to start, in order.",
          },
          all: { type: "boolean", description: "Start every companion (the manager staggers the logins)." },
        },
      },
      async execute(_id, params: { companion?: string; companions?: unknown; all?: boolean }, signal) {
        const mode = selection(params, true);
        if (typeof mode === "string") return textResult(`error: ${mode}`);
        return run(settings, signal, async (client) => {
          if (mode.kind === "all") return formatPayload(await client.startAll());
          if (mode.kind === "one") return formatPayload(await client.start(mode.name));
          return eachName(mode.names, async (name) => formatPayload(await client.start(name)));
        });
      },
    },
    {
      name: "swg_companions_stop",
      label: "Stop SWG companions",
      description:
        `${HINT} Log out one companion, or all of them. This is logout, not "stop following". ` +
        "Pass exactly one of companion or all.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          companion: { type: "string", description: "First name to log out." },
          all: { type: "boolean", description: "Log out every companion." },
        },
      },
      async execute(_id, params: { companion?: string; all?: boolean }, signal) {
        const mode = selection(params, false);
        if (typeof mode === "string") return textResult(`error: ${mode}`);
        return run(settings, signal, async (client) => {
          if (mode.kind === "all") return formatPayload(await client.stopAll());
          if (mode.kind === "one") return formatPayload(await client.stop(mode.name));
          return "error: pass companion or all";
        });
      },
    },
    {
      name: "swg_companions_profile",
      label: "Set companion profile",
      description:
        `${HINT} Set a companion's behaviour profile (entertainer, idle, follower, or combat) and optional profile options. ` +
        "Applies immediately when that client is up. Example options for an entertainer: " +
        '{"performance":"music","piece":"jazz"}.',
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["companion", "profile"],
        properties: {
          companion: { type: "string", description: "First name." },
          profile: { type: "string", description: "Profile name: entertainer, idle, follower, or combat." },
          options: {
            type: "object",
            additionalProperties: true,
            description: "Profile settings. Omit to leave the current options in place.",
          },
        },
      },
      async execute(_id, params: { companion?: string; profile?: string; options?: unknown }, signal) {
        const name = (params.companion ?? "").trim();
        const profile = (params.profile ?? "").trim();
        if (!name || !profile) return textResult("error: companion and profile are required");
        const options = asOptions(params.options);
        if (typeof options === "string") return textResult(`error: ${options}`);
        return run(settings, signal, async (client) =>
          formatPayload(await client.setProfile(name, profile, options)),
        );
      },
    },
    {
      name: "swg_companions_leader",
      label: "Set companion leader",
      description:
        `${HINT} Set the group leader a companion follows and accepts invites from. One first name.`,
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["companion", "leader"],
        properties: {
          companion: { type: "string", description: "Companion first name." },
          leader: { type: "string", description: "Leader first name." },
        },
      },
      async execute(_id, params: { companion?: string; leader?: string }, signal) {
        const name = (params.companion ?? "").trim();
        const leader = (params.leader ?? "").trim();
        if (!name || !leader) return textResult("error: companion and leader are required");
        return run(settings, signal, async (client) => formatPayload(await client.setLeader(name, leader)));
      },
    },
    {
      name: "swg_companions_command",
      label: "Companion client command",
      description:
        `${HINT} Escape hatch: send one raw client control object. body.cmd is required ` +
        '(for example {"cmd":"command","name":"flourish","args":"1"}). logout is rejected; use swg_companions_stop.',
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["companion", "body"],
        properties: {
          companion: { type: "string", description: "First name." },
          body: {
            type: "object",
            additionalProperties: true,
            required: ["cmd"],
            description: "Control object forwarded to the client. The manager assigns id.",
            properties: {
              cmd: { type: "string" },
              name: { type: "string", description: "Slash-command name when cmd is command." },
              args: { type: "string" },
              target: { type: "string" },
              text: { type: "string" },
              to: { type: "string" },
              resultTimeoutMs: { type: "number", description: "How long to wait for commandResult. 0 returns on the reply." },
            },
          },
        },
      },
      async execute(_id, params: { companion?: string; body?: unknown }, signal) {
        const name = (params.companion ?? "").trim();
        if (!name) return textResult("error: companion is required");
        if (!params.body || typeof params.body !== "object" || Array.isArray(params.body)) {
          return textResult("error: body must be an object with cmd");
        }
        return run(settings, signal, async (client) =>
          JSON.stringify(await client.command(name, params.body as Record<string, unknown>), null, 2),
        );
      },
    },
    {
      name: "swg_companions_follow",
      label: "Companions follow",
      description:
        `${HINT} Have the party follow a leader, or only the companions you name. ` +
        "Uses the manager follow routes, and falls back to a client follow command when those routes are not deployed yet.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["leader"],
        properties: {
          leader: { type: "string", description: "First name to follow." },
          companions: {
            type: "array",
            items: { type: "string" },
            description: "Companions that should follow. Omit for the whole party.",
          },
        },
      },
      async execute(_id, params: { leader?: string; companions?: unknown }, signal) {
        const leader = (params.leader ?? "").trim();
        if (!leader) return textResult("error: leader is required");
        if (params.companions !== undefined && !Array.isArray(params.companions)) {
          return textResult("error: companions must be an array of names");
        }
        const names = Array.isArray(params.companions) ? cleanNames(params.companions) : null;
        if (typeof names === "string") return textResult(`error: ${names}`);
        if (names && names.length === 0) return textResult("error: companions is empty; omit it to move the whole party");
        return run(settings, signal, async (client) => {
          if (!names) return formatParty(`follow ${leader}`, await client.partyFollow(leader), "follow");
          const blocks = await eachName(names, async (name) => formatOne(await client.follow(name, leader), "follow"));
          return blocks;
        });
      },
    },
    {
      name: "swg_companions_stop_follow",
      label: "Companions stop following",
      description:
        `${HINT} Stop following. Omit companions to stop the whole party. This does not log them out.`,
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          companions: {
            type: "array",
            items: { type: "string" },
            description: "Companions that should stop. Omit for the whole party.",
          },
        },
      },
      async execute(_id, params: { companions?: unknown }, signal) {
        if (params.companions !== undefined && !Array.isArray(params.companions)) {
          return textResult("error: companions must be an array of names");
        }
        const names = Array.isArray(params.companions) ? cleanNames(params.companions) : null;
        if (typeof names === "string") return textResult(`error: ${names}`);
        if (names && names.length === 0) return textResult("error: companions is empty; omit it to stop the whole party");
        return run(settings, signal, async (client) => {
          if (!names) return formatParty("stop follow", await client.partyStop(), "stop");
          return eachName(names, async (name) => formatOne(await client.stopFollow(name), "stop"));
        });
      },
    },
    {
      name: "swg_companions_chat",
      label: "Companion chat",
      description:
        `${HINT} Have a companion speak. channel "say" is spatial chat, "tell" is a private tell (pass to), ` +
        '"group" is group chat.',
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["companion", "channel", "text"],
        properties: {
          companion: { type: "string", description: "First name of the speaker." },
          channel: { type: "string", enum: ["say", "tell", "group"], description: "say, tell, or group." },
          text: { type: "string", description: "What they should say." },
          to: { type: "string", description: "Recipient first name. Required for tell." },
        },
      },
      async execute(_id, params: { companion?: string; channel?: string; text?: string; to?: string }, signal) {
        const name = (params.companion ?? "").trim();
        const text = (params.text ?? "").trim();
        if (!name || !text) return textResult("error: companion and text are required");
        let body: Record<string, unknown>;
        if (params.channel === "say") body = { cmd: "say", text };
        else if (params.channel === "group") body = { cmd: "groupChat", text };
        else if (params.channel === "tell") {
          const to = (params.to ?? "").trim();
          if (!to) return textResult("error: tell requires to (the character to whisper)");
          body = { cmd: "tell", to, text };
        } else return textResult('error: channel must be "say", "tell", or "group"');
        return run(settings, signal, async (client) => JSON.stringify(await client.command(name, body), null, 2));
      },
    },
    {
      name: "swg_companions_invite",
      label: "Companion invite",
      description: `${HINT} Have a companion /invite a player into their group.`,
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["companion", "player"],
        properties: {
          companion: { type: "string", description: "Companion first name." },
          player: { type: "string", description: "Player first name to invite." },
        },
      },
      async execute(_id, params: { companion?: string; player?: string }, signal) {
        const name = (params.companion ?? "").trim();
        const player = (params.player ?? "").trim();
        if (!name || !player) return textResult("error: companion and player are required");
        return run(settings, signal, async (client) =>
          JSON.stringify(
            await client.command(name, { cmd: "command", name: "invite", target: player, args: "" }),
            null,
            2,
          ),
        );
      },
    },
  ];
}
