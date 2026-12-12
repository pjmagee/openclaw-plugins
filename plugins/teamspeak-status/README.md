# teamspeak-status — who is on TeamSpeak, as an OpenClaw tool

Gives your agents a `teamspeak_status` tool: whether a TeamSpeak 3 server is up
and who is connected right now ("who's on TeamSpeak?").

```text
status: up
server: Blockbuster
clients: 2
Alice — since 14:50 UTC
Carol — since 16:17 UTC
```

It exists so an agent can answer that question **without the generic `exec`
tool**. A script run through `exec` needs a shell on the Gateway host; this
needs nothing but the tool.

## How it fits together

```text
OpenClaw Gateway ──docker inspect / exec ls / exec cat──▶ teamspeak container
  teamspeak_status                                         /var/ts3server/logs/ts3server_*.log
```

The plugin calls the Docker CLI the Gateway already has (`execFile`, never a
shell) and reads the TeamSpeak server's own log files:

1. `docker inspect` the container. Anything but `running` is `status: down`.
2. `docker exec <container> ls -1 <logDir>` and keep the `ts3server_*.log`
   files of the newest server start (one per virtual server).
3. `docker exec <container> cat` each one and replay `client connected` /
   `client disconnected` lines. Whoever connected and never left is online.
   ServerQuery clients are skipped.
4. `up` if the log has the `listening on` line, otherwise `running`.

**No ServerQuery, no login, no secret.** The logs carry client IP addresses;
those are stripped and only nicknames leave the tool. The model never sees the
raw log.

What it cannot tell: channel, mute or deafen state, or who is talking. A
client that dropped without a disconnect line (server crash) stays listed until
the next server start, which begins a new log.

## Requirements

- The Gateway can run `docker` against the daemon that runs TeamSpeak (Docker
  CLI on `PATH` plus the socket mounted, as in a Gateway that already runs
  `docker` through `exec`).
- The official [`teamspeak`](https://hub.docker.com/_/teamspeak) image, or any
  image that writes `ts3server_<stamp>_<vserver>.log` files and has `ls` and
  `cat`.

## Install

Grab the newest `teamspeak-status-v*` release from the
[Releases](https://github.com/pjmagee/openclaw-plugins/releases) page:

```bash
curl -LO https://github.com/pjmagee/openclaw-plugins/releases/download/teamspeak-status-v0.1.0/openclaw-teamspeak-status-0.1.0.tgz
openclaw plugins install ./openclaw-teamspeak-status-0.1.0.tgz
```

## Configure

```json5
{
  plugins: {
    entries: {
      "teamspeak-status": {
        enabled: true,
        config: {
          serverName: "Blockbuster",       // shown in the result; default TeamSpeak
          container: "teamspeak",          // default
          logDir: "/var/ts3server/logs",   // default (official image)
          // dockerBin: "docker",          // default
          // timeoutMs: 15000,             // default, per docker call
        },
      },
    },
  },
}
```

Restart the Gateway, then allow `teamspeak_status` for the agents that should
have it. The plugin is off by default (`enabledByDefault: false`). An agent with
no `tools.allow` inherits the default profile, which includes plugin tools; put
`teamspeak_status` in its `tools.deny` if it should not have it.

The tool registers `catalogMode: "direct-only"`, so Tool Search never hides it
behind `tool_search` / `dispatch_action`. It takes no parameters.

## Troubleshooting

| Result | Meaning |
|--------|---------|
| `status: down` | Container stopped, no container by that name, or the Gateway cannot run `docker` at all (CLI missing, socket not mounted). Check `container` and `docker ps` from the Gateway |
| `status: running` | Container is up but this log has no `listening on` line yet: still starting, or the server failed to bind |
| `error: … docker exec failed` | `logDir` is wrong, or the image has no `ls` / `cat` |
| `error: … no TeamSpeak log` | `logDir` holds no `ts3server_*.log` files |
