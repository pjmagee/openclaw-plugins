# media-ops — Sonarr, Radarr, Plex and NZBGet as agent tools

Typed tools for a media-librarian agent: add, search, re-profile and remove titles
in Sonarr and Radarr the way the UI does, check Plex (read-only), and watch NZBGet
and qBittorrent download progress. It replaces a set
of shell helpers (`arr.sh`, `arr-find.sh`, `arr-remove.sh`, `arr-status.sh`,
`plex.sh`, `plex-search.sh`, `nzbget.sh`, `nzbget-health.sh`) that the agent ran
through `exec`. With this plugin the agent no longer needs `exec`, and the
credentials no longer sit in a plaintext env file.

```text
PREVIEW sonarr id=42 year=2015 title="The Expanse" files=62/62 episode files size=… path="/tv/The Expanse"
would DELETE /api/v3/series/42?deleteFiles=false&addImportListExclusion=false deleteFiles=false exclude=false
NOT DELETED
```

## Tools

| Tool | Parameters | What it does |
|------|------------|--------------|
| `media_status` | none | Sonarr/Radarr system status and queues, Plex identity and libraries, NZBGet health, qBittorrent progress. One snapshot |
| `media_arr_find` | `app` (`sonarr`\|`radarr`), `query` | Find a title already in the library by title, `Title YYYY`, library id or TVDB/TMDB id. Never deletes |
| `media_arr_lookup` | `app`, `query?`, `externalId?` | Search TVDB/TMDB the way Add New does. Read-only |
| `media_arr_add` | `app`, `query?`, `externalId?`, `qualityProfile?`, `rootFolderPath?`, `monitored?`, `search?` | Add a series or movie with library defaults. Ambiguous titles are not added |
| `media_arr_search` | `app`, `id`, `season?` | Search indexers again for missing files. Waits for the *arr command, then reports wanted/missing and queue. If it is still running, returns `STILL RUNNING` and wakes the same session with the result |
| `media_arr_update` | `app`, `id`, `qualityProfile?`, `monitored?` | Change quality profile or monitoring. Id only shows current settings |
| `media_arr_wanted` | `app`, `query?` | Wanted → Missing list. A query matches the series or movie title. Read-only |
| `media_arr_activity` | `app`, `query?`, `id?` | One title's files, missing episodes, queue state including import blocks, and recent history. Read-only |
| `media_arr_remove` | `app`, `id`, `confirm?`, `deleteFiles?`, `exclude?` | Remove one whole movie or series. Preview first; `confirm: true` only in a later turn |
| `media_arr_api` | `app`, `method` (`GET`\|`POST`\|`PUT`\|`DELETE`), `path` (`/api/…`), `body?` (JSON string), `confirm?` | Anything else in the v3 API: queue details, history, calendar. `DELETE` only for a queue entry, with confirmation |
| `media_progress` | none | Read-only download progress from *arr queues, including import-block messages, plus NZBGet and qBittorrent |
| `media_plex_search` | `query`, `type?` (`movie`\|`show`\|`season`\|`episode`), `limit?` | "Is it on Plex?" Library-owned matches only |
| `media_plex_get` | `path` | Read-only `GET` against the Plex API |
| `media_nzbget_health` | `historyLimit?` (40), `logLimit?` (30) | Server state, queue health, failed history items, recent warnings and errors |
| `media_nzbget_query` | `method` (`status`\|`version`\|`listgroups`\|`history`\|`log`), `includeHidden?`, `from?`, `count?` | Read-only JSON-RPC |
| `media_nzbget_edit` | `command` (`GroupPause`\|`GroupResume`\|`GroupDelete`\|`HistoryDelete`\|`HistoryReturn`), `ids`, `confirm?` | Queue/history edits by NZBID. Preview first; `confirm: true` only in a later turn |

All tools are registered `catalogMode: "direct-only"`, so Tool Search never hides
them.

## Guard rails, in code

The old scripts relied on the agent's instructions for these. The plugin enforces them.

- **Removing a title takes two turns.** A call without `confirm` returns a preview
  and records it against the session. A `confirm: true` call is accepted only when
  a preview for the same app and id exists, it came from an **earlier agent run**
  of the same session, and it is under 30 minutes old. Each preview works once.
  The same rule covers `media_nzbget_edit` (same command and ids) and queue
  deletes through `media_arr_api` (same path). Previews live in gateway memory; a
  restart means previewing again.
- **Library deletes only through `media_arr_remove`.** `media_arr_api` refuses
  `DELETE` on anything but `/api/v3/queue/{id}`. After a confirmed removal the
  record is read again and must return 404.
