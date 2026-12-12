import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { PLUGIN_ID, type SecretPath } from "./config.ts";

/**
 * Credential resolution, verified against OpenClaw 2026.12.10:
 *
 * - The manifest declares each secret path under
 *   configContracts.secretInputs.paths (ownerKind "capability"). The secrets
 *   runtime (src/secrets/runtime-config-collectors-plugins.ts) then resolves a
 *   SecretRef at plugins.entries.media-ops.config.<path> into the prepared
 *   runtime config. A provider failure degrades only that owner, not the gateway.
 * - getPreparedPluginSecretInput(pluginId, path) from
 *   openclaw/plugin-sdk/secret-input-runtime returns that resolved string, but
 *   only inside this plugin's own tool call scope and only when the authored
 *   value is a SecretRef. A plain string is not "prepared", so it comes back
 *   empty and we fall through to the config itself.
 *
 * Order: prepared SecretRef value -> live runtime config string -> registration
 * config string. An object still sitting at the path means the gateway did not
 * resolve it; we say so without ever echoing the value.
 */

type PreparedFn = (pluginId: string, path: string) => { value?: string };

let sdkPromise: Promise<PreparedFn | null> | null = null;

function loadPrepared(): Promise<PreparedFn | null> {
  // Dynamic so the plugin still loads if the host SDK cannot be resolved; the
  // runtime-config fallback below then covers resolved refs and plain strings.
  sdkPromise ??= import("openclaw/plugin-sdk/secret-input-runtime")
    .then((m) =>
      typeof m.getPreparedPluginSecretInput === "function"
        ? (m.getPreparedPluginSecretInput as PreparedFn)
        : null,
    )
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

function liveConfig(api: OpenClawPluginApi): unknown {
  try {
    const cfg = api.runtime?.config?.current?.() as
      | { plugins?: { entries?: Record<string, { config?: unknown }> } }
      | undefined;
    return cfg?.plugins?.entries?.[PLUGIN_ID]?.config;
  } catch {
    return undefined;
  }
}

export type SecretResult = { ok: true; value: string } | { ok: false; error: string };

export async function resolveSecret(api: OpenClawPluginApi, path: SecretPath): Promise<SecretResult> {
  const configPath = `plugins.entries.${PLUGIN_ID}.config.${path}`;
  const prepared = await loadPrepared();
  if (prepared) {
    try {
      const v = prepared(PLUGIN_ID, path).value;
      if (typeof v === "string" && v.trim()) return { ok: true, value: v.trim() };
    } catch {
      // fall through to the config readers
    }
  }
  const live = readPath(liveConfig(api), path);
  if (typeof live === "string" && live.trim()) return { ok: true, value: live.trim() };
  const own = readPath(api.pluginConfig, path);
  if (typeof own === "string" && own.trim()) return { ok: true, value: own.trim() };
  if ((live && typeof live === "object") || (own && typeof own === "object")) {
    return {
      ok: false,
      error:
        `${configPath} is a SecretRef the gateway has not resolved. ` +
        "Check the secret provider, then run `openclaw secrets reload`.",
    };
  }
  return { ok: false, error: `${configPath} is not set.` };
}
