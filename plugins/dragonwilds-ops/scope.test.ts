import { describe, expect, it } from "vitest";
import register, { TOOL_NAMES } from "./index.ts";
import { mentionsServerRestart, formatNews } from "./news.ts";
import { resolveScope } from "./scope.ts";

const swtor = {
  container: "dragonwilds-swtor",
  world: "PBIGS WORLD",
  composeDir: "/compose/dragonwilds-swtor",
  serverDir: "/mnt/user/appdata/dragonwilds-swtor/server",
  savePath: "/mnt/user/appdata/dragonwilds-swtor/server/RSDragonwilds/Saved",
  backupDir: "/mnt/user/appdata/dragonwilds-swtor/server/backup",
  agentBackupHost: "/mnt/user/appdata/openclaw/config/workspace-dragonwilds/backups",
  agentBackupInner: "/root/.openclaw/workspace-dragonwilds/backups",
  copypartyUrl: "https://copyparty.example/dragonwilds/swtor-backups/",
  discordMaxMb: 10,
};
const paint = {
  ...swtor,
  container: "dragonwilds-paint-store",
  world: "Paint Store",
  composeDir: "/compose/dragonwilds-paint-store",
};
const agents = { dragonwilds: swtor, "dragonwilds-paint": paint };

describe("resolveScope", () => {
  it("binds each agent to its own server", () => {
    const a = resolveScope(agents, "dragonwilds");
    const b = resolveScope(agents, "dragonwilds-paint");
    expect(a.ok && a.server.container).toBe("dragonwilds-swtor");
    expect(b.ok && b.server.container).toBe("dragonwilds-paint-store");
  });

  it("normalizes the agent id like the gateway does", () => {
    const r = resolveScope(agents, "  DragonWilds ");
    expect(r.ok && r.server.container).toBe("dragonwilds-swtor");
  });

  it("refuses an unknown agent", () => {
    const r = resolveScope(agents, "main");
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/not bound/);
  });

  it("refuses a missing agent id", () => {
    expect(resolveScope(agents, undefined).ok).toBe(false);
    expect(resolveScope(agents, "").ok).toBe(false);
  });

  it("refuses when there is no agents map", () => {
    expect(resolveScope(undefined, "dragonwilds").ok).toBe(false);
    expect(resolveScope([swtor], "dragonwilds").ok).toBe(false);
  });

  it("refuses an invalid entry instead of guessing", () => {
    const bad = { dragonwilds: { ...swtor, savePath: "/x:/y" } };
    const r = resolveScope(bad, "dragonwilds");
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/savePath/);
    expect(resolveScope({ dragonwilds: { ...swtor, container: "a b" } }, "dragonwilds").ok).toBe(false);
    expect(resolveScope({ dragonwilds: { ...swtor, backupDir: "relative/dir" } }, "dragonwilds").ok).toBe(false);
    expect(resolveScope({ dragonwilds: { ...swtor, backupDir: "/a/../etc" } }, "dragonwilds").ok).toBe(false);
  });

  it("applies defaults for the optional knobs", () => {
    const { discordMaxMb: _d, copypartyUrl: _c, ...minimal } = swtor;
    const r = resolveScope({ dragonwilds: minimal }, "dragonwilds");
    expect(r.ok && [r.server.keepBackups, r.server.agentBackupKeep, r.server.discordMaxMb]).toEqual([10, 2, 10]);
  });
});

describe("tool factory", () => {
  function load(config: unknown) {
    let factory: ((ctx: Record<string, unknown>) => unknown) | undefined;
    let opts: { names?: string[] } | undefined;
    register({
      pluginConfig: config,
      logger: {},
      registerTool(tool: unknown, o?: { names?: string[] }) {
        factory = tool as typeof factory;
        opts = o;
      },
      registerRealtimeVoiceProvider: () => undefined,
      on: () => undefined,
    });
    return { factory: factory!, opts: opts! };
  }

  it("registers one factory naming every tool", () => {
    const { factory, opts } = load({ agents });
    expect(typeof factory).toBe("function");
    expect(opts.names).toEqual([...TOOL_NAMES]);
  });

  it("offers no tools to an unmapped agent", () => {
    const { factory } = load({ agents });
    expect(factory({ agentId: "main" })).toBeNull();
    expect(factory({})).toBeNull();
  });

  it("gives a mapped agent tools that name only its own server", () => {
    const { factory } = load({ agents });
    const tools = factory({ agentId: "dragonwilds-paint" }) as Array<{
      name: string;
      description: string;
      parameters: { properties: Record<string, unknown> };
    }>;
    expect(tools.map((t) => t.name)).toEqual([...TOOL_NAMES]);
    for (const t of tools) {
      expect(t.description).not.toMatch(/swtor|PBIGS/);
      // No tool accepts a target-server argument.
      for (const p of Object.keys(t.parameters.properties))
        expect(["count", "tail", "filter", "action", "mode"]).toContain(p);
    }
    expect(tools[0].description).toMatch(/Paint Store \(dragonwilds-paint-store\)/);
  });
});

describe("news formatting", () => {
  it("flags restart mentions like the script did", () => {
    expect(mentionsServerRestart("Dedicated servers will need to be restarted.")).toBe(true);
    expect(mentionsServerRestart("Dedicated server owners: please restart")).toBe(true);
    expect(mentionsServerRestart("Restart your game")).toBe(false);
  });

  it("formats items", () => {
    const text = formatNews({
      appnews: { newsitems: [{ title: "Patch 0.9", date: 0, url: "u", contents: "a\n\n b", tags: ["patchnotes"] }] },
    });
    expect(text).toContain("TITLE: Patch 0.9");
    expect(text).toContain("TAGS: patchnotes");
    expect(text).toContain("KEY POINTS / BODY:\na b");
    expect(formatNews({})).toBe("No news items returned.");
  });
});
