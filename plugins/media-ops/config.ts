import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { trimSlash } from "./util.ts";

export const PLUGIN_ID = "media-ops";

/**
 * Config paths that hold credentials. Each one is also declared in
 * openclaw.plugin.json under configContracts.secretInputs.paths, which is what
 * makes the gateway resolve a SecretRef there; keep the two lists identical.
 */
export const SECRET_PATHS = {
  sonarrApiKey: "sonarr.apiKey",
  radarrApiKey: "radarr.apiKey",
  plexToken: "plex.token",
  nzbgetPassword: "nzbget.password",
} as const;

export type SecretPath = (typeof SECRET_PATHS)[keyof typeof SECRET_PATHS];

/** Defaults are the Docker bridge addresses the helper scripts and TOOLS.md used. */
export type Endpoints = {
  sonarrUrl: string;
  radarrUrl: string;
  plexUrl: string;
  nzbgetUrl: string;
  nzbgetUser: string;
  qbitUrl: string;
};

type RawCfg = {
  sonarr?: { url?: unknown };
  radarr?: { url?: unknown };
  plex?: { url?: unknown };
  nzbget?: { url?: unknown; username?: unknown };
  qbittorrent?: { url?: unknown };
};

function str(v: unknown, fallback: string): string {
  return typeof v === "string" && v.trim() ? v.trim() : fallback;
}

export function resolveEndpoints(api: OpenClawPluginApi): Endpoints {
  const raw = (api.pluginConfig ?? {}) as RawCfg;
  return {
    sonarrUrl: trimSlash(str(raw.sonarr?.url, "http://172.17.0.1:8989")),
    radarrUrl: trimSlash(str(raw.radarr?.url, "http://172.17.0.1:7878")),
    plexUrl: trimSlash(str(raw.plex?.url, "http://172.17.0.1:32400")),
    nzbgetUrl: trimSlash(str(raw.nzbget?.url, "http://172.17.0.1:6789")),
    nzbgetUser: str(raw.nzbget?.username, "nzbget"),
    qbitUrl: trimSlash(str(raw.qbittorrent?.url, "http://172.17.0.1:8123")),
  };
}
