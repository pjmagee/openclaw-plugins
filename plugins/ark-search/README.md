# ark-search

`ark_search`: a Grok web search tool for an OpenClaw agent that runs an **ARK: Survival
Ascended** server. It calls the xAI Responses API with the server-side `web_search`
tool and returns **one answer with sources**, not a page of snippets.

By default the search is limited to the sites that actually know ASA: `ark.wiki.gg`,
`curseforge.com`, `reddit.com`, `survivetheark.com` and `playark.com`. With
`focus: "any"` the model searches the whole web. The instructions keep it on ASA
rather than ASE (Survival Evolved), and tell it to report CurseForge Project IDs only
when a source shows them. It never guesses one.

Good for: "which map has Sinomacrops?", "is there a mod that stops wild dinos
stealing?", "popular QoL mods we're missing?", "what's the ini key for…".

## Why a plugin, not the global `web_search` provider

OpenClaw's `tools.web.search.provider` is gateway-wide. Switching it to Grok changes,
and bills, every agent's searches. This tool exists only for agents that list
`ark_search` in `tools.allow`. It also registers `catalogMode: "direct-only"`, so Tool
Search never hides it behind `tool_search` / `dispatch_action`; that is where smaller
models lose `web_search`.

## Cost and speed

One question is typically 5–8 Grok searches, **30–40 s**, about **$0.09** on `grok-4.3`
(measured 2026-11). Tell the agent to announce a slow lookup and to ask one complete
question rather than several small ones.

## Config (`plugins.entries.ark-search.config`)

| Key | Default | |
|---|---|---|
| `model` | `grok-4.3` | xAI model that runs the search |
| `apiKey` | none | xAI API key: a [SecretRef](https://docs.openclaw.ai/gateway/secrets) (recommended) or a plain string; falls back to `XAI_API_KEY`. 0.2.0 removed `apiKeyCommand` |
| `endpoint` | `https://api.x.ai/v1/responses` | |
| `timeoutSeconds` | `120` | |
| `domains` | the five above | domains for `focus: "ark"`; xAI allows at most 5 |

```json5
{
  plugins: {
    allow: ["ark-search"],
    entries: {
      "ark-search": {
        enabled: true,
        config: { model: "grok-4.3", apiKey: { source: "exec", provider: "onepassword", id: "<vault>/<item>/credential" } },
      },
    },
  },
  agents: { entries: { "my-ark-agent": { tools: { allow: ["ark_search" /* … */] } } } },
}
```

An agent with **no** `tools.allow` inherits the default profile, which includes plugin
tools. Put `ark_search` in its `tools.deny` if it should not have it.

The key is read once and cached for 30 minutes in the gateway process. It is never
logged or returned to the model.

## Install

```bash
curl -LO https://github.com/pjmagee/openclaw-plugins/releases/download/ark-search-v0.1.0/openclaw-ark-search-0.1.0.tgz
openclaw plugins install ./openclaw-ark-search-0.1.0.tgz
```

Restart the gateway after installing.
