import { execFile } from "node:child_process";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { redact, teamspeakStatus, type DockerRunner } from "./status.js";

/**
 * teamspeak_status — who is on a TeamSpeak 3 server and whether it is up,
 * read from the server's log files through the Docker CLI the Gateway already
 * has. Nicknames only: addresses are stripped, no ServerQuery login, no secret.
 *
 * It replaces a script an agent ran through the generic `exec` tool, so that
 * agent can answer "who's on TeamSpeak?" without being handed a shell.
 */

type PluginCfg = {
  container?: string;
  logDir?: string;
  serverName?: string;
  dockerBin?: string;
  timeoutMs?: number;
};

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function resolveCfg(api: OpenClawPluginApi) {
  const raw = (api.pluginConfig ?? {}) as PluginCfg;
  return {
    container: raw.container?.trim() || "teamspeak",
    logDir: (raw.logDir?.trim() || "/var/ts3server/logs").replace(/\/+$/, ""),
    serverName: raw.serverName?.trim() || "TeamSpeak",
    dockerBin: raw.dockerBin?.trim() || "docker",
    timeoutMs: typeof raw.timeoutMs === "number" && raw.timeoutMs > 0 ? raw.timeoutMs : 15_000,
  };
}

function dockerRunner(bin: string, timeoutMs: number, signal?: AbortSignal): DockerRunner {
  return (args) =>
    new Promise((resolve, reject) => {
      // execFile, never a shell: args go to docker verbatim.
      execFile(
        bin,
        args,
        { encoding: "utf8", timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, signal },
        (err, stdout) => {
          if (err) reject(new Error(`docker ${args[0]} failed (${err.message.split("\n")[0]})`));
          else resolve(stdout);
        },
      );
    });
}

export default function register(api: OpenClawPluginApi) {
  const cfg = resolveCfg(api);
  api.logger?.info?.(
    `[teamspeak-status] container=${cfg.container} logDir=${cfg.logDir} server=${cfg.serverName}`,
  );

  api.registerTool({
    name: "teamspeak_status",
    label: "TeamSpeak status",
    catalogMode: "direct-only",
    description:
      `Who is connected to the ${cfg.serverName} TeamSpeak server right now, and whether it is up. ` +
      "Returns status (up / running / down), the client count and each nickname with the time they joined (UTC). " +
      "Nicknames only: do not map them to Discord users. It cannot tell channel, mute state or who is talking.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    async execute(_id: string, _params: Record<string, unknown>, signal?: AbortSignal) {
      try {
        return textResult(
          await teamspeakStatus(dockerRunner(cfg.dockerBin, cfg.timeoutMs, signal), cfg),
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // Error text can echo docker's stderr; strip addresses like the happy path does.
        return textResult(
          `error: could not read TeamSpeak status (${redact(msg)})`,
        );
      }
    },
  });
}
