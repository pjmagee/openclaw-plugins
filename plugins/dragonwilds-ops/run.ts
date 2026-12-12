import { spawn, type ChildProcess } from "node:child_process";

export type RunResult = {
  /** Exit code; -1 when the process could not start, was killed or timed out. */
  code: number;
  stdout: string;
  stderr: string;
  /** stdout and stderr interleaved line by line in arrival order (like `2>&1`). */
  combined: string;
  /** Set when the process failed to start, timed out, or was aborted. */
  error?: string;
};

const MAX_BYTES = 4 * 1024 * 1024;

/**
 * Run a binary with an argument array — no shell, so nothing in argv is ever
 * interpreted. Never throws; inspect `code` / `error`.
 */
export function run(
  file: string,
  args: string[],
  opts: { timeoutMs: number; cwd?: string; signal?: AbortSignal },
): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let combined = "";
    let bytes = 0;
    let error: string | undefined;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let child: ChildProcess | undefined;

    // `combined` takes whole lines only, so a line split across two chunks of
    // one stream is never cut in half by a chunk of the other.
    const partial = { out: "", err: "" };
    const take = (which: "out" | "err") => (chunk: Buffer) => {
      if (bytes >= MAX_BYTES) return;
      bytes += chunk.length;
      const s = chunk.toString("utf8");
      if (which === "out") stdout += s;
      else stderr += s;
      const buf = partial[which] + s;
      const cut = buf.lastIndexOf("\n");
      if (cut === -1) partial[which] = buf;
      else {
        combined += buf.slice(0, cut + 1);
        partial[which] = buf.slice(cut + 1);
      }
    };

    const kill = (why: string) => {
      error = why;
      child?.kill("SIGKILL");
    };
    const onAbort = () => kill("aborted");

    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      for (const k of ["out", "err"] as const) if (partial[k]) combined += partial[k] + "\n";
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ code, stdout, stderr, combined, ...(error ? { error } : {}) });
    };

    try {
      child = spawn(file, args, { cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      error = `cannot start ${file}: ${e instanceof Error ? e.message : String(e)}`;
      finish(-1);
      return;
    }
    child.stdout?.on("data", take("out"));
    child.stderr?.on("data", take("err"));
    child.on("error", (e) => {
      error = `cannot start ${file}: ${e.message}`;
      finish(-1);
    });
    child.on("close", (code) => finish(error ? -1 : (code ?? -1)));

    timer = setTimeout(() => kill(`timed out after ${Math.round(opts.timeoutMs / 1000)}s`), opts.timeoutMs);
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });
  });
}
