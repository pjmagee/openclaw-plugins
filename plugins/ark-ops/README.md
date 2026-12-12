# ark-ops — an ARK: Survival Ascended server as one OpenClaw tool

Gives one agent an `asa` tool that runs the bundled `asa.mjs` helper against an
ARK: Survival Ascended dedicated server in Docker: status, players, logs,
validated `Game.ini` / `GameUserSettings.ini` changes with history and revert,
CurseForge mods, backups, seasonal events, launch options, map switches, RCON and
guarded restarts.

It exists so the agent can run its server **without the generic `exec` tool**.
With `exec`, the agent had a shell on the Gateway host, and the Gateway has the
Docker socket. With this plugin it has exactly the commands `asa.mjs` implements.

## How it fits together

```text
agent ──asa(args: ["config","set",…])──▶ plugin ──node asa.mjs config set …──▶ docker CLI ──▶ ArkAscended
                                          (argument list, no shell)          (throwaway alpine for host files)
```

- `asa.mjs` ships inside this package, so the agent's file tools cannot edit it.
  Its state (lock, restart window, config history, audit, watchdog memory) lives in
  `/root/.openclaw/ark-ops/state`, outside the agent workspace. A first run moves the
  old `workspace-ark-ascended/state` there.
- Only `agentId` (default `ark-ascended`) gets the tool. The gateway supplies the
  agent id from the session key; the model cannot choose it.
- `watchdog` and `catalog build` are refused. The watchdog is run by the host every
  5 minutes (`docker exec OpenClaw node /root/.openclaw/extensions/ark-ops/asa.mjs watchdog`).
- The guards are in `asa.mjs`, not in prose: one change at a time, at most 3
  restarts per 30 minutes, passwords redacted, protected ini keys refused,
  destructive actions need `--yes`.

### Long commands

Restarts, map switches and updates stop the server, wait for the world save and
wait up to 15 minutes for it to come back. The tool waits `foregroundSeconds`
(default 45). If the command is still running it answers `STILL RUNNING`, and
when the command ends it wakes the same session with the output through
`api.runtime.system.enqueueSessionEvent`. The agent tells the channel and ends
its turn instead of blocking it. If the runtime cannot wake sessions, the call
simply waits for the command to finish.

## Config

```json5
plugins: {
  allow: ["ark-ops"],
  entries: {
    "ark-ops": {
      enabled: true,
      config: {
        agentId: "ark-ascended",   // the only agent that gets `asa`
        foregroundSeconds: 45,
        maxRunMinutes: 40,
      },
    },
  },
},
agents: { entries: { "ark-ascended": { tools: {
  allow: ["asa", "read", "write", "edit", "message", /* … */],
  deny: ["exec", "process", "apply_patch"],
  fs: { workspaceOnly: true },
} } } },
```

`asa.mjs` reads the CurseForge API key through
`/root/.openclaw/credentials/onepassword/read-curseforge-api-key.sh` and expects
the Docker CLI on `PATH`. Server-specific values (container, ports, host paths,
Discord channel) are constants at the top of `asa.mjs`.

## Development

```bash
npm test                      # args + config tests
node plugins/ark-ops/asa.mjs help
```
