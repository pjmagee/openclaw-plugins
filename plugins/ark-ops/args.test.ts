import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkArgs, tail } from "./args.ts";
import { findScript, resolveCfg } from "./index.ts";

describe("checkArgs", () => {
  it("accepts a known command and normalises its case", () => {
    const r = checkArgs(["Status"]);
    expect(r).toEqual({ ok: true, args: ["status"], command: "status", mayBeLong: false });
  });

  it("keeps later words exactly as given (they are argv, never a shell line)", () => {
    const r = checkArgs(["rcon", "ServerChat", "hello; rm -rf / $(id)"]);
    expect(r.ok && r.args).toEqual(["rcon", "ServerChat", "hello; rm -rf / $(id)"]);
  });

  it("marks commands that can restart the server as long", () => {
    for (const c of ["restart", "stop", "start", "map", "config", "mods", "update", "wait-ready"]) {
      const r = checkArgs([c]);
      expect(r.ok && r.mayBeLong).toBe(true);
    }
    const r = checkArgs(["players"]);
    expect(r.ok && r.mayBeLong).toBe(false);
  });

  it("refuses the watchdog and catalog build", () => {
    expect(checkArgs(["watchdog"]).ok).toBe(false);
    expect(checkArgs(["WATCHDOG", "--dry-run"]).ok).toBe(false);
    expect(checkArgs(["catalog", "build"]).ok).toBe(false);
    expect(checkArgs(["catalog"]).ok).toBe(true);
  });

  it("refuses unknown commands, empty lists and non-strings", () => {
    expect(checkArgs(["bash"]).ok).toBe(false);
    expect(checkArgs([]).ok).toBe(false);
    expect(checkArgs("status").ok).toBe(false);
    expect(checkArgs(["status", 3]).ok).toBe(false);
    expect(checkArgs(["status", "a\0b"]).ok).toBe(false);
    expect(checkArgs(Array(61).fill("status")).ok).toBe(false);
  });
});

describe("tail", () => {
  it("returns short text unchanged", () => {
    expect(tail("abc", 10)).toBe("abc");
  });
  it("keeps the end of long text and says how much was cut", () => {
    const text = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n");
    const t = tail(text, 100);
    expect(t.startsWith("[… ")).toBe(true);
    expect(t.endsWith("line 199")).toBe(true);
  });
});

describe("resolveCfg", () => {
  it("defaults", () => {
    const c = resolveCfg(undefined);
    expect(c.agentId).toBe("ark-ascended");
    expect(c.foregroundMs).toBe(45_000);
    expect(c.maxRunMs).toBe(40 * 60_000);
  });
  it("ignores out-of-range numbers", () => {
    const c = resolveCfg({ foregroundSeconds: 1, maxRunMinutes: 1000, agentId: " other " });
    expect(c.foregroundMs).toBe(45_000);
    expect(c.maxRunMs).toBe(40 * 60_000);
    expect(c.agentId).toBe("other");
  });
});

describe("findScript", () => {
  it("finds asa.mjs at the package root from dist/", () => {
    const root = mkdtempSync(join(tmpdir(), "ark-ops-"));
    mkdirSync(join(root, "dist"));
    writeFileSync(join(root, "asa.mjs"), "");
    expect(findScript(join(root, "dist"))).toBe(join(root, "dist", "..", "asa.mjs"));
    const empty = mkdtempSync(join(tmpdir(), "ark-ops-empty-"));
    mkdirSync(join(empty, "dist"));
    expect(findScript(join(empty, "dist"))).toBeNull();
  });
});
