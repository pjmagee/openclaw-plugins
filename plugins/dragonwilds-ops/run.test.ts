import { describe, expect, it } from "vitest";
import { run } from "./run.ts";

describe("run", () => {
  it("reports a missing binary instead of throwing", async () => {
    const r = await run("/definitely/not/a/binary", [], { timeoutMs: 5_000 });
    expect(r.code).toBe(-1);
    expect(r.error).toMatch(/cannot start/);
  });

  it("passes argv verbatim (no shell) and keeps lines whole in combined", async () => {
    const script =
      'process.stdout.write("out-a"); process.stderr.write("err-line\\n"); ' +
      'process.stdout.write("out-b\\n"); console.log(process.argv[1]);';
    const r = await run(process.execPath, ["-e", script, "$(echo injected); x"], { timeoutMs: 10_000 });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("out-aout-b\n$(echo injected); x\n");
    expect(r.combined.split("\n")).toContain("out-aout-b");
    expect(r.combined.split("\n")).toContain("err-line");
  });

  it("times out", async () => {
    const r = await run(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { timeoutMs: 200 });
    expect(r.code).toBe(-1);
    expect(r.error).toMatch(/timed out/);
  });
});
