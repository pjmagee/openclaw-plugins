import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";

/**
 * Credential resolution for a SecretRef in this plugin's config, verified against
 * OpenClaw 2026.12.10 (same helper as media-ops/secrets.ts, parameterised by plugin):
 *
 * - The manifest declares the path under configContracts.secretInputs.paths
 *   (ownerKind "capability"), so the gateway resolves a SecretRef at
 *   plugins.entries.<id>.config.<path> into the prepared runtime config. A provider
 *   failure degrades only this owner, not the gateway.
 * - getPreparedPluginSecretInput(pluginId, path) returns the resolved string inside
 *   this plugin's own call scope; outside it (services, load time) the prepared
 *   runtime config from api.runtime.config.current() holds the same value.
 *
 * Order: prepared value -> live runtime config string -> registration config string.
 * An object still at the path means the gateway did not resolve it; the error says
 * so without echoing anything.
 */

type PreparedFn = (pluginId: string, path: string) => { value?: string };

let sdkPromise: Promise<PreparedFn | null> | null = null;

function loadPrepared(): Promise<PreparedFn | null> {
  sdkPromise ??= import("openclaw/plugin-sdk/secret-input-runtime")
    .then((m) => (typeof m.getPreparedPluginSecretInput === "function" ? (m.getPreparedPluginSecretInput as PreparedFn) : null))
    .catch(() => null);
  return sdkPromise;
}

function readPath(root: unknown, path: string): unknown {
  let cur = root;
  for (const key of path.split(".")) {
    if (!cur || typeof cur !== "object" || !Object.hasOwn(cur, key)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function liveConfig(api: OpenClawPluginApi, pluginId: string): unknown {
  try {
    const cfg = api.runtime?.config?.current?.() as
      | { plugins?: { entries?: Record<string, { config?: unknown }> } }
      | undefined;
    return cfg?.plugins?.entries?.[pluginId]?.config;
  } catch {
    return undefined;
  }
}

export type SecretResult = { ok: true; value: string } | { ok: false; unset: boolean; error: string };

export async function resolveSecret(api: OpenClawPluginApi, pluginId: string, path: string): Promise<SecretResult> {
  const configPath = `plugins.entries.${pluginId}.config.${path}`;
  const prepared = await loadPrepared();
  if (prepared) {
    try {
      const v = prepared(pluginId, path).value;
      if (typeof v === "string" && v.trim()) return { ok: true, value: v.trim() };
    } catch {
      // outside this plugin's call scope: fall through to the config readers
    }
  }
  const live = readPath(liveConfig(api, pluginId), path);
  if (typeof live === "string" && live.trim()) return { ok: true, value: live.trim() };
  const own = readPath(api.pluginConfig, path);
  if (typeof own === "string" && own.trim()) return { ok: true, value: own.trim() };
  if ((live && typeof live === "object") || (own && typeof own === "object")) {
    return {
      ok: false,
      unset: false,
      error: `${configPath} is a SecretRef the gateway has not resolved. Check the secret provider, then run \`openclaw secrets reload\`.`,
    };
  }
  return { ok: false, unset: true, error: `${configPath} is not set.` };
}