- **Plex is read-only.** `media_plex_get` and `media_plex_search` only send `GET`.
- **Lookup query values may contain spaces.** `media_arr_api` and `media_plex_get`
  accept paths such as `/api/v3/series/lookup?term=Harry Potter` and encode the
  query before the request. Whitespace in the path itself is still rejected.
- **No NZBGet `config`.** It returns every NZBGet option, passwords included, so
  it is not callable. Arbitrary RPC methods are not callable either.
- **No secrets in output.** Credentials go in headers (`X-Api-Key`,
  `X-Plex-Token`, HTTP Basic), never in URLs. Credential fields in API responses
  (`apiKey`, `password`, `*Token`, and *arr `{ name: "apiKey", value }` settings)
  are replaced with `[redacted]`. Any configured secret value that still appears
  in a result or error is scrubbed. Nothing secret is logged.

## Configure

```json5
{
  plugins: {
    allow: ["media-ops"],
    entries: {
      "media-ops": {
        enabled: true,
        config: {
          sonarr: { url: "http://172.17.0.1:8989", apiKey: { source: "exec", provider: "onepassword", id: "<vault>/<item>/<field>" } },
          radarr: { url: "http://172.17.0.1:7878", apiKey: { source: "exec", provider: "onepassword", id: "<vault>/<item>/<field>" } },
          plex:   { url: "http://172.17.0.1:32400", token: { source: "exec", provider: "onepassword", id: "<vault>/<item>/<field>" } },
          nzbget: { url: "http://172.17.0.1:6789", username: "nzbget",
                    password: { source: "exec", provider: "onepassword", id: "<vault>/<item>/<field>" } },
        },
      },
    },
  },
  agents: { entries: { media: { tools: { allow: ["media_status", "media_arr_find" /* … */] } } } },
}
```

| Key | Default | |
|-----|---------|---|
| `sonarr.url` | `http://172.17.0.1:8989` | |
| `sonarr.apiKey` | none | SecretInput |
| `radarr.url` | `http://172.17.0.1:7878` | |
| `radarr.apiKey` | none | SecretInput |
| `plex.url` | `http://172.17.0.1:32400` | |
| `plex.token` | none | SecretInput |
| `nzbget.url` | `http://172.17.0.1:6789` | without `/jsonrpc` |
| `nzbget.username` | `nzbget` | plain string |
| `nzbget.password` | none | SecretInput |
| `qbittorrent.url` | `http://172.17.0.1:8123` | Read-only WebUI. No credential when the subnet whitelist allows the gateway |

The defaults are the Docker bridge gateway, the host as seen from inside the
OpenClaw container. A service with no credential configured fails only its own
tools, with a message naming the missing config key.

### How the secrets are resolved

A SecretInput is either a plain string or a SecretRef `{ source, provider, id }`.
Verified against OpenClaw 2026.12.10:

1. The manifest lists the four secret paths under
   `configContracts.secretInputs.paths`, each with `expected: "string"` and
   `ownerKind: "capability"`. That is what makes the gateway's secrets runtime
   resolve a SecretRef at `plugins.entries.media-ops.config.<path>`. The config
   schema is validated against the authored value, so it accepts both shapes. A
   provider failure degrades only that path's owner, not the gateway.
2. At call time the plugin asks `getPreparedPluginSecretInput("media-ops", path)`
   from `openclaw/plugin-sdk/secret-input-runtime`. It returns the resolved value
   only inside this plugin's own tool call, and only for a SecretRef.
3. A plain string, or a gateway where the SDK import is unavailable, falls back to
   the live runtime config (`api.runtime.config.current()`, already resolved),
   then to the registration config.
4. A SecretRef that is still unresolved produces
   `… is a SecretRef the gateway has not resolved`. The value is never echoed.

`package.json` declares `openclaw` as an optional peer dependency, so
`openclaw plugins install` links the host package and the SDK import resolves.

## Install

```bash
curl -LO https://github.com/pjmagee/openclaw-plugins/releases/download/media-ops-v0.2.1/openclaw-media-ops-0.2.1.tgz
openclaw plugins install ./openclaw-media-ops-0.2.1.tgz
```

Restart the gateway after installing or changing secrets
(`openclaw secrets reload` re-resolves SecretRefs without a restart).

## Troubleshooting

| Symptom | Meaning |
|---------|---------|
| `… is not set.` | That service has no credential in the plugin config |
| `… is a SecretRef the gateway has not resolved` | The secret provider failed or the ref is wrong. Fix it, then `openclaw secrets reload` |
| `refused: the preview was made in this same turn` | Working as intended. Show the preview, wait for the user's yes |
| `refused: no matching preview` | No preview for that exact target in this session, or it is over 30 minutes old |
| `HTTP 401` | Wrong API key, token or NZBGet password |
