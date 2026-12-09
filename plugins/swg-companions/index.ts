import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { displayBase } from "./client.js";
import { createCompanionTools, resolveSettings } from "./tools.js";

export default function register(api: OpenClawPluginApi) {
  const settings = resolveSettings(api.pluginConfig);
  api.logger?.info?.(
    `[swg-companions] baseUrl=${displayBase(settings.baseUrl)} timeoutMs=${settings.timeoutMs}`,
  );
  for (const tool of createCompanionTools(settings)) api.registerTool(tool);
}
