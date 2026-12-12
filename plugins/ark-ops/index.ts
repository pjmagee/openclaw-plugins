import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  OpenClawPluginApi,
  OpenClawPluginToolContext,
  OpenClawToolDefinition,
} from "openclaw/plugin-sdk/plugin-entry";
import { checkArgs, COMMANDS, tail } from "./args.ts";
import { resolveSecret } from "./secrets.ts";

const PLUGIN_ID = "ark-ops";

/**
 * ark-ops — the ARK: Survival Ascended agent's server helper as a tool.
 *
 * Replaces `exec node workspace-ark-ascended/bin/asa.mjs …`. asa.mjs ships inside
 * this package (next to dist/), so the agent cannot rewrite it, and the tool runs
 * it with an argument list: no shell, nothing in the args is ever interpreted.
 * Only the agent named in config gets the tool.
 *
 * Long commands (restarts, map switches, updates) can take 20+ minutes. The tool
 * waits `foregroundSeconds`; if the command is still running it says so, and when
 * it finishes the plugin wakes the same session with the output through
 * api.runtime.system.enqueueSessionEvent — the same pattern as a backgrounded exec.
 *
 * Secrets: the CurseForge key is `curseforgeApiKey`, a SecretRef the gateway
 * resolves (configContracts.secretInputs); the plugin hands it to asa.mjs as
 * CURSEFORGE_API_KEY. asa.mjs never reads a secret store itself.
 *
 * Watchdog: a gateway service runs `asa.mjs watchdog` every `watchdog.everyMinutes`
 * (default 5), measured from the end of the previous run so runs never overlap.
 * This replaced the Tower User Script that ran it through `docker exec`.
 */

export const TOOL_NAMES = ["asa"] as const;

type PluginCfg = {
  agentId?: string;
  foregroundSeconds?: number;
  maxRunMinutes?: number;
  nodePath?: string;
  watchdog?: { enabled?: boolean; everyMinutes?: number };
};
type Cfg = { agentId: string; foregroundMs: number; maxRunMs: number; node: string; watchdogEnabled: boolean; watchdogEveryMs: number };

export function resolveCfg(raw: unknown): Cfg {
  const r = (raw ?? {}) as PluginCfg;
  const num = (v: unknown, d: number, min: number, max: number) =>
    typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : d;
  return {
    agentId: r.agentId?.trim() || "ark-ascended",
    foregroundMs: num(r.foregroundSeconds, 45, 5, 600) * 1000,
    maxRunMs: num(r.maxRunMinutes, 40, 1, 120) * 60_000,
    node: r.nodePath?.trim() || process.execPath,
    watchdogEnabled: r.watchdog?.enabled !== false,
    watchdogEveryMs: num(r.watchdog?.everyMinutes, 5, 1, 60) * 60_000,
  };
}

/** asa.mjs sits at the package root; this file runs from dist/ or (source) the root. */
export function findScript(here: string): string | null {
  for (const p of [join(here, "asa.mjs"), join(here, "..", "asa.mjs")]) if (existsSync(p)) return p;
  return null;
}

const MAX_KEEP = 2 * 1024 * 1024;
const RESULT_CHARS = 30_000;
const WAKE_CHARS = 12_000;

type Job = { done: Promise<{ code: number | null; output: string; error?: string }>; isDone: () => boolean };

