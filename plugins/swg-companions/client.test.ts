import { createServer, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { formatCompanion, presence } from "./format.ts";
import { createCompanionTools, defaultResolveToken, resolveSettings, type CompanionSettings } from "./tools.ts";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import register from "./index.ts";

const TOKEN = "test-token-value";

interface Hit {
  method: string;
  path: string;
  body: unknown;
  authorization: string;
}

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length) {
    const close = closers.pop();
    if (close) await close();
  }
});

function send(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(payload);
}

async function startFake(handler: (hit: Hit, res: ServerResponse) => void) {
  const hits: Hit[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    let body: unknown;
    if (text.trim()) body = JSON.parse(text) as unknown;
    const hit: Hit = {
      method: req.method ?? "GET",
      path: req.url ?? "/",
      body,
      authorization: String(req.headers.authorization ?? ""),
    };
    hits.push(hit);
    handler(hit, res);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : 0;
  let closed = false;
  const close = () =>
    new Promise<void>((resolve) => {
      if (closed) {
        resolve();
        return;
      }
      closed = true;
      server.closeAllConnections();
      server.close(() => resolve());
    });
  closers.push(close);
  return { hits, baseUrl: `http://127.0.0.1:${port}`, close };
}

function settings(baseUrl: string, extra: Partial<CompanionSettings> = {}): CompanionSettings {
  return {
    baseUrl,
    tokenCommand: "",
    timeoutMs: 2000,
    resolveToken: async () => TOKEN,
    ...extra,
  };
}

function toolNamed(baseUrl: string, name: string, extra: Partial<CompanionSettings> = {}) {
  const tool = createCompanionTools(settings(baseUrl, extra)).find((item) => item.name === name);
  if (!tool) throw new Error(`missing tool ${name}`);
  return tool;
}

async function call(baseUrl: string, name: string, params: Record<string, unknown> = {}, extra: Partial<CompanionSettings> = {}) {
  const result = await toolNamed(baseUrl, name, extra).execute("1", params);
  return result.content[0]?.text ?? "";
}

const lyra = {
  name: "Lyra",
  fullName: "Lyra Veen",
  role: "musician",
  profile: "entertainer",
  leader: "Dele",
  phase: "online",
  home: { planet: "tatooine", label: "Mos Eisley cantina, main room", cellId: 1082877 },
  self: { x: 1.25, y: -3, z: 0, cellId: 1082877, posture: "skillAnimating" },
  group: { leaderName: "Dele", members: [{ name: "Dele" }, { name: "Lyra" }] },
  profileStatus: { running: true, performing: true },
};

const varo = {
  name: "Varo",
  fullName: "Varo Kesh",
  role: "Jedi tank",
  profile: "follower",
  leader: "Dele",
  phase: "stopped",
  home: { planet: "tatooine", label: "outside Mos Eisley" },
  self: null,
  group: null,
  profileStatus: { running: false, implemented: false },
};

describe("format", () => {
  it("shows online, profile, where, group, and what they are doing", () => {
    const text = formatCompanion(lyra);
    expect(text).toContain("Lyra Veen (Lyra) — musician — online");
    expect(text).toContain("profile: entertainer");
    expect(text).toContain("leader: Dele");
    expect(text).toContain("cell 1082877");
    expect(text).toContain("posture skillAnimating");
    expect(text).toContain("Mos Eisley cantina, main room, tatooine");
    expect(text).toContain("leader Dele (Dele, Lyra)");
    expect(text).toContain('"performing":true');
  });

  it("marks any phase other than online as offline and keeps the phase", () => {
    expect(presence("online")).toBe("online");
    expect(presence("starting")).toBe("offline (starting)");
    expect(formatCompanion(varo)).toContain("offline (stopped)");
    expect(formatCompanion(varo)).toContain("where: not zoned in");
    expect(formatCompanion(varo)).toContain("group: not in a group");
  });
});

describe("settings", () => {
  it("defaults the loopback manager and never requires a token in config", () => {
    expect(resolveSettings(undefined)).toEqual({
      baseUrl: "http://127.0.0.1:8787",
      tokenCommand: "",
      timeoutMs: 30_000,
    });
  });
});

describe("tools against a fake manager", () => {
  it("lists every companion and one companion", async () => {
    const fake = await startFake((hit, res) => {
      if (hit.path === "/companions") send(res, 200, { companions: [lyra, varo] });
      else if (hit.path === "/companions/Lyra") send(res, 200, { companion: lyra });
      else send(res, 404, { error: "not found" });
    });
    const all = await call(fake.baseUrl, "swg_companions_list");
    expect(all).toContain("Lyra Veen");
    expect(all).toContain("offline (stopped)");
    expect(fake.hits[0]?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(fake.hits[0]?.path).toBe("/companions");
    const one = await call(fake.baseUrl, "swg_companions_list", { companion: "Lyra" });
    expect(one).toContain("online");
    expect(fake.hits.at(-1)?.path).toBe("/companions/Lyra");
  });

  it("starts one, several, or all on the matching routes", async () => {
    const fake = await startFake((hit, res) => {
      if (hit.path === "/companions/start") send(res, 200, { companions: [lyra, varo] });
      else if (hit.path === "/companions/Lyra/start") send(res, 200, { companion: lyra });
      else if (hit.path === "/companions/Varo/start") send(res, 200, { companion: varo });
      else send(res, 404, { error: "not found" });
    });
    await call(fake.baseUrl, "swg_companions_start", { companion: "Lyra" });
    await call(fake.baseUrl, "swg_companions_start", { companions: ["Varo", "Lyra"] });
    await call(fake.baseUrl, "swg_companions_start", { all: true });
    expect(fake.hits.map((hit) => `${hit.method} ${hit.path}`)).toEqual([
      "POST /companions/Lyra/start",
      "POST /companions/Varo/start",
      "POST /companions/Lyra/start",
      "POST /companions/start",
    ]);
  });

  it("stops one or all", async () => {
    const fake = await startFake((hit, res) => {
      send(res, 200, hit.path.endsWith("/stop") && hit.path.includes("Lyra") ? { companion: varo } : { companions: [varo] });
    });
    await call(fake.baseUrl, "swg_companions_stop", { companion: "Lyra" });
    await call(fake.baseUrl, "swg_companions_stop", { all: true });
    expect(fake.hits.map((hit) => hit.path)).toEqual(["/companions/Lyra/stop", "/companions/stop"]);
  });

  it("rejects mixing start selectors before any request", async () => {
    let called = false;
    const text = await call("http://127.0.0.1:9", "swg_companions_start", { companion: "Lyra", all: true }, {
      fetchImpl: async () => {
        called = true;
        throw new Error("should not be called");
      },
    });
    expect(text).toContain("exactly one of");
    expect(called).toBe(false);
  });

  it("sets profile options and leader", async () => {
    const fake = await startFake((hit, res) => send(res, 200, { companion: lyra }));
    await call(fake.baseUrl, "swg_companions_profile", { companion: "Lyra", profile: "idle" });
    await call(fake.baseUrl, "swg_companions_profile", {
      companion: "Lyra",
      profile: "entertainer",
      options: { performance: "music", piece: "jazz" },
    });
    await call(fake.baseUrl, "swg_companions_leader", { companion: "Lyra", leader: "Dele" });
    expect(fake.hits[0]?.body).toEqual({ profile: "idle" });
    expect(fake.hits[1]?.body).toEqual({
      profile: "entertainer",
      options: { performance: "music", piece: "jazz" },
    });
    expect(fake.hits[2]?.path).toBe("/companions/Lyra/leader");
    expect(fake.hits[2]?.body).toEqual({ name: "Dele" });
  });

  it("forwards a raw command and refuses logout locally", async () => {
    const fake = await startFake((_hit, res) => send(res, 200, { ok: true, result: null }));
    const sent = await call(fake.baseUrl, "swg_companions_command", {
      companion: "Lyra",
      body: { cmd: "command", name: "flourish", args: "1" },
    });
    expect(sent).toContain('"result": null');
    expect(fake.hits[0]?.body).toEqual({ cmd: "command", name: "flourish", args: "1" });
    const refused = await call(fake.baseUrl, "swg_companions_command", {
      companion: "Lyra",
      body: { cmd: "logout" },
    });
    expect(refused).toContain("use stop to log a companion out");
    expect(fake.hits).toHaveLength(1);
  });

  it("says, tells, group-chats, and invites with the client command bodies", async () => {
    const fake = await startFake((_hit, res) => send(res, 200, { ok: true }));
    await call(fake.baseUrl, "swg_companions_chat", { companion: "Lyra", channel: "say", text: "hello" });
    await call(fake.baseUrl, "swg_companions_chat", {
      companion: "Lyra",
      channel: "tell",
      to: "Dele",
      text: "behind you",
    });
    await call(fake.baseUrl, "swg_companions_chat", { companion: "Lyra", channel: "group", text: "ready" });
    await call(fake.baseUrl, "swg_companions_invite", { companion: "Lyra", player: "Dele" });
    expect(fake.hits.map((hit) => hit.body)).toEqual([
      { cmd: "say", text: "hello" },
      { cmd: "tell", to: "Dele", text: "behind you" },
      { cmd: "groupChat", text: "ready" },
      { cmd: "command", name: "invite", target: "Dele", args: "" },
    ]);
    const needsTo = await call(fake.baseUrl, "swg_companions_chat", { companion: "Lyra", channel: "tell", text: "hi" });
    expect(needsTo).toContain("tell requires to");
    expect(fake.hits).toHaveLength(4);
  });

  it("uses the follow routes when they exist", async () => {
    const fake = await startFake((hit, res) => {
      if (hit.path === "/companions/party/follow") send(res, 200, { companions: [lyra] });
      else if (hit.path === "/companions/Lyra/follow") send(res, 200, { companion: lyra });
      else send(res, 500, { error: "unexpected" });
    });
    const party = await call(fake.baseUrl, "swg_companions_follow", { leader: "Dele" });
    const one = await call(fake.baseUrl, "swg_companions_follow", { leader: "Dele", companions: ["Lyra"] });
    expect(party).toContain("party endpoint");
    expect(one).toContain("endpoint");
    expect(fake.hits.map((hit) => hit.path)).toEqual(["/companions/party/follow", "/companions/Lyra/follow"]);
    expect(fake.hits[0]?.body).toEqual({ target: "Dele" });
    expect(fake.hits[1]?.body).toEqual({ target: "Dele" });
  });

  it("falls back to follow and stop commands when the new routes 404", async () => {
    const fake = await startFake((hit, res) => {
      if (hit.path === "/companions") send(res, 200, { companions: [lyra, varo] });
      else if (hit.path.endsWith("/command")) send(res, 200, { ok: true, cmd: (hit.body as { cmd?: string }).cmd });
      else send(res, 404, { error: "not found" });
    });
    const party = await call(fake.baseUrl, "swg_companions_follow", { leader: "Dele" });
    expect(party).toContain("per-companion fallback");
    expect(party).toContain('command {"cmd":"follow","target":<leader>}');
    const commands = fake.hits.filter((hit) => hit.path.endsWith("/command")).map((hit) => hit.body);
    expect(commands).toEqual([
      { cmd: "follow", target: "Dele" },
      { cmd: "follow", target: "Dele" },
    ]);
    fake.hits.length = 0;
    await call(fake.baseUrl, "swg_companions_stop_follow");
    expect(fake.hits.filter((hit) => hit.path.endsWith("/command")).map((hit) => hit.body)).toEqual([
      { cmd: "stop" },
      { cmd: "stop" },
    ]);
  });

  it("follows the rest of the party when one companion is not running", async () => {
    const fake = await startFake((hit, res) => {
      if (hit.path === "/companions") send(res, 200, { companions: [varo, lyra] });
      else if (hit.path.endsWith("/command") && hit.path.includes("Varo")) send(res, 409, { error: "Varo is not running" });
      else if (hit.path.endsWith("/command")) send(res, 200, { ok: true });
      else send(res, 404, { error: "not found" });
    });
    const text = await call(fake.baseUrl, "swg_companions_follow", { leader: "Dele" });
    expect(text).toContain("Varo: error: companion manager returned HTTP 409: Varo is not running");
    expect(text).toContain("Lyra:");
    expect(text).toContain('command {"cmd":"follow","target":<leader>}');
    expect(fake.hits.filter((hit) => hit.path.endsWith("/command")).map((hit) => hit.path)).toEqual([
      "/companions/Varo/command",
      "/companions/Lyra/command",
    ]);
  });

  it("does not treat an unknown companion as a missing follow route", async () => {
    const fake = await startFake((hit, res) => {
      send(res, 404, { error: `unknown companion ${hit.path.split("/")[2]}` });
    });
    const text = await call(fake.baseUrl, "swg_companions_follow", { leader: "Dele", companions: ["Zed"] });
    expect(text).toContain("unknown companion Zed");
    expect(fake.hits.map((hit) => hit.path)).toEqual(["/companions/Zed/follow"]);
  });

  it("names an unknown companion from list and start", async () => {
    const fake = await startFake((_hit, res) => send(res, 404, { error: "unknown companion Zed" }));
    expect(await call(fake.baseUrl, "swg_companions_list", { companion: "Zed" })).toContain("unknown companion Zed");
    expect(await call(fake.baseUrl, "swg_companions_start", { companion: "Zed" })).toContain("unknown companion Zed");
  });

  it("says when the manager is unreachable", async () => {
    const fake = await startFake((_hit, res) => send(res, 200, { ok: true }));
    const port = new URL(fake.baseUrl).port;
    await fake.close();
    const text = await call(`http://127.0.0.1:${port}`, "swg_companions_list", {}, { timeoutMs: 1000 });
    expect(text).toMatch(/^error: cannot reach the companion manager at http:\/\/127\.0\.0\.1:\d+/);
    expect(text).not.toContain(TOKEN);
  });

  it("reports a rejected token without echoing it", async () => {
    const fake = await startFake((_hit, res) => send(res, 401, { error: `unauthorized ${TOKEN}` }));
    const text = await call(fake.baseUrl, "swg_companions_list");
    expect(text).toContain("rejected the bearer token");
    expect(text).not.toContain(TOKEN);
  });

  it("redacts the token if a response body contains it", async () => {
    const fake = await startFake((_hit, res) => send(res, 500, { error: `disk path leaked ${TOKEN}` }));
    const text = await call(fake.baseUrl, "swg_companions_list");
    expect(text).toContain("[redacted]");
    expect(text).not.toContain(TOKEN);
  });

  it("does not log the token or the command that prints it", () => {
    const logs: string[] = [];
    register({
      pluginConfig: {
        baseUrl: `http://user:${TOKEN}@127.0.0.1:8787/manager?access_token=${TOKEN}`,
        tokenCommand: `printf %s ${TOKEN}`,
      },
      logger: { info: (message: string) => logs.push(message) },
      registerTool() {},
    } as unknown as OpenClawPluginApi);
    expect(logs.join("\n")).not.toContain(TOKEN);
    expect(logs.join("\n")).toContain("http://127.0.0.1:8787/manager");
  });
});

describe("token resolution", () => {
  it("reads COMPANION_MANAGER_TOKEN when no command is configured", async () => {
    const previous = process.env.COMPANION_MANAGER_TOKEN;
    process.env.COMPANION_MANAGER_TOKEN = TOKEN;
    try {
      await expect(defaultResolveToken("")).resolves.toBe(TOKEN);
    } finally {
      if (previous === undefined) delete process.env.COMPANION_MANAGER_TOKEN;
      else process.env.COMPANION_MANAGER_TOKEN = previous;
    }
  });

  it("fails closed when nothing is configured", async () => {
    const previous = process.env.COMPANION_MANAGER_TOKEN;
    delete process.env.COMPANION_MANAGER_TOKEN;
    try {
      await expect(defaultResolveToken("")).rejects.toThrow(/no companion manager token/);
    } finally {
      if (previous === undefined) delete process.env.COMPANION_MANAGER_TOKEN;
      else process.env.COMPANION_MANAGER_TOKEN = previous;
    }
  });

  it("does not return command output when tokenCommand fails", async () => {
    await expect(defaultResolveToken("printf '%s\\n' test-token-value; exit 1")).rejects.toThrow(/^tokenCommand failed$/);
  });
});
