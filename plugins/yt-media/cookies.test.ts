import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { jarIsStale, validateJar, writeJar } from "./cookies.ts";

const JAR = "# Netscape HTTP Cookie File\n" + ".youtube.com\tTRUE\t/\tTRUE\t0\tPREF\tf6=40000000&tz=Europe.London\n".repeat(4);

describe("cookies", () => {
  it("validates a Netscape jar and rejects junk or tiny values", () => {
    expect(validateJar(JAR)).toBeNull();
    expect(validateJar("not a jar\n" + "x".repeat(300))).toMatch(/Netscape/);
    expect(validateJar("# Netscape HTTP Cookie File\n")).toMatch(/too small/);
  });

  it("writes atomically with 0600, and skips unchanged content", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ytm-"));
    const p = path.join(dir, "sub", "cookies.txt");
    expect(writeJar(p, JAR).written).toBe(true);
    expect(fs.readFileSync(p, "utf8")).toBe(JAR);
    if (process.platform !== "win32") expect(fs.statSync(p).mode & 0o777).toBe(0o600);
    expect(writeJar(p, JAR).written).toBe(false);
    expect(fs.readdirSync(path.dirname(p))).toEqual(["cookies.txt"]);
  });

  it("never replaces a working jar with a bad value", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ytm-"));
    const p = path.join(dir, "cookies.txt");
    writeJar(p, JAR);
    expect(() => writeJar(p, "garbage")).toThrow();
    expect(fs.readFileSync(p, "utf8")).toBe(JAR);
  });

  it("treats missing, empty and old jars as stale", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ytm-"));
    const p = path.join(dir, "cookies.txt");
    expect(jarIsStale(p, 1000)).toBe(true);
    fs.writeFileSync(p, "");
    expect(jarIsStale(p, 1000)).toBe(true);
    fs.writeFileSync(p, JAR);
    expect(jarIsStale(p, 60_000)).toBe(false);
    expect(jarIsStale(p, 1000, Date.now() + 5000)).toBe(true);
  });
});
