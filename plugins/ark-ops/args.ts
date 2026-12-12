/**
 * Argument checks for the `asa` tool. asa.mjs does the real validation (it refuses
 * unknown commands, bad keys, protected settings, destructive actions without
 * --yes); this layer only keeps the two commands that are not the agent's out of
 * reach and rejects input that could never be a valid command line.
 */

/** asa.mjs top-level commands the agent may run. */
export const COMMANDS = [
  "help",
  "status",
  "players",
  "logs",
  "config",
  "mods",
  "backup",
  "update",
  "news",
  "wait-ready",
  "rcon",
  "event",
  "launch",
  "map",
  "catalog",
  "restart",
  "limits",
  "stop",
  "start",
] as const;

/** Commands that can take minutes: they stop, start or wait for the server. */
const LONG = new Set(["restart", "stop", "start", "wait-ready", "map", "event", "launch", "update", "backup", "mods", "config"]);

export const MAX_ARGS = 60;
export const MAX_ARG_LENGTH = 4000;

export type CheckedArgs = { ok: true; args: string[]; command: string; mayBeLong: boolean } | { ok: false; error: string };

export function checkArgs(raw: unknown): CheckedArgs {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: 'args must be a non-empty list of words, e.g. ["status"] or ["config", "get", "gus", "ServerSettings", "XPMultiplier"]' };
  }
  if (raw.length > MAX_ARGS) return { ok: false, error: `at most ${MAX_ARGS} args` };
  const args: string[] = [];
  for (const a of raw) {
    if (typeof a !== "string") return { ok: false, error: "every arg must be a string" };
    if (a.length > MAX_ARG_LENGTH) return { ok: false, error: `an arg is longer than ${MAX_ARG_LENGTH} characters` };
    if (a.includes("\0")) return { ok: false, error: "args cannot contain NUL" };
    args.push(a);
  }
  const command = args[0].trim().toLowerCase();
  if (command === "watchdog") {
    return { ok: false, error: "REFUSED — watchdog is run by Tower every 5 minutes, not by the agent." };
  }
  if (command === "catalog" && args[1]?.trim().toLowerCase() === "build") {
    return { ok: false, error: "REFUSED — catalog build is a maintainer step (it rewrites the plugin's settings catalog)." };
  }
  if (!(COMMANDS as readonly string[]).includes(command)) {
    return { ok: false, error: `unknown command '${args[0]}'. Commands: ${COMMANDS.join(", ")}. Run ["help"] for the full list.` };
  }
  args[0] = command;
  return { ok: true, args, command, mayBeLong: LONG.has(command) };
}

/** Keep the end of long output: the result and REPORT lines are at the bottom. */
export function tail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const cut = text.length - maxChars;
  const nl = text.indexOf("\n", cut);
  return `[… ${cut} earlier characters cut]\n` + text.slice(nl >= 0 && nl - cut < 200 ? nl + 1 : cut);
}