function startJob(
  node: string,
  script: string,
  args: string[],
  maxRunMs: number,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Job {
  let output = "";
  let finished = false;
  const done = new Promise<{ code: number | null; output: string; error?: string }>((resolve) => {
    let error: string | undefined;
    const child = spawn(node, [script, ...args], { cwd: dirname(script), env, stdio: ["ignore", "pipe", "pipe"] });
    const onAbort = () => {
      error = "stopped: the gateway is shutting the plugin down";
      child.kill("SIGTERM");
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    const take = (b: Buffer) => {
      output += b.toString("utf8");
      if (output.length > MAX_KEEP) output = output.slice(-MAX_KEEP);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const timer = setTimeout(() => {
      error = `stopped after ${Math.round(maxRunMs / 60000)} min (maxRunMinutes)`;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
    }, maxRunMs);
    timer.unref();
    child.on("error", (e) => {
      error = `cannot start asa.mjs: ${e.message}`;
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      finished = true;
      resolve({ code, output, ...(error ? { error } : {}) });
    });
  });
  return { done, isDone: () => finished };
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function formatDone(args: string[], r: { code: number | null; output: string; error?: string }, max: number) {
  const head = `asa ${args.join(" ")} → exit ${r.code ?? "?"}${r.error ? ` (${r.error})` : ""}`;
  return `${head}\n${tail(r.output.trimEnd() || "(no output)", max)}`;
}

type SystemRuntime = {
  captureSessionEventTarget?: (agentId: string, sessionKey: string) => Promise<unknown>;
  enqueueSessionEvent?: (
    text: string,
    opts: { agentId: string; sessionKey: string; expectedTarget?: unknown },
  ) => { accepted: Promise<{ ok: boolean; error?: string }> };
};

export function buildTool(
  cfg: Cfg,
  script: string,
  ctx: OpenClawPluginToolContext,
  system: SystemRuntime | undefined,
  log: (msg: string) => void,
  childEnv: () => Promise<NodeJS.ProcessEnv> = async () => process.env,
): OpenClawToolDefinition {
  return {
    name: "asa",
    label: "ARK server (asa)",
    catalogMode: "direct-only",
    description:
      "Run one asa command against the blockbuster ARK: Survival Ascended server (container ArkAscended). " +
      'args are the command words exactly as the skills and AGENTS.md write them after "asa", one list item per word ' +
      'or quoted value: ["status"], ["players"], ["config", "get", "gus", "ServerSettings", "XPMultiplier"], ' +
      '["config", "set", "gus", "ServerSettings", "XPMultiplier=2", "--by", "Dele", "--reason", "weekend event"], ' +
      '["rcon", "ListPlayers"], ["restart", "--by", "Dele", "--reason", "mods"]. ["help"] lists everything. ' +
      `Commands: ${COMMANDS.join(", ")}. Long commands (restart, stop/start, map, updates, mod or config changes that ` +
      "restart) may come back as STILL RUNNING: tell the channel what is happening and end your turn; you are woken " +
      "with the output when it finishes. Do not run it again or poll.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["args"],
      properties: {
        args: {
          type: "array",
          minItems: 1,
          maxItems: 60,
          items: { type: "string", maxLength: 4000 },
          description: 'The asa command line as a list of words, e.g. ["mods", "lookup", "928793"]',
        },
      },
    },
    async execute(_id, params) {
      const checked = checkArgs((params as { args?: unknown }).args);
      if (!checked.ok) return textResult(checked.error);
      const { args } = checked;

      // Capture the wake target before any async work, as the runtime requires.
      let target: unknown;
      const sessionKey = ctx?.sessionKey;
      const canWake = !!(sessionKey && system?.captureSessionEventTarget && system?.enqueueSessionEvent);
      if (canWake && checked.mayBeLong) {
        try {
          target = await system!.captureSessionEventTarget!(cfg.agentId, sessionKey!);
        } catch (e) {
          log(`[ark-ops] cannot capture session target: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      const job = startJob(cfg.node, script, args, cfg.maxRunMs, await childEnv());
      // Without a way to wake the session, wait for the end like a plain call would.
      const waitMs = target ? cfg.foregroundMs : cfg.maxRunMs + 15_000;
      const early = await Promise.race([
        job.done,
        new Promise<null>((r) => setTimeout(() => r(null), waitMs).unref()),
      ]);
      if (early) return textResult(formatDone(args, early, RESULT_CHARS));

      const startedAt = new Date().toISOString().slice(11, 16);
      void job.done.then(async (r) => {
        const text =
          `[asa finished — this is the result of the command you started at ${startedAt} UTC, not a new request]\n` +
          formatDone(args, r, WAKE_CHARS) +
          "\n\nReport it to the channel now, in your own words (AGENTS.md \"Long commands\"). Never answer NO_REPLY to this.";
        try {
          const receipt = system!.enqueueSessionEvent!(text, { agentId: cfg.agentId, sessionKey: sessionKey!, expectedTarget: target });
          const adm = await receipt.accepted;
          if (!adm.ok) log(`[ark-ops] wake refused for ${sessionKey}: ${adm.error ?? "unknown"}`);
        } catch (e) {
          log(`[ark-ops] wake failed for ${sessionKey}: ${e instanceof Error ? e.message : String(e)}`);
        }
      });
      return textResult(
        `STILL RUNNING — asa ${args.join(" ")} (started ${startedAt} UTC). Tell the channel what is happening and end ` +
          "your turn. You will be woken with the output when it finishes. Do not run it again, poll, or start wait-ready.",
      );
    },
  };
}

export default function register(api: OpenClawPluginApi) {
  const cfg = resolveCfg(api.pluginConfig);
  const here = dirname(fileURLToPath(import.meta.url));
  const script = findScript(here);
  if (!script) {
    api.logger?.warn?.("[ark-ops] asa.mjs not found next to the plugin; the asa tool is disabled");
    return;
  }
  const system = (api.runtime as { system?: SystemRuntime } | undefined)?.system;
  const log = (m: string) => api.logger?.warn?.(m);

  /** asa.mjs env: the gateway's env plus the resolved CurseForge key, if configured. */
  const childEnv = async (): Promise<NodeJS.ProcessEnv> => {
    const key = await resolveSecret(api, PLUGIN_ID, "curseforgeApiKey");
    if (!key.ok && !key.unset) log(`[ark-ops] ${key.error}`);
    return key.ok ? { ...process.env, CURSEFORGE_API_KEY: key.value } : { ...process.env };
  };

  api.registerTool(
    (ctx: OpenClawPluginToolContext) => {
      // The agent id comes from the gateway (session key → agent), not the model.
      if (!ctx?.agentId || ctx.agentId !== cfg.agentId) return null;
      return buildTool(cfg, script, ctx, system, log, childEnv);
    },
    { names: [...TOOL_NAMES] },
  );

  if (cfg.watchdogEnabled && api.registerService) {
    api.registerService({
      id: "ark-ops-watchdog",
      apiVersion: 2,
      start({ scheduler }) {
        scheduler.schedule({
          id: "watchdog",
          delayMs: 60_000,
          everyMs: cfg.watchdogEveryMs,
          // Returned so the host joins it on shutdown; asa.mjs keeps its own
          // lock and log (state/watchdog.log), so only failures are logged here.
          run: async () => {
            const r = await startJob(cfg.node, script, ["watchdog"], cfg.maxRunMs, await childEnv(), scheduler.signal).done;
            if (r.code !== 0) log(`[ark-ops] watchdog exit ${r.code ?? "?"}${r.error ? ` (${r.error})` : ""}: ${tail(r.output.trim(), 500)}`);
          },
        });
      },
    });
  } else if (cfg.watchdogEnabled) {
    log("[ark-ops] this gateway has no plugin services; the watchdog is not running");
  }
}
