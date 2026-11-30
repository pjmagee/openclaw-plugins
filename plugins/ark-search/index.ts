import { execFile } from "node:child_process";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";

/**
 * ark_search — Grok (xAI Responses API, server-side web_search) focused on
 * ARK: Survival Ascended. Returns one cited answer instead of raw snippets.
 *
 * Why a plugin and not the global web_search provider: switching
 * tools.web.search.provider to grok would change (and bill) every agent's
 * searches. This tool exists only for agents that list `ark_search` in
 * tools.allow. It is registered direct-only so Tool Search never hides it.
 */

type PluginCfg = {
  model?: string;
  endpoint?: string;
  apiKeyCommand?: string;
  timeoutSeconds?: number;
  domains?: string[];
};

const DEFAULT_DOMAINS = [
  "ark.wiki.gg",
  "curseforge.com",
  "reddit.com",
  "survivetheark.com",
  "playark.com",
];

const INSTRUCTIONS = [
  "You research ARK: Survival Ascended (ASA, the 2023 Unreal Engine 5 remaster) for a server admin bot.",
  "ARK: Survival Evolved (ASE, 2015) is a different game: its Steam Workshop mods, maps and settings do not apply to ASA. If a source is about ASE, say so.",
  "Mods: ASA mods are on CurseForge under curseforge.com/ark-survival-ascended. For each mod give the name, the CurseForge Project ID only if a source shows it (otherwise write 'Project ID: not found' - never guess), the link, what it does, and when it was last updated if known.",
  "Creatures, items and maps: say which maps they spawn on in ASA, and whether a map is official ASA, ASE-only, or a mod.",
  "Be concise and factual. Use bullet points. Say plainly when sources disagree or you could not find something.",
].join("\n");

const KEY_TTL_MS = 30 * 60 * 1000;

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function resolveCfg(api: OpenClawPluginApi) {
  const raw = (api.pluginConfig ?? {}) as PluginCfg;
  const domains = Array.isArray(raw.domains) && raw.domains.length ? raw.domains.slice(0, 5) : DEFAULT_DOMAINS;
  return {
    model: raw.model?.trim() || "grok-4.3",
    endpoint: raw.endpoint?.trim() || "https://api.x.ai/v1/responses",
    apiKeyCommand: raw.apiKeyCommand?.trim() || "",
    timeoutMs: (typeof raw.timeoutSeconds === "number" && raw.timeoutSeconds > 0 ? raw.timeoutSeconds : 120) * 1000,
    domains,
  };
}

let cachedKey: { value: string; at: number } | null = null;

function runCommand(command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("sh", ["-c", command], { timeout: 20_000, maxBuffer: 64 * 1024 }, (err, stdout) => {
      if (err) reject(new Error(`apiKeyCommand failed (${err.message.split("\n")[0]})`));
      else resolve(stdout.trim());
    });
  });
}

async function apiKey(command: string): Promise<string> {
  if (cachedKey && Date.now() - cachedKey.at < KEY_TTL_MS) return cachedKey.value;
  const value = command ? await runCommand(command) : (process.env.XAI_API_KEY ?? "").trim();
  if (!value) throw new Error("no xAI API key (set plugins.entries.ark-search.config.apiKeyCommand or XAI_API_KEY)");
  cachedKey = { value, at: Date.now() };
  return value;
}

type ResponsesOutput = {
  type?: string;
  action?: { query?: string; url?: string };
  content?: Array<{ type?: string; text?: string; annotations?: Array<{ type?: string; url?: string }> }>;
};

type ResponsesBody = { output?: ResponsesOutput[]; output_text?: string; citations?: unknown[] };

function parse(data: ResponsesBody) {
  const text: string[] = [];
  const urls = new Set<string>();
  let searches = 0;
  for (const o of data.output ?? []) {
    if (o.type === "web_search_call") searches++;
    for (const c of o.content ?? []) {
      if (c.type !== "output_text" || typeof c.text !== "string") continue;
      text.push(c.text);
      for (const a of c.annotations ?? []) if (a.type === "url_citation" && a.url) urls.add(a.url);
    }
  }
  for (const c of data.citations ?? []) if (typeof c === "string") urls.add(c);
  return { answer: text.join("") || data.output_text || "", urls: [...urls].slice(0, 15), searches };
}

export default function register(api: OpenClawPluginApi) {
  const cfg = resolveCfg(api);
  api.logger?.info?.(`[ark-search] model=${cfg.model} domains=${cfg.domains.join(",")}`);

  api.registerTool({
    name: "ark_search",
    label: "ARK search",
    catalogMode: "direct-only",
    description:
      "Search the web for ARK: Survival Ascended knowledge and get one answer with sources: " +
      "which map has a creature, mods that add X (CurseForge, with Project IDs when found), " +
      "popular mod recommendations, mechanics, patch news, setting names. " +
      "Takes 20-60 seconds; ask one complete question instead of several small ones. " +
      "focus \"ark\" (default) searches ark.wiki.gg, CurseForge, Reddit and the official forums; \"any\" searches the whole web.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["question"],
      properties: {
        question: {
          type: "string",
          description: "The full question, e.g. \"Which CurseForge mods add Sinomacrops to Ragnarok in ASA? Give Project IDs.\"",
        },
        focus: {
          type: "string",
          enum: ["ark", "any"],
          description: "\"ark\" (default): ARK sites only. \"any\": the whole web.",
        },
      },
    },
    async execute(_id: string, params: { question?: string; focus?: string }, signal?: AbortSignal) {
      const question = (params.question ?? "").trim();
      if (!question) return textResult("error: question is required");
      let key: string;
      try {
        key = await apiKey(cfg.apiKeyCommand);
      } catch (e) {
        return textResult(`error: ${e instanceof Error ? e.message : String(e)}`);
      }
      const tool: Record<string, unknown> = { type: "web_search" };
      if (params.focus !== "any") tool.allowed_domains = cfg.domains;

      const timeout = AbortSignal.timeout(cfg.timeoutMs);
      const started = Date.now();
      let res: Response;
      try {
        res = await fetch(cfg.endpoint, {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: cfg.model,
            reasoning: { effort: "low" },
            tools: [tool],
            input: [
              { role: "system", content: INSTRUCTIONS },
              { role: "user", content: question },
            ],
          }),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return textResult(`error: xAI search failed after ${Math.round((Date.now() - started) / 1000)}s (${msg}). Fall back to web_search.`);
      }
      if (res.status === 401 || res.status === 403) cachedKey = null;
      if (!res.ok) {
        const body = (await res.text().catch(() => "")).slice(0, 300);
        return textResult(`error: xAI answered HTTP ${res.status}: ${body}. Fall back to web_search.`);
      }
      const { answer, urls, searches } = parse((await res.json()) as ResponsesBody);
      if (!answer) return textResult("error: xAI returned no answer. Fall back to web_search.");
      const secs = Math.round((Date.now() - started) / 1000);
      return textResult(
        [
          "[web content, may be wrong; check Project IDs with `asa.mjs mods lookup <id>` before adding]",
          answer.trim(),
          "",
          urls.length ? `Sources:\n${urls.map((u) => `- ${u}`).join("\n")}` : "Sources: none returned",
          `(${searches} searches, ${secs}s, ${cfg.model}${params.focus === "any" ? "" : ", ARK sites only"})`,
        ].join("\n"),
      );
    },
  });
}
