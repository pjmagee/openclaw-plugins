# swg-companions — headless SWG companions as OpenClaw tools

Gives an agent tools that drive **companion characters' own clients** through the
[companion manager](https://github.com/magaoidh-swg/swg-bots) HTTP API: who is
online, start and stop them, set profile and leader, follow, talk, and invite.

The manager runs one headless `core3client` per character. This plugin is a
thin client of that service. It does not talk to the game server itself.

## When to use this, and when to use `swg.mjs`

These are different hands.

| Ask | Use |
|---|---|
| "Have the party follow me", "tell Lyra to say hello", "invite me", "start Varo", "put Shae on the entertainer profile" | **this plugin.** It drives that character's client: movement, chat, invites, profile, leader. |
| "Give me master brawler", "spawn a house", "teleport us to the cave", "put credits in the bank" | **`swg.mjs`.** It is the GM console. It changes the world: skills, items, credits, teleport, spawns. A companion client cannot do those. |

Starting a companion only logs that character in. Walking them to a dungeon,
gearing them, or granting skills is still `swg.mjs` (or a server script it
runs). Following, grouping, and talking happen through these tools.

## Tools

Every tool takes a companion's **first name** (the roster key: `Lyra`, not
`Lyra Veen`).

| Tool | What it calls |
|---|---|
| `swg_companions_list` | `GET /companions` or `GET /companions/:name`. Optional `companion`. |
| `swg_companions_start` | One `companion`, a `companions` array, or `all: true` (`POST /companions/start`). |
| `swg_companions_stop` | One `companion`, or `all: true`. This logs them out. |
| `swg_companions_profile` | `POST /companions/:name/profile` with `profile` and optional `options`. |
| `swg_companions_leader` | `POST /companions/:name/leader` with `{ "name": "<leader>" }`. |
| `swg_companions_command` | `POST /companions/:name/command`. Raw client object. `logout` is rejected. |
| `swg_companions_follow` | Party, or the named `companions`, follow `leader`. |
| `swg_companions_stop_follow` | Stop following. Does not log out. Omit `companions` for the whole party. |
| `swg_companions_chat` | `channel` `say`, `tell` (requires `to`), or `group`, plus `text`. |
| `swg_companions_invite` | `/invite` `player`. |

List output is one block per character: online or offline (the manager phase
is kept when they are not online), profile, leader, where they are standing,
home, group, and the profile's status.

Chat and invite send the client's own commands:

```json
{ "cmd": "say", "text": "hello" }
{ "cmd": "tell", "to": "Dele", "text": "behind you" }
{ "cmd": "groupChat", "text": "ready" }
{ "cmd": "command", "name": "invite", "target": "Dele", "args": "" }
```

`swg_companions_command` is the escape hatch for anything else the client
accepts, for example `{ "cmd": "command", "name": "flourish", "args": "1" }`.

### Follow routes

Follow calls the manager's follow endpoints:

- `POST /companions/:name/follow` and `POST /companions/:name/stop-follow`
- `POST /companions/party/follow` and `POST /companions/party/stop`

The body is `{ "target": "<leader>" }` for the follow calls. When a route
answers **404** because it is not deployed yet, the plugin falls back to
`POST /companions/:name/command` with `{ "cmd": "follow", "target": "<leader>" }`
or `{ "cmd": "stop" }`. A 404 that says `unknown companion` does not fall
back; that name is not on the roster.

## Config (`plugins.entries.swg-companions.config`)

| Key | Default | |
|---|---|---|
| `baseUrl` | `http://127.0.0.1:8787` | Manager base URL. The manager binds loopback only, so this has to be an address the gateway process can open. |
| `tokenCommand` | none | Shell command that prints the bearer token. Falls back to `COMPANION_MANAGER_TOKEN`. |
| `timeoutMs` | `30000` | Per request. Start-all waits out the manager's login stagger inside that one call. |

```json5
{
  plugins: {
    allow: ["swg-companions"],
    entries: {
      "swg-companions": {
        enabled: true,
        config: {
          baseUrl: "http://127.0.0.1:8787",
          tokenCommand: "/path/to/read-companion-manager-token.sh",
        },
      },
    },
  },
}
```

The token is read when a tool runs. It is sent as `Authorization: Bearer`, and
it is never logged, never put in a tool result, and stripped if the manager
echoes it back in an error.

An agent with a `tools.allow` list only sees tools named there. Add the
`swg_companions_*` tools to that list. An agent with no allow list inherits
the default profile, which includes plugin tools; put the names in
`tools.deny` if it should not have them.

## Errors

| Result | Meaning |
|---|---|
| `cannot reach the companion manager at <url>` | Nothing accepted the connection, or it dropped. The manager is down, or `baseUrl` is not reachable from the gateway. |
| `did not respond within …ms` | The connection opened and the request timed out. |
| `unknown companion <name>` | That first name is not on the roster. |
| `rejected the bearer token` | The token is missing on the manager's side or does not match. |
| `no companion manager token` | Neither `tokenCommand` nor `COMPANION_MANAGER_TOKEN` produced a token. |
| `tokenCommand failed` | The command exited non-zero. Its output is discarded, so a partial token cannot leak into the tool result. |

## Install

Grab the newest `swg-companions-v*` release from the
[Releases](https://github.com/pjmagee/openclaw-plugins/releases) page:

```bash
curl -LO https://github.com/pjmagee/openclaw-plugins/releases/download/swg-companions-v0.1.0/openclaw-swg-companions-0.1.0.tgz
openclaw plugins install ./openclaw-swg-companions-0.1.0.tgz
```

Restart the gateway after installing. The manager itself is a separate
process (`COMPANION_MANAGER_TOKEN`, roster, `core3client`); this package does
not start it.
