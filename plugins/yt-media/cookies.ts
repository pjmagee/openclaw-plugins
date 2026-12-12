import fs from "node:fs";
import path from "node:path";

/**
 * Writes the YouTube cookie jar for yt-dlp from the gateway-resolved `cookies`
 * SecretRef (e.g. a 1Password attached file). yt-dlp needs a file, so the jar lives
 * at cookiesPath (0600); the secret itself never passes through a shell command.
 *
 * Validated like the old materialize script: a Netscape jar header and at least 200
 * bytes. Written to a temp file and renamed, so a bad value never clobbers a
 * working jar. Unchanged content is not rewritten (yt-dlp updates the jar itself).
 */

export const MIN_JAR_BYTES = 200;

export function validateJar(text: string): string | null {
  const first = text.split("\n", 1)[0] ?? "";
  if (!/Netscape|HTTP Cookie File|^# /.test(first)) return "the cookies value does not look like a Netscape cookie jar";
  if (Buffer.byteLength(text, "utf8") < MIN_JAR_BYTES) return `the cookie jar is too small (${Buffer.byteLength(text, "utf8")} bytes)`;
  return null;
}

export type WriteResult = { written: boolean; bytes: number };

export function writeJar(cookiesPath: string, text: string): WriteResult {
  const body = text.endsWith("\n") ? text : `${text}\n`;
  const bad = validateJar(body);
  if (bad) throw new Error(bad);
  try {
    if (fs.readFileSync(cookiesPath, "utf8") === body) return { written: false, bytes: Buffer.byteLength(body) };
  } catch {
    // missing or unreadable: write it
  }
  fs.mkdirSync(path.dirname(cookiesPath), { recursive: true });
  const tmp = `${cookiesPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.renameSync(tmp, cookiesPath);
  return { written: true, bytes: Buffer.byteLength(body) };
}

/** Refresh when the jar is missing, empty or older than maxAgeMs. */
export function jarIsStale(cookiesPath: string, maxAgeMs: number, now = Date.now()): boolean {
  try {
    const st = fs.statSync(cookiesPath);
    return st.size === 0 || now - st.mtimeMs > maxAgeMs;
  } catch {
    return true;
  }
}
