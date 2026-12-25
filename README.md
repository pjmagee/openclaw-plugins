# openclaw-plugins

Custom [OpenClaw](https://docs.openclaw.ai) plugins, extracted from the private
monorepo that runs our home Unraid fleet. Everything here runs live on that
fleet first — what you see is what we operate, minus the secrets (there are
none in this repo, by design: plugins read their settings from
`plugins.entries.<id>.config` and environment variables, never from committed
files).

They are published both as working software and as worked examples of the
OpenClaw plugin SDK: `openclaw.plugin.json` manifests, `configSchema`
validation, `api.registerTool`, and text-result tool implementations.

## Plugins

| Plugin | What it does | Companion service |
|--------|--------------|-------------------|
| [`thermopro`](plugins/thermopro) | Room temperature / humidity / battery readings from ThermoPro TP3x BLE sensors as an agent tool | [`thermopro-ble`](https://github.com/pjmagee/unraid-apps/tree/main/containers/thermopro-ble) (`ghcr.io/pjmagee/thermopro-ble`) |
| [`redbot-control`](plugins/redbot-control) | Drive Red-DiscordBot (status, voice, play/skip/stop) over its official JSON-RPC | the bundled [`openclawrpc` cog](plugins/redbot-control/cog/openclawrpc) + a socat forwarder |
| [`yt-media`](plugins/yt-media) | Stream YouTube media audio (music, videos, podcasts) into Discord voice, with AI-speech ducking and self-mute/deafen tools | `yt-dlp` + `ffmpeg` (libopus); optional cookie-refresh command |
| [`whisper-wake-gate`](plugins/whisper-wake-gate) | Local wake-word gating: transcribe utterances on your own hardware, only act when the wake name matches — fail closed, tested spec | any OpenAI-compatible STT, e.g. [`speaches`](https://github.com/speaches-ai/speaches) or [`npu-stt`](https://github.com/pjmagee/unraid-apps/tree/main/containers/npu-stt) |
| [`ark-search`](plugins/ark-search) | `ark_search`: Grok web search focused on ARK: Survival Ascended sources (wiki, CurseForge, Reddit), returning one cited answer. Scoped to the agents that allow it | xAI API key |
| [`teamspeak-status`](plugins/teamspeak-status) | `teamspeak_status`: who is on a TeamSpeak 3 server and whether it is up, from the server's logs via Docker. Nicknames only, no ServerQuery login, so an agent needs no `exec` for it | the official `teamspeak` container |
| [`dragonwilds-ops`](plugins/dragonwilds-ops) | Status, logs, Steam patch notes, save backups and restarts for RuneScape: Dragonwilds servers. Each agent is bound to one server by agent id, and no tool takes a server argument | Docker CLI + host socket in the gateway |
| [`media-ops`](plugins/media-ops) | Sonarr and Radarr as UI-style library tools (lookup, add, search, quality, confirmed removal), plus read-only Plex, NZBGet and qBittorrent progress. Credentials are SecretRefs; destructive calls need a preview in an earlier turn | Sonarr, Radarr, Plex, NZBGet, qBittorrent |
| [`ark-ops`](plugins/ark-ops) | `asa`: one ARK: Survival Ascended server through the bundled asa.mjs helper (status, validated config and mods, backups, events, maps, RCON, guarded restarts), run with an argument list so the agent needs no `exec`. Long commands wake the session when they finish | an ARK: Survival Ascended server in Docker |
| [`xai-realtime-voice`](plugins/xai-realtime-voice) | The full wake-gated Grok voice stack for Discord: local wake-gating, mic presence, working-cue audio, speech-ducking integration — with the runtime patches stock 2026.7.x needs, documented honestly | xAI API key; the wake gate above; [patches](plugins/xai-realtime-voice/patches) for the gated flow |

## Installing

Each plugin is released as an npm-style tarball on this repo's
[Releases](../../releases) page, one release per plugin version
(tag `<id>-v<semver>`). Pick the newest release for the plugin you want and
install from the tarball — pinned URLs, so an unrelated plugin's release can
never change what you download:

```bash
curl -LO https://github.com/pjmagee/openclaw-plugins/releases/download/thermopro-v0.1.1/openclaw-thermopro-0.1.1.tgz
openclaw plugins install ./openclaw-thermopro-0.1.1.tgz
```

Then enable and configure it in `openclaw.json`:

```json5
{
  plugins: {
    entries: {
      thermopro: {
        enabled: true,
        config: { baseUrl: "http://172.17.0.1:8102" },
      },
    },
  },
}
```

Restart the Gateway after plugin changes. Each plugin's README documents its
config schema and any companion services it talks to.

> Plugins execute inside your Gateway process. Read the source before
> installing — it's short, that's the point.

## Layout

```text
plugins/<id>/
  openclaw.plugin.json   # manifest: id, name, version, configSchema
  package.json           # openclaw.extensions -> entry file(s)
  index.ts               # the source of truth — read this
  dist/index.js          # transpiled at pack time (not committed): OpenClaw
                         # loads .ts directly only for source checkouts and
                         # link-installs; tarball installs require compiled JS
  README.md
types/                   # minimal plugin-sdk type shim so CI can typecheck
                         # without installing the full openclaw package
```

## Versioning & releases

Per-plugin tags: `<id>-v<semver>` (e.g. `thermopro-v0.1.0`). CI typechecks,
packs the plugin with `npm pack`, verifies the tag version matches the
plugin's `package.json`/manifest version, and attaches the tarball to a
GitHub release. An unchanged version never gets republished with different
bytes.

## License

[MIT](LICENSE)
