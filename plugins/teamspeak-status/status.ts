/**
 * Who is connected to a TeamSpeak 3 server, worked out from the server's own
 * log files. Pure logic plus one injected `docker` runner, so the tests can
 * feed it canned output.
 *
 * Deliberately no ServerQuery: no login, no credential, nothing to leak. The
 * price is that it only knows connect/disconnect events, not channels, mute
 * state or who is talking.
 */

/** ts3server_<yyyy-mm-dd__hh_mm_ss.micro>_<vserver>.log — one stamp per server start. */
export const LOG_NAME = /^ts3server_(\d{4}-\d{2}-\d{2}__\d{2}_\d{2}_\d{2}\.\d+)_(\d+)\.log$/;

export type Person = { nick: string; since: string };

/** Runs `docker <args>` and resolves with stdout; rejects on failure or timeout. */
export type DockerRunner = (args: string[]) => Promise<string>;

export type StatusOptions = {
  container: string;
  logDir: string;
  serverName: string;
};

/** Strip IPv4 (with optional :port) and IPv6 addresses. Nicknames only leave this tool. */
export function redact(text: string): string {
  return text
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, "")
    .replace(/\b(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}\b/gi, "");
}

/**
 * From a directory listing, the log files of the newest server start: every
 * virtual server's log sharing the latest timestamp, sorted by name.
 */
export function currentLogs(listing: string): string[] {
  const groups = new Map<string, string[]>();
  for (const line of listing.split(/\n/)) {
    const name = line.trim().split("/").pop() ?? "";
    const match = LOG_NAME.exec(name);
    if (!match) continue;
    const stamp = match[1];
    if (!groups.has(stamp)) groups.set(stamp, []);
    groups.get(stamp)!.push(name);
  }
  const stamp = [...groups.keys()].sort().at(-1);
  if (!stamp) throw new Error("no TeamSpeak log");
  return groups.get(stamp)!.sort();
}

/**
 * Replay connect/disconnect lines in order. Whoever connected and never
 * disconnected is online. ServerQuery clients are ignored.
 */
export function replay(text: string): Person[] {
  const online = new Map<string, Person>();
  const connectRe = /client connected '([^']*)'\(id:(\d+)\)/;
  const disconnectRe = /client disconnected '([^']*)'\(id:(\d+)\)/;
  for (const line of text.split(/\n/)) {
    if (line.includes("query client")) continue;
    const when = line.slice(0, 19);
    const connected = line.match(connectRe);
    if (connected) {
      online.set(connected[2], { nick: connected[1], since: when });
      continue;
    }
    const disconnected = line.match(disconnectRe);
    if (disconnected) online.delete(disconnected[2]);
  }
  return [...online.values()].sort(
    (a, b) => a.since.localeCompare(b.since) || a.nick.localeCompare(b.nick),
  );
}

/** "2026-11-12 14:50:14" -> "14:50". */
export function clock(since: string): string {
  const match = since.match(/(\d{2}:\d{2})/);
  return match ? match[1] : since;
}

export function formatStatus(
  serverName: string,
  status: "up" | "running" | "down",
  people: Person[],
): string {
  const lines = [`status: ${status}`, `server: ${serverName}`, `clients: ${people.length}`];
  if (!people.length) lines.push("nobody connected");
  for (const person of people) {
    lines.push(redact(`${person.nick} — since ${clock(person.since)} UTC`));
  }
  return lines.join("\n");
}

async function containerState(docker: DockerRunner, container: string): Promise<string> {
  try {
    const raw = (await docker(["inspect", "-f", "{{.State.Status}}", container])).trim();
    return raw || "missing";
  } catch {
    return "missing";
  }
}

export async function teamspeakStatus(docker: DockerRunner, opts: StatusOptions): Promise<string> {
  const state = await containerState(docker, opts.container);
  if (state !== "running") return formatStatus(opts.serverName, "down", []);

  // No shell inside the container: list the directory and filter here, and
  // only ever cat a name that matched LOG_NAME.
  const files = currentLogs(await docker(["exec", opts.container, "ls", "-1", opts.logDir]));
  let text = "";
  let listening = false;
  for (const name of files) {
    if (!LOG_NAME.test(name)) throw new Error("unexpected log name");
    const body = await docker(["exec", opts.container, "cat", `${opts.logDir}/${name}`]);
    if (body.includes("listening on")) listening = true;
    text += body.endsWith("\n") ? body : `${body}\n`;
  }
  return formatStatus(opts.serverName, listening ? "up" : "running", replay(text));
}
