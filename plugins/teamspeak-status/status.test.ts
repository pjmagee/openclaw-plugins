import { describe, expect, it } from "vitest";
import { clock, currentLogs, redact, replay, teamspeakStatus, type DockerRunner } from "./status.js";

const OPTS = { container: "teamspeak", logDir: "/var/ts3server/logs", serverName: "Test" };

const line = (when: string, msg: string) => `${when}.123456|INFO    |VirtualServerBase|1  |${msg}`;

const LOG = [
  line("2026-11-11 17:30:07", "listening on 0.0.0.0:9987, [::]:9987"),
  line("2026-11-12 14:50:14", "client connected 'Alice'(id:5) from 203.0.113.7:51234"),
  line("2026-11-12 15:00:00", "client connected 'Bob'(id:6) from [2001:db8::1]:5000"),
  line("2026-11-12 15:05:00", "query client connected 'serveradmin'(id:1) from 127.0.0.1:4000"),
  line("2026-11-12 15:10:00", "client disconnected 'Bob'(id:6) reason 'reasonmsg=leaving'"),
  line("2026-11-12 16:17:16", "client connected 'Carol'(id:7) from 198.51.100.2:1"),
].join("\n");

describe("currentLogs", () => {
  it("keeps every virtual-server log of the newest start only", () => {
    const listing = [
      "ts3server_2026-10-28__15_02_35.402123_1.log",
      "ts3server_2026-11-11__17_30_06.249594_1.log",
      "ts3server_2026-11-11__17_30_06.249594_0.log",
      "ts3server_2026-11-11__16_41_40.249414_0.log",
      "ts3db_sqlite3.log",
      "",
    ].join("\n");
    expect(currentLogs(listing)).toEqual([
      "ts3server_2026-11-11__17_30_06.249594_0.log",
      "ts3server_2026-11-11__17_30_06.249594_1.log",
    ]);
  });

  it("accepts full paths and throws when there is no log", () => {
    expect(currentLogs("/x/ts3server_2026-11-11__17_30_06.249594_0.log")).toEqual([
      "ts3server_2026-11-11__17_30_06.249594_0.log",
    ]);
    expect(() => currentLogs("nothing here\n")).toThrow("no TeamSpeak log");
  });
});

describe("replay", () => {
  it("tracks connects and disconnects, ignoring query clients", () => {
    expect(replay(LOG)).toEqual([
      { nick: "Alice", since: "2026-11-12 14:50:14" },
      { nick: "Carol", since: "2026-11-12 16:17:16" },
    ]);
  });
});

describe("redact / clock", () => {
  it("strips IPv4 and IPv6 addresses", () => {
    expect(redact("a 203.0.113.7:51234 b")).toBe("a  b");
    expect(redact("x 2001:db8:0:0:0:0:0:1 y")).toBe("x  y");
  });
  it("takes HH:MM from a log timestamp", () => {
    expect(clock("2026-11-12 14:50:14")).toBe("14:50");
  });
});

function fakeDocker(state: string, files: Record<string, string>): { run: DockerRunner; calls: string[][] } {
  const calls: string[][] = [];
  const run: DockerRunner = async (args) => {
    calls.push(args);
    if (args[0] === "inspect") return `${state}\n`;
    if (args[2] === "ls") return Object.keys(files).join("\n") + "\n";
    if (args[2] === "cat") return files[args[3].split("/").pop()!] ?? "";
    throw new Error("unexpected call");
  };
  return { run, calls };
}

describe("teamspeakStatus", () => {
  it("reports who is on, nicknames only, with no shell in the container", async () => {
    const { run, calls } = fakeDocker("running", {
      "ts3server_2026-11-11__17_30_06.249594_0.log": line("2026-11-11 17:30:06", "ServerLibPriv started"),
      "ts3server_2026-11-11__17_30_06.249594_1.log": LOG,
    });
    const out = await teamspeakStatus(run, OPTS);
    expect(out).toBe(
      ["status: up", "server: Test", "clients: 2", "Alice — since 14:50 UTC", "Carol — since 16:17 UTC"].join("\n"),
    );
    expect(out).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
    expect(calls.flat()).not.toContain("sh");
  });

  it("says running when the log has no listening line, and nobody when empty", async () => {
    const { run } = fakeDocker("running", { "ts3server_2026-11-11__17_30_06.249594_1.log": "" });
    expect(await teamspeakStatus(run, OPTS)).toBe(
      ["status: running", "server: Test", "clients: 0", "nobody connected"].join("\n"),
    );
  });

  it("reports down when the container is not running or missing", async () => {
    const down = ["status: down", "server: Test", "clients: 0", "nobody connected"].join("\n");
    expect(await teamspeakStatus(fakeDocker("exited", {}).run, OPTS)).toBe(down);
    const missing: DockerRunner = async () => {
      throw new Error("No such object");
    };
    expect(await teamspeakStatus(missing, OPTS)).toBe(down);
  });
});
