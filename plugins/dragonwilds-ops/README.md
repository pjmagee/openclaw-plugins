# dragonwilds-ops

Five `dragonwilds_*` tools that let an OpenClaw agent look after **one**
RuneScape: Dragonwilds dedicated server: status, logs, official patch notes,
save backups and restarts. They replace a set of shell helpers the agents used
to run through `exec`, so those agents no longer need `exec` at all.

## Scope: one agent, one server

Each agent is bound to exactly one server in `config.agents`, keyed by agent id.
The plugin registers a **tool factory**; the gateway calls it for every agent
run with the run's agent id, which it resolves from the session key
(`agent:<id>:…`), not from anything the model says. So:

- An agent with no entry in `agents` gets **no** `dragonwilds_*` tools.
- A bound agent's tools are built for its server only. Container, world and
  paths are fixed when the tools are created.
- **No tool takes a server argument.** There is nothing a prompt can aim at
  another guild's server, so there is no "foreign alias" check left to do.
- An invalid entry (bad container name, a relative path, `:` in a path) refuses
  that agent and logs a warning. The plugin never falls back to a guess.

## Tools

| Tool | Parameters | What it does |
|---|---|---|
| `dragonwilds_status` | none | `docker ps` (anchored `name=^/<container>$`), state / start time / restart count / OOM / exit code, last 8 log lines |
| `dragonwilds_news` | `count` 1–10 (default `newsCount`) | Steam News API for `steamAppId`: TITLE, DATE, TAGS, RESTART_SERVERS, URL, BODY. Game-wide, with a banner naming the agent's one server |
| `dragonwilds_logs` | `tail` 1–2000 (default 80), `filter` case-insensitive regex (≤200 chars) | Recent log lines, optionally filtered. No match is reported as normal, not as a failure |
| `dragonwilds_backup` | `action`: `create` (default) \| `list` | `create` tars `savePath` into `backupDir`, copies it into the agent workspace, prunes, and says whether it fits Discord's upload limit. `list` shows backups newest first and the date of the last scheduled daily backup |
| `dragonwilds_restart` | `mode`: `restart` (default) \| `recreate` | `restart`: `docker stop -t 120` + `docker start` (SteamCMD updates on start). `recreate`: `docker compose up -d --force-recreate` in `composeDir`; falls back to restart when compose is unavailable |

All tools return plain text and are registered `catalogMode: "direct-only"`.
There is no restore: replacing live save files is a job for a human on the host.

## How it runs

The gateway needs the Docker CLI (`/usr/bin/docker`) and the host socket
(`/var/run/docker.sock`). Commands run with `child_process.spawn` and an
argument array; no shell is involved on the gateway side.

The gateway does not mount game appdata, so backups run in a throwaway
`alpine:3` container (falling back to `alpine/socat:latest` if that image is
already present and `alpine:3` is not). The container mounts only that server's
save dir (read-only) and its backup targets. The scripts it runs are fixed
strings; file names and counts go in as positional arguments. That is why the
backup paths in config are **host** paths.

`recreate` runs the Compose v2 binary standalone (`composePath`, default
`/root/.openclaw/cli-plugins/docker-compose`) from `composeDir`. It is the same
binary `docker compose` would load as a CLI plugin, so project name and override
files resolve the same way, without linking anything into `~/.docker`. If the
binary is missing or `version` fails, it warns and does a plain restart.

## Config (`plugins.entries.dragonwilds-ops.config`)

| Key | Default | |
|---|---|---|
| `agents` | `{}` | agent id → server (below). Unlisted agents get no tools |
| `dockerPath` | `/usr/bin/docker` | |
| `composePath` | `/root/.openclaw/cli-plugins/docker-compose` | used by `recreate` |
| `steamAppId` | `1374490` | RuneScape: Dragonwilds |
| `newsCount` | `3` | posts when the model gives no `count` |
| `newsMaxLength` | `1500` | Steam `maxlength` per post |

Per agent:

| Key | Required | |
|---|---|---|
| `container` | yes | Docker container name |
| `world` | yes | World display name |
| `composeDir` | yes | Compose project dir **as the gateway sees it** |
| `serverDir` | yes | HOST path, holds `.last_backup_date` |
| `savePath` | yes | HOST path of the save dir to back up |
| `backupDir` | yes | HOST path backups are written to |
| `agentBackupHost` | yes | HOST path of the agent-workspace copy |
| `agentBackupInner` | yes | the same dir as the gateway sees it, reported for the `message` tool's `filePath` |
| `keepBackups` | no (10) | on-demand backups kept in `backupDir` |
| `agentBackupKeep` | no (2) | on-demand backups kept in the workspace copy |
| `copypartyUrl` | no | link offered when a backup is too large to attach |
| `discordMaxMb` | no (10) | the guild's upload limit |

```json5
{
  plugins: {
    allow: ["dragonwilds-ops"],
    entries: {
      "dragonwilds-ops": {
        enabled: true,
        config: {
          agents: {
            "my-dragonwilds-agent": {
              container: "dragonwilds-main",
              world: "My World",
              composeDir: "/compose/dragonwilds-main",
              serverDir: "/mnt/user/appdata/dragonwilds-main/server",
              savePath: "/mnt/user/appdata/dragonwilds-main/server/RSDragonwilds/Saved",
              backupDir: "/mnt/user/appdata/dragonwilds-main/server/backup",
              agentBackupHost: "/mnt/user/appdata/openclaw/config/workspace-my-dragonwilds-agent/backups",
              agentBackupInner: "/root/.openclaw/workspace-my-dragonwilds-agent/backups",
              discordMaxMb: 10,
            },
          },
        },
      },
    },
  },
  agents: {
    entries: {
      "my-dragonwilds-agent": {
        tools: { allow: ["dragonwilds_status", "dragonwilds_news", "dragonwilds_logs", "dragonwilds_backup", "dragonwilds_restart" /* … */] },
      },
    },
  },
}
```

## Install

```bash
curl -LO https://github.com/pjmagee/openclaw-plugins/releases/download/dragonwilds-ops-v0.1.0/openclaw-dragonwilds-ops-0.1.0.tgz
openclaw plugins install ./openclaw-dragonwilds-ops-0.1.0.tgz
```

Restart the gateway after installing.
