#!/usr/bin/env node
// asa.mjs — the ARK: Survival Ascended agent's one way to touch its server.
//
// Shipped inside the ark-ops OpenClaw plugin. The agent never runs it directly: the
// plugin's `asa` tool runs `node asa.mjs <args>` with an argument list (no shell), and
// the Tower User Script ark-ascended-watchdog runs `asa.mjs watchdog` every 5 minutes.
// Because it lives in the plugin's install directory, not the agent workspace, the agent
// cannot edit it, and its state (lock, restart window, history, audit) lives outside the
// workspace too.
//
// Bound to ONE container (ArkAscended, stacks/ark-ascended). Nothing here takes a
// container or path argument, so the agent cannot point it anywhere else.
//
// OpenClaw does not mount the game's appdata. Reads and writes of host files go
// through a throwaway alpine container that mounts exactly the directory needed;
// that is the same pattern as the Dragonwilds backup helper.
//
// Mechanical guards live here, not in prose (apps/OpenClaw/COST.md principle 8):
//   * one mutation at a time (lock file)
//   * at most 3 server restarts per 30 minutes, whatever the cause, unless --force
//   * passwords are redacted from everything this prints or hands to Discord
//   * protected ini keys (passwords, ports, RCON, mods) cannot be set
//   * removing mods needs --yes; restoring a world is not possible from here
//
// MASTER COPY: plugins/ark-ops/asa.mjs in pjmagee/openclaw-plugins. Released with the
// plugin and pinned in the unraid repo's apps/OpenClaw/patches/MANIFEST.json.

import { spawnSync, spawn as spawnAsync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import zlib from 'node:zlib';

// ── scope ─────────────────────────────────────────────────────────────────────
const C = {
  container: 'ArkAscended',
  gameApp: '2430930',          // dedicated server (SteamCMD)
  newsApp: '2399830',          // the game itself (patch notes)
  cfGameId: '83374',           // CurseForge game id for ASA
  join: 'unraid.magaoidh.pro:7777',
  rconHost: '172.17.0.1',
  rconPort: 27030,
  uid: '99', gid: '100',
  hostRoot: '/mnt/cache/appdata/ark-ascended',
  get hostServer() { return `${this.hostRoot}/serverfiles`; },
  get hostSaved() { return `${this.hostServer}/ShooterGame/Saved`; },
  get hostConfig() { return `${this.hostSaved}/Config/WindowsServer`; },
  get hostLogs() { return `${this.hostSaved}/Logs`; },
  get hostBackups() { return `${this.hostRoot}/Backups`; },
  ws: '/root/.openclaw/workspace-ark-ascended',
  hostWs: '/mnt/cache/appdata/openclaw/config/workspace-ark-ascended',
  discordMaxMB: 10,            // BLOCKBUSTER guild upload ceiling (no boost)
  keepOnDemand: 5,             // asa-ondemand-*.tar.gz kept in Backups/
  keepHistory: 60,             // config snapshots kept
  restartWindowMin: 30,
  restartMaxInWindow: 3,
  // Memory cap. Compose sets the baseline (24g); the agent and the watchdog may move it
  // inside these bounds with `docker update`, and every start re-applies the choice, so
  // it survives restarts and a compose recreate. Above the ceiling is Patrick's call.
  memMinGiB: 20, memMaxGiB: 28, memStepGiB: 2,
  // Watchdog (asa watchdog, every 5 min from the Tower User Script).
  discordChannel: '1561766140852699268',      // BLOCKBUSTER #general, where players talk to the bot
  get agentSession() { return `agent:ark-ascended:discord:channel:${this.discordChannel}`; },
  bootStuckMin: 25,            // running this long without READY (and no crash) is an incident
  modCheckEveryMin: 30,        // CurseForge mod-update poll interval
};
const OUTBOX = `${C.ws}/outbox`;
const HOST_OUTBOX = `${C.hostWs}/outbox`;
// Outside the workspace on purpose: the agent's file tools are limited to its
// workspace, so it cannot clear the lock or the restart window.
const STATE = '/root/.openclaw/ark-ops/state';
const OLD_STATE = `${C.ws}/state`;
// One-time move of the pre-plugin state. rename() fails across filesystems (EXDEV), so
// fall back to copy-then-remove; never start silently empty while the old state exists,
// or the restart window, config history and audit trail would be lost.
function migrateState() {
  if (fs.existsSync(STATE) || !fs.existsSync(OLD_STATE)) return;
  fs.mkdirSync(path.dirname(STATE), { recursive: true });
  try {
    fs.renameSync(OLD_STATE, STATE);
  } catch (e) {
    if (fs.existsSync(STATE) && !fs.existsSync(OLD_STATE)) return; // another run moved it
    if (e.code !== 'EXDEV') throw e;
    const tmp = `${STATE}.migrating-${process.pid}`;
    fs.cpSync(OLD_STATE, tmp, { recursive: true, preserveTimestamps: true });
    fs.renameSync(tmp, STATE);
    fs.rmSync(OLD_STATE, { recursive: true, force: true });
  }
}
try { migrateState(); } catch (e) {
  console.error(`ERROR: could not move old state ${OLD_STATE} -> ${STATE}: ${e.message}`);
  process.exit(5);
}
const HISTORY = `${STATE}/config-history`;
const AUDIT = `${STATE}/audit.jsonl`;
const LOCK = `${STATE}/asa.lock`;
const RESTARTS = `${STATE}/restarts.json`;
const INI_FILES = ['Game.ini', 'GameUserSettings.ini'];
const MODS_FILE = 'mods.txt';          // lives beside the ini files; read by the entrypoint wrapper
const LAUNCH_FILE = 'launch-options.txt'; // extra -Flag[=value] launch options; read by the wrapper
const MAP_FILE = 'map.txt';            // the map to load (e.g. TheIsland_WP); read by the wrapper
const MANAGED = [...INI_FILES, MODS_FILE, LAUNCH_FILE, MAP_FILE];
const EFFECTIVE = '.asa-launch-effective'; // written by the wrapper in serverfiles/ at each start
const UPDATE_STATUS = '.asa-update-status';  // the wrapper's SteamCMD result for the last start
const LIMITS = `${STATE}/limits.json`;      // agent/watchdog memory choice, re-applied on every start
const WATCHDOG = `${STATE}/watchdog.json`;  // watchdog memory: incidents already reported, last checks
const WATCHDOG_LOG = `${STATE}/watchdog.log`;

// ── small utilities ───────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (...a) => console.log(...a);
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
class Refusal extends Error { constructor(msg, code = 4) { super(msg); this.code = code; } }

function redact(text) {
  return String(text)
    .replace(/^(\s*[^=\r\n]*password[^=\r\n]*=).*$/gim, '$1<redacted>')
    .replace(/(password=)("[^"]*"|[^?\s"]*)/gi, '$1<redacted>');
}

function docker(args, { input, allowFail = false, timeout = 15 * 60 * 1000 } = {}) {
  const r = spawnSync('docker', args, { input, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, timeout });
  if (r.error) throw new Refusal(`docker ${args[0]} failed: ${r.error.message}`, 5);
  if (r.status !== 0 && !allowFail) {
    throw new Refusal(`docker ${args[0]} exited ${r.status}: ${redact((r.stderr || r.stdout || '').trim()).slice(0, 800)}`, 5);
  }
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

let _img;
function img() {
  if (_img) return _img;
  for (const cand of ['alpine:3.20', 'alpine:3']) {
    if (docker(['image', 'inspect', cand], { allowFail: true }).code === 0) return (_img = cand);
  }
  return (_img = 'alpine:3');
}

const SAFE_NAME = /^[A-Za-z0-9._-]+$/;
// Read one file from a host directory. Returns null when it does not exist.
function hostRead(dir, name) {
  if (!SAFE_NAME.test(name)) throw new Error(`bad file name ${name}`);
  const r = docker(['run', '--rm', '--network', 'none', '-v', `${dir}:/d:ro`, '--entrypoint', 'sh', img(), '-c',
    `[ -f "/d/${name}" ] || exit 44; cat "/d/${name}"`], { allowFail: true });
  if (r.code === 44) return null;
  if (r.code !== 0) throw new Refusal(`could not read ${name}: ${r.stderr.trim()}`, 5);
  return r.stdout;
}
// Atomically replace one file in a host directory, owned like the game's own files.
function hostWrite(dir, name, content) {
  if (!SAFE_NAME.test(name)) throw new Error(`bad file name ${name}`);
  docker(['run', '--rm', '-i', '--network', 'none', '-v', `${dir}:/d`, '--entrypoint', 'sh', img(), '-c',
    `set -e; cat > "/d/.${name}.tmp"; chown ${C.uid}:${C.gid} "/d/.${name}.tmp"; chmod 770 "/d/.${name}.tmp"; mv -f "/d/.${name}.tmp" "/d/${name}"`],
    { input: content });
}
function hostSh(mounts, script, { allowFail = false, timeout } = {}) {
  const args = ['run', '--rm', '--network', 'none'];
  for (const m of mounts) args.push('-v', m);
  args.push('--entrypoint', 'sh', img(), '-c', script);
  return docker(args, { allowFail, timeout });
}

function audit(action, details = {}) {
  fs.mkdirSync(STATE, { recursive: true });
  fs.appendFileSync(AUDIT, JSON.stringify({ ts: new Date().toISOString(), action, ...details }) + '\n');
}

function withLock(fn) {
  fs.mkdirSync(STATE, { recursive: true });
  try {
    const st = fs.statSync(LOCK);
    if (Date.now() - st.mtimeMs > 25 * 60 * 1000) fs.rmSync(LOCK, { force: true });
  } catch { /* no lock */ }
  let fd;
  try { fd = fs.openSync(LOCK, 'wx'); } catch {
    const held = fs.readFileSync(LOCK, 'utf8').trim();
    throw new Refusal(`BUSY — another change is in progress (${held}). Wait for it to finish, then check status. Do not retry in a loop.`);
  }
  fs.writeSync(fd, `${process.argv.slice(2).join(' ')} @ ${new Date().toISOString()}`);
  fs.closeSync(fd);
  const release = () => fs.rmSync(LOCK, { force: true });
  return Promise.resolve().then(fn).finally(release);
}

// ── args ──────────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const pos = []; const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split(/=(.*)/s);
      if (v !== undefined) flags[k] = v;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--') && ['by', 'reason', 'warn', 'after', 'name', 'lines', 'mod-map'].includes(k)) flags[k] = argv[++i];
      else flags[k] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}

// ── container ─────────────────────────────────────────────────────────────────
function state() {
  const r = docker(['inspect', '-f', '{{.State.Status}}|{{.State.Running}}|{{.State.StartedAt}}|{{.State.Restarting}}|{{.RestartCount}}|{{.HostConfig.Memory}}', C.container], { allowFail: true });
  if (r.code !== 0) throw new Refusal(`container ${C.container} not found`, 5);
  const [status, running, startedAt, restarting, restartCount, memLimit] = r.stdout.trim().split('|');
  return { status, running: running === 'true', startedAt, restarting: restarting === 'true', restartCount: Number(restartCount) || 0, memLimit: Number(memLimit) || 0 };
}
// The game process dying makes the image exit and Docker restart it (restart policy),
// so a crash shows up as a new StartedAt + a higher RestartCount, and start-server.sh
// logs "Killed  wine64 ArkAscendedServer.exe" when the kernel OOM-kills it at the cap.
// None of that says "advertising for join", so a crash loop looks like a slow boot
// unless it is checked for explicitly (2026-12-02: 12 OOM kills read as "still booting").
const KILL_RE = /^.*\b(Killed|Segmentation fault|Aborted)\b.*ArkAscendedServer\.exe.*$/gm;
function crashesSince(sinceIso) {
  const r = docker(['logs', '--since', sinceIso, C.container], { allowFail: true });
  return ((r.stdout + r.stderr).match(KILL_RE) || []).map((l) => l.replace(/\s+/g, ' ').slice(0, 120));
}
const gib = (b) => `${(b / 1024 ** 3).toFixed(0)} GiB`;
function crashReport(kills, restarts, memLimit) {
  const oom = kills.some((l) => /Killed/.test(l));
  return `FAILED — CRASH LOOP: the game process died ${Math.max(kills.length, restarts)} time(s) and Docker keeps restarting it`
    + (oom && memLimit ? ` (killed = out of memory at the ${gib(memLimit)} cap)` : '') + '.\n'
    + 'It will NOT come up on its own. Do not restart it again.\n'
    + 'REPORT TO CHANNEL NOW: the server is not coming back, what changed last (`config history 3`), and that Patrick needs to look'
    + (oom ? ' (likely a memory cap or a mod that needs more RAM).' : '.')
    + '\nOffer to undo the last change (`config revert <id>`) if it was a mod or setting change.';
}
// Block until READY, a crash loop, or the time limit. Returns 'ready' | 'crash' | 'stopped' | 'sleep' | 'timeout'.
async function waitForReady(limitSec, sinceIso = new Date().toISOString()) {
  const t0 = Date.now();
  const first = state();
  let peak = 0;
  while (Date.now() - t0 < limitSec * 1000) {
    const st = state();
    const restarts = st.restartCount - first.restartCount;
    const kills = crashesSince(sinceIso);
    if (restarts >= 2 || kills.length >= 2) { out(crashReport(kills, restarts, st.memLimit)); process.exitCode = 6; return 'crash'; }
    if (!st.running && !st.restarting) { out(`FAILED — container is ${st.status}, not starting.\nREPORT TO CHANNEL NOW: the server is down and did not start; Patrick needs to look.`); process.exitCode = 6; return 'stopped'; }
    if (st.running) {
      const logs = docker(['logs', '--since', st.startedAt, C.container], { allowFail: true });
      const all = logs.stdout + logs.stderr;
      if (/advertising for join/.test(all)) {
        out(`READY after ${Math.round((Date.now() - t0) / 1000)}s — advertising for join.${kills.length ? ` (it crashed once on the way: ${kills[0]})` : ''}`);
        out('REPORT TO CHANNEL NOW: "server is back up", plus anything you promised (e.g. `mods verify` result, a wipe you said you would run).');
        return 'ready';
      }
      if (/sleep mode/i.test(all)) { out('FAILED — the image put itself into sleep mode. Last lines:'); out(redact(all.split('\n').slice(-15).join('\n'))); out('REPORT TO CHANNEL NOW: the server did not come up.'); process.exitCode = 6; return 'sleep'; }
      const m = /([\d.]+)GiB/.exec(docker(['stats', '--no-stream', '--format', '{{.MemUsage}}', C.container], { allowFail: true }).stdout);
      if (m) peak = Math.max(peak, Number(m[1]));
    }
    await sleep(10000);
  }
  out(`NOT READY after ${limitSec}s and no crash seen (peak memory ${peak ? `${peak.toFixed(1)} GiB` : '?'}${first.memLimit ? ` of ${gib(first.memLimit)}` : ''}).`);
  out('REPORT TO CHANNEL NOW: still booting after ~' + Math.round(limitSec / 60) + ' min. A first download of a big mod can take that long; more than ~20 min total is not normal — say so and ask Patrick. Check again with `status`; do not restart.');
  return 'timeout';
}
function containerEnv() {
  const r = docker(['inspect', '-f', '{{json .Config.Env}}', C.container]);
  const env = {};
  for (const kv of JSON.parse(r.stdout)) { const i = kv.indexOf('='); env[kv.slice(0, i)] = kv.slice(i + 1); }
  return env;
}

// ── RCON (Source protocol) ────────────────────────────────────────────────────
function rcon(command, timeoutMs = 10000) {
  const pwd = containerEnv().SRV_ADMIN_PWD;
  if (!pwd) return Promise.reject(new Error('no admin password in container env'));
  return new Promise((resolve, reject) => {
    const sock = net.connect(C.rconPort, C.rconHost);
    let buf = Buffer.alloc(0); let authed = false; let done = false;
    const finish = (err, val) => { if (done) return; done = true; clearTimeout(t); sock.destroy(); err ? reject(err) : resolve(val); };
    const t = setTimeout(() => finish(new Error('RCON timeout (server still starting, or not listening)')), timeoutMs);
    const send = (id, type, body) => {
      const b = Buffer.from(body, 'utf8'); const p = Buffer.alloc(14 + b.length);
      p.writeInt32LE(10 + b.length, 0); p.writeInt32LE(id, 4); p.writeInt32LE(type, 8); b.copy(p, 12);
      sock.write(p);
    };
    sock.on('connect', () => send(1, 3, pwd));
    sock.on('error', (e) => finish(e));
    sock.on('close', () => finish(new Error('RCON connection closed')));
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4) {
        const size = buf.readInt32LE(0);
        if (buf.length < 4 + size) break;
        const id = buf.readInt32LE(4); const type = buf.readInt32LE(8);
        const body = buf.subarray(12, 4 + size - 2).toString('utf8');
        buf = buf.subarray(4 + size);
        if (!authed) {
          if (type !== 2) continue;
          if (id === -1) return finish(new Error('RCON auth failed'));
          authed = true; send(2, 2, command); continue;
        }
        if (id === 2) return finish(null, body.trim());
      }
    });
  });
}
async function players() {
  try {
    const raw = await rcon('ListPlayers');
    const rows = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^\d+\.\s/.test(l))
      .map((l) => { const m = /^\d+\.\s*(.*?)(?:,\s*([0-9a-f]{20,}))?\s*$/i.exec(l); return { name: m[1].trim(), id: m[2] || '' }; });
    return { ok: true, count: rows.length, names: rows.map((r) => r.name), rows };
  } catch (e) { return { ok: false, error: e.message, count: null, names: [] }; }
}

// ── memory cap (docker update, bounded) ───────────────────────────────────────
function readJson(p, dflt) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return dflt; } }
function writeJson(p, v) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(`${p}.tmp`, JSON.stringify(v, null, 2)); fs.renameSync(`${p}.tmp`, p); }
function setMemory(g, { by = 'unknown', reason = '' } = {}) {
  const n = Number(g);
  if (!Number.isInteger(n) || n < C.memMinGiB || n > C.memMaxGiB) throw new Refusal(`memory must be a whole number of GiB from ${C.memMinGiB} to ${C.memMaxGiB}. Above ${C.memMaxGiB} is Patrick's decision (the host runs other things) — report it.`, 2);
  const before = state().memLimit;
  // MemorySwap is unlimited (-1) on this container, so --memory alone is accepted live.
  docker(['update', '--memory', `${n}g`, C.container]);
  writeJson(LIMITS, { memoryGiB: n, by, reason, at: new Date().toISOString() });
  audit('limits memory', { by, reason, from: before ? before / 1024 ** 3 : null, to: n });
  return { from: before, to: n * 1024 ** 3 };
}
// Re-apply the agent's choice when the container does not carry it (after a compose recreate).
function ensureMemory() {
  const want = readJson(LIMITS, {}).memoryGiB;
  if (!want) return;
  const st = state();
  if (st.memLimit !== want * 1024 ** 3) {
    docker(['update', '--memory', `${want}g`, C.container], { allowFail: true });
    out(`memory cap re-applied: ${gib(st.memLimit)} → ${want} GiB (set earlier with limits memory)`);
  }
}
async function cmdLimits(pos, flags) {
  const sub = pos[0] || 'show';
  if (sub === 'show') {
    const st = state(); const l = readJson(LIMITS, null);
    out(`memory cap now: ${st.memLimit ? gib(st.memLimit) : 'unlimited'} (allowed ${C.memMinGiB}–${C.memMaxGiB} GiB; compose baseline 24 GiB)`);
    if (l) out(`chosen by ${l.by} at ${l.at}: ${l.memoryGiB} GiB — ${l.reason}`);
    if (st.running) out(`usage: ${docker(['stats', '--no-stream', '--format', '{{.MemUsage}}', C.container], { allowFail: true }).stdout.trim()}`);
    return;
  }
  if (sub === 'memory') {
    const r = setMemory(pos[1], { by: flags.by || 'unknown', reason: flags.reason || 'limits memory' });
    out(`memory cap: ${r.from ? gib(r.from) : '?'} → ${gib(r.to)}. Live now (no restart needed) and re-applied on every start.`);
    return;
  }
  throw new Refusal('usage: limits [show] | limits memory <GiB> --by … --reason …', 2);
}

// ── restart guard + stop/start ────────────────────────────────────────────────
function recentRestarts() {
  try { return JSON.parse(fs.readFileSync(RESTARTS, 'utf8')).filter((t) => Date.now() - t < C.restartWindowMin * 60000); }
  catch { return []; }
}
// No --force: an agent that has decided to retry would pass it. Patrick clears the
// window by deleting state/restarts.json in the workspace on Tower.
function guardRestart() {
  const r = recentRestarts();
  if (r.length >= C.restartMaxInWindow) {
    throw new Refusal(`REFUSED — ${r.length} restarts in the last ${C.restartWindowMin} min. A repeated restart is never a retry. Check \`asa status\` and \`asa logs 200 error\`, tell the channel what you see, and leave the server alone until the window passes.`);
  }
}
function noteRestart() {
  const r = recentRestarts(); r.push(Date.now());
  fs.mkdirSync(STATE, { recursive: true }); fs.writeFileSync(RESTARTS, JSON.stringify(r));
}

async function stopServer({ warn = 30, reason = 'maintenance' } = {}) {
  const st = state();
  if (!st.running) { out(`server already stopped (${st.status})`); return false; }
  const p = await players();
  if (p.ok) out(`players online: ${p.count}${p.count ? ` (${p.names.join(', ')})` : ''}`);
  else out(`players online: unknown (${p.error})`);
  const w = Math.max(0, Math.min(Number(warn) || 0, 300));
  if (p.count && w > 0) {
    await rcon(`Broadcast Server restarting in ${w} seconds: ${reason}`).catch(() => {});
    out(`broadcast warning, waiting ${w}s…`);
    await sleep(w * 1000);
  }
  const saved = await rcon('SaveWorld', 60000).then(() => true).catch((e) => { out(`SaveWorld via RCON failed (${e.message}) — relying on the shutdown save`); return false; });
  if (saved) { out('world saved (SaveWorld)'); await sleep(3000); }
  out(`stopping ${C.container} (up to 180s for the shutdown save)…`);
  docker(['stop', '-t', '180', C.container]);
  return true;
}
// Starts the server and, unless --no-wait, waits for it here. Waiting inside the command
// is deliberate: OpenClaw backgrounds an exec that runs long and wakes the conversation
// when it EXITS, so the follow-up report no longer depends on the model remembering to
// start a separate `wait-ready` (2026-12-02: it said "restarting now" and never did).
async function startServer(flags = {}) {
  const since = new Date().toISOString();
  ensureMemory();
  docker(['start', C.container]);
  noteRestart();
  const st = state();
  out(`started ${C.container}: ${st.status} at ${st.startedAt}`);
  if (flags['no-wait']) {
    out('Boot takes several minutes. NEXT: `asa wait-ready 900`, then report that it is back. Never end this turn silently.');
    return;
  }
  out('Waiting for it to come up (up to 15 min). If exec says "still running", tell the channel "restarting now, back in ~5–10 min"');
  out('and end your turn: this command finishing wakes you, and then you report the result. Do not poll it or run wait-ready as well.');
  const result = await waitForReady(900, since);
  const us = updateStatus();
  if (us.result && us.result !== 'skipped') out(`game update on this start: ${us.result} (build ${us.build || '?'})${us.result === 'failed' ? ' — SteamCMD could not install the new build even after resetting its manifest; the old build is running. Report it with \`update check\`.' : ''}`);
  return result;
}

// ── INI model ─────────────────────────────────────────────────────────────────
const FILE_ALIASES = {
  game: 'Game.ini', 'game.ini': 'Game.ini',
  gus: 'GameUserSettings.ini', gameusersettings: 'GameUserSettings.ini', 'gameusersettings.ini': 'GameUserSettings.ini',
};
const SECTION_ALIASES = {
  serversettings: 'ServerSettings',
  sessionsettings: 'SessionSettings',
  messageoftheday: 'MessageOfTheDay', motd: 'MessageOfTheDay',
  gamesession: '/Script/Engine.GameSession', 'engine.gamesession': '/Script/Engine.GameSession',
  gamemode: '/Script/ShooterGame.ShooterGameMode', shootergamemode: '/Script/ShooterGame.ShooterGameMode',
  'shootergame.shootergamemode': '/Script/ShooterGame.ShooterGameMode', '/script/shootergame.shootergamemode': '/Script/ShooterGame.ShooterGameMode',
  '/script/engine.gamesession': '/Script/Engine.GameSession',
};
const PROTECTED = [
  [/password/i, 'passwords come from the Tower .env on the launch line — owner only'],
  [/^rcon/i, 'RCON settings would cut the agent off from the server'],
  [/^(port|queryport|multihome)$/i, 'ports are fixed by the router forwards and compose'],
  [/^activemods$/i, 'mods are managed with `asa mods …`, not the ini'],
  [/^activemapmod$/i, 'the map is managed with `asa map …`, which sets ActiveMapMod for mod maps itself'],
  [/^sessionname$/i, 'the server name is set on the launch line (compose) — owner only'],
  [/^(bUseBattlEye|NoBattlEye|ServerPVE)$/i, null], // allowed, listed so nobody "fixes" it later
];
function resolveFile(f) {
  const v = FILE_ALIASES[String(f || '').toLowerCase()];
  if (!v) throw new Refusal(`unknown file '${f}' — use Game.ini or GameUserSettings.ini (aliases: game, gus)`, 2);
  return v;
}
function resolveSection(s) {
  if (!s) throw new Refusal('missing section — e.g. ServerSettings, GameMode (=/Script/ShooterGame.ShooterGameMode), GameSession, MessageOfTheDay', 2);
  const clean = String(s).replace(/^\[|\]$/g, '');
  return SECTION_ALIASES[clean.toLowerCase()] || clean;
}
function checkKey(key) {
  if (!/^[A-Za-z0-9_.]+(\[\d+\])?$/.test(key)) throw new Refusal(`invalid key '${key}'`, 2);
  for (const [re, why] of PROTECTED) if (why && re.test(key)) throw new Refusal(`'${key}' is protected: ${why}`);
}
function checkValue(v) {
  if (/[\r\n]/.test(v)) throw new Refusal('values cannot contain line breaks', 2);
  if (v.length > 4000) throw new Refusal('value too long', 2);
}
function parseIni(text) {
  let bom = false;
  if (text.charCodeAt(0) === 0xfeff) { bom = true; text = text.slice(1); }
  return { bom, eol: text.includes('\r\n') ? '\r\n' : '\n', lines: text.split(/\r?\n/) };
}
const serializeIni = (m) => (m.bom ? '﻿' : '') + m.lines.join(m.eol);
const headerOf = (l) => { const x = /^\s*\[(.+)\]\s*$/.exec(l); return x ? x[1] : null; };
const keyOf = (l) => { const x = /^\s*([^=;#\s][^=]*?)\s*=/.exec(l); return x ? x[1] : null; };
function sectionRange(m, sec) {
  const s = m.lines.findIndex((l) => (headerOf(l) || '').toLowerCase() === sec.toLowerCase());
  if (s < 0) return null;
  let e = s + 1;
  while (e < m.lines.length && headerOf(m.lines[e]) === null) e++;
  return [s, e];
}
function ensureSection(m, sec) {
  let r = sectionRange(m, sec);
  if (r) return r;
  let at = m.lines.length;
  while (at > 0 && m.lines[at - 1] === '') at--;
  m.lines.splice(at, 0, '', `[${sec}]`);
  return sectionRange(m, sec);
}
function keyLines(m, r, key) {
  const idx = [];
  for (let i = r[0] + 1; i < r[1]; i++) if ((keyOf(m.lines[i]) || '').toLowerCase() === key.toLowerCase()) idx.push(i);
  return idx;
}
function insertPoint(m, r) { let at = r[1]; while (at > r[0] + 1 && m.lines[at - 1].trim() === '') at--; return at; }
const valueOf = (line) => line.slice(line.indexOf('=') + 1);

// Apply one edit; return a change record or null when nothing changed.
function applyEdit(m, e) {
  if (e.op === 'set') {
    const r = ensureSection(m, e.section);
    const idx = keyLines(m, r, e.key);
    if (idx.length === 1 && valueOf(m.lines[idx[0]]) === e.value) return null;
    const from = idx.length ? idx.map((i) => valueOf(m.lines[i])).join(' | ') : '(unset)';
    if (idx.length) {
      const existingKey = keyOf(m.lines[idx[0]]);
      m.lines[idx[0]] = `${existingKey}=${e.value}`;
      for (const i of idx.slice(1).reverse()) m.lines.splice(i, 1);
    } else m.lines.splice(insertPoint(m, r), 0, `${e.key}=${e.value}`);
    return { ...e, from, to: e.value };
  }
  if (e.op === 'add') {
    const r = ensureSection(m, e.section);
    if (keyLines(m, r, e.key).some((i) => valueOf(m.lines[i]) === e.value)) return null;
    m.lines.splice(insertPoint(m, r), 0, `${e.key}=${e.value}`);
    return { ...e, from: '(added line)', to: e.value };
  }
  if (e.op === 'unset') {
    const r = sectionRange(m, e.section);
    if (!r) return null;
    const idx = keyLines(m, r, e.key);
    if (!idx.length) return null;
    const from = idx.map((i) => valueOf(m.lines[i])).join(' | ');
    for (const i of idx.reverse()) m.lines.splice(i, 1);
    return { ...e, from, to: '(removed — game default)' };
  }
  throw new Error(`bad op ${e.op}`);
}

// ── settings catalog (validation) ─────────────────────────────────────────────
// asa-ini-catalog.json (beside this file) is generated from ark.wiki.gg "Server configuration"
// (`asa catalog build`), committed in git, and deployed beside this file. Each
// entry: file, section, key, type, default, inASA (Yes/No/Unknown), info.
const CORE_SECTIONS = {
  'GameUserSettings.ini': ['ServerSettings', 'SessionSettings', 'MultiHome', '/Script/Engine.GameSession', 'Ragnarok', 'MessageOfTheDay'],
  'Game.ini': ['/Script/ShooterGame.ShooterGameMode', 'ModInstaller'],
};
// Sections the server writes for its own client-side settings; not gameplay, never validated.
const CLIENT_SECTIONS = /^(ScalabilityGroups|\/Script\/ShooterGame\.ShooterGameUserSettings|\/Script\/Engine\.GameUserSettings|Rendering|.*Audio.*|\/Script\/ShooterGame\.ShooterGameUserSettings.*)$/i;
const isCore = (file, sec) => (CORE_SECTIONS[file] || []).some((s) => s.toLowerCase() === sec.toLowerCase());
const baseKey = (k) => k.replace(/\[.*\]$/, '');
let _catalog;
function catalog() {
  if (_catalog !== undefined) return _catalog;
  try { _catalog = JSON.parse(fs.readFileSync(new URL('./asa-ini-catalog.json', import.meta.url), 'utf8')); }
  catch { _catalog = null; }
  return _catalog;
}
function catalogFind(key) {
  const cat = catalog(); if (!cat) return [];
  const k = baseKey(key).toLowerCase();
  return cat.entries.filter((e) => e.key.toLowerCase() === k);
}
const NUM = /^-?(\d+\.?\d*|\.\d+)$/;
// Returns { errors, confirm, warnings, value } for one set/add edit.
function validateEdit(e, flags) {
  const errors = []; const confirm = []; const warnings = [];
  let value = e.value;
  const where = `${e.file} [${e.section}]`;
  if (!catalog()) { warnings.push('settings catalog missing — values NOT validated'); return { errors, confirm, warnings, value }; }
  if (!isCore(e.file, e.section)) {
    if (CLIENT_SECTIONS.test(e.section)) errors.push(`[${e.section}] holds client/graphics settings the server ignores`);
    else if (!flags['mod-setting']) errors.push(`[${e.section}] is not a vanilla ARK section. If it is a mod's own settings section, check the exact section and key on the mod's page (\`mods info <id>\`), then re-run with --mod-setting`);
    else warnings.push(`${e.key}: mod setting in [${e.section}] — cannot be checked against the wiki; spelling must match the mod's docs exactly`);
    return { errors, confirm, warnings, value };
  }
  const all = catalogFind(e.key);
  const here = all.filter((c) => c.file === e.file && c.section.toLowerCase() === e.section.toLowerCase());
  if (!here.length) {
    if (all.length) errors.push(`${e.key} does not belong in ${where} — the wiki lists it under ${[...new Set(all.map((c) => `${c.file} [${c.section}]`))].join(' or ')}`);
    else if (flags.liveKeys?.has(`${e.section}|${baseKey(e.key)}`.toLowerCase())) warnings.push(`${e.key}: not on the wiki list, but this server build already writes it in ${where} — accepted`);
    else if (!flags.unverified) errors.push(`${e.key} is not a known ARK setting (not on ark.wiki.gg's list). Check spelling with \`config describe <word>\` or the wiki. If vanilla ASA has no setting for this, say so and look for a mod on CurseForge instead`);
    else if (!flags.yes) confirm.push(`${e.key} is not a known ARK setting — the game will most likely ignore it. Tell the requester exactly that (and look for a mod that does it). Only if they still want it written, re-run with --unverified --yes`);
    else warnings.push(`${e.key}: not on the wiki list — written unverified; the game silently ignores unknown keys. Say so in the channel; do not report it as working`);
    return { errors, confirm, warnings, value };
  }
  const c = here[0];
  if (/\[/.test(e.key) !== !!c.indexed) warnings.push(`${e.key}: the wiki writes this key ${c.indexed ? 'with an [index]' : 'without an index'}`);
  if (c.inASA === 'No') (flags.unverified ? warnings : errors).push(`${c.key} is not used by ARK: Survival Ascended (ASE-only or replaced): ${c.info.slice(0, 220)}`);
  else if (c.inASA !== 'Yes') warnings.push(`${c.key}: the wiki does not confirm ASA support — it may do nothing`);
  const t = (c.type || '').toLowerCase();
  if (/^bool/.test(t)) {
    if (/^(true|false)$/i.test(value)) value = /^t/i.test(value) ? 'True' : 'False';
    else errors.push(`${c.key} is boolean — use True or False, not '${value}'`);
  } else if (/^int/.test(t)) {
    if (!/^-?\d+$/.test(value)) errors.push(`${c.key} is an integer — '${value}' is not`);
  } else if (/^float/.test(t)) {
    if (!NUM.test(value)) errors.push(`${c.key} is a number — '${value}' is not`);
  } else if (value.includes('(')) {
    let depth = 0; for (const ch of value) { if (ch === '(') depth++; if (ch === ')') depth--; if (depth < 0) break; }
    if (depth !== 0) errors.push(`${c.key}: unbalanced parentheses in the value`);
    if ((value.match(/"/g) || []).length % 2) errors.push(`${c.key}: unbalanced quotes in the value`);
  }
  if (NUM.test(value) && NUM.test(String(c.default || '')) && Number(c.default) > 0 && /multiplier|scale|period/i.test(c.key)) {
    const ratio = Number(value) / Number(c.default);
    if (Number(value) < 0) errors.push(`${c.key} cannot be negative`);
    else if ((ratio >= 50 || (ratio > 0 && ratio <= 0.02)) && !flags.yes) confirm.push(`${c.key}=${value} is ${ratio >= 1 ? `${Math.round(ratio)}x` : `1/${Math.round(1 / ratio)} of`} the default (${c.default}). Tell the requester what that does and get a yes, then re-run with --yes`);
  }
  return { errors, confirm, warnings, value };
}
function describeKey(key) {
  const all = catalogFind(key);
  if (!all.length) {
    const cat = catalog(); const k = baseKey(key).toLowerCase();
    const near = cat ? cat.entries.filter((e) => e.key.toLowerCase().includes(k) || k.includes(e.key.toLowerCase())).slice(0, 12) : [];
    const seen = new Set(near.map((e) => e.key));
    const words = k.split(/[^a-z0-9]+/).filter((w) => w.length >= 4);
    const inInfo = cat && words.length ? cat.entries.filter((e) => !seen.has(e.key) && e.inASA !== 'No' && words.every((w) => `${e.key} ${e.info}`.toLowerCase().includes(w))).slice(0, 8) : [];
    out(`${key}: no setting with that name on the wiki list.`);
    if (near.length) out(`  similar names: ${near.map((e) => e.key).join(', ')}`);
    if (inInfo.length) for (const e of inInfo) out(`  mentioned by ${e.key} (${e.file} [${e.section}]): ${e.info.slice(0, 140)}`);
    if (!near.length && !inInfo.length) out('  Vanilla ASA probably has no server setting for this. Search the web (wiki + CurseForge mods, see AGENTS.md "Research") before answering; a mod may do it.');
    return;
  }
  for (const c of all) {
    out(`${c.key}${c.indexed ? '[i]' : ''} — ${c.file} [${c.section}]`);
    out(`  type: ${c.type || '?'} · default: ${c.default === '' ? '(none)' : c.default} · ASA: ${c.inASA} · command line: ${c.cli || '?'}`);
    out(`  ${c.info}`);
  }
}
async function configCheck() {
  let problems = 0; const other = new Set(); const unlisted = [];
  for (const f of INI_FILES) {
    const text = hostRead(C.hostConfig, f); if (text === null) continue;
    const m = parseIni(text); let sec = null;
    for (const l of m.lines) {
      const h = headerOf(l); if (h !== null) { sec = h; continue; }
      const k = keyOf(l); if (!k || !sec) continue;
      if (!isCore(f, sec)) { if (!CLIENT_SECTIONS.test(sec)) other.add(`${f} [${sec}]`); continue; }
      if (/password/i.test(k)) continue;
      const r = validateEdit({ file: f, section: resolveSection(sec), key: k, value: valueOf(l) }, { yes: true });
      for (const msg of [...r.errors, ...r.warnings.filter((w) => !/does not confirm/.test(w))]) {
        if (/is not a known ARK setting/.test(msg)) { unlisted.push(k); continue; }
        out(`  ${f} [${sec}] ${msg}`); problems++;
      }
    }
  }
  if (unlisted.length) out(`not on the wiki list (newer than the wiki, written by the game, or a typo — check before trusting): ${unlisted.join(', ')}`);
  if (other.size) out(`non-vanilla sections (mod settings, not checked): ${[...other].join(', ')}`);
  out(problems ? `${problems} finding(s). These are already live — report them; fix only when someone asks.` : 'no problems found against the wiki list.');
}

// Build the catalog from ark.wiki.gg (maintainers: `node asa.mjs catalog build > asa-ini-catalog.json`).
async function catalogBuild() {
  const url = 'https://ark.wiki.gg/api.php?action=parse&page=Server_configuration&prop=wikitext&format=json';
  const j = await (await fetch(url, { signal: AbortSignal.timeout(30000) })).json();
  const text = j.parse.wikitext['*'];
  const start = text.indexOf('==Configuration Files=='); const end = text.indexOf('==Ark IDs==');
  const lines = text.slice(start, end).split('\n');
  const clean = (s) => s
    .replace(/\{\{=\}\}/g, '=').replace(/\{\{ItemLink\|[^|}]*\|([^}]*)\}\}/g, '$1').replace(/\{\{ItemLink\|([^}]*)\}\}/g, '$1')
    .replace(/\[\[[^\]|]*\|([^\]]*)\]\]/g, '$1').replace(/\[\[([^\]]*)\]\]/g, '$1').replace(/\{\{[^}]*\}\}/g, '')
    .replace(/<\/?code>/g, '`').replace(/<br\s*\/?>/g, ' ').replace(/<[^>]+>/g, '').replace(/'''?/g, '').replace(/\s+/g, ' ').trim();
  const yesNo = (v) => (/^s*[yt]/i.test(v || '') ? 'Yes' : /^s*n/i.test(v || '') ? 'No' : 'Unknown'); // wiki has a 'Tes' typo
  const entries = []; let file = null; let section = null; let cur = null; let lastField = null;
  const flush = () => {
    if (cur && cur.name) {
      const raw = clean(cur.name).replace(/=.*$/, '').trim();
      const indexed = /\[/.test(raw);
      const key = raw.replace(/\[.*$/, '').replace(/[<>]/g, '').trim();
      if (/^[A-Za-z0-9_.]+$/.test(key) && file && section) {
        entries.push({ file, section, key, indexed, type: clean(cur.type || ''), default: clean(cur.default || ''), cli: clean(cur.cli || ''),
          inASA: yesNo(cur.inASA), inASE: yesNo(cur.inASE), info: clean(cur.info || '').slice(0, 400) });
      }
    }
    cur = null; lastField = null;
  };
  for (const l of lines) {
    const h = /^(=+)\s*(.*?)\s*\1\s*$/.exec(l);
    if (h) {
      flush();
      const title = h[2];
      if (/GameUserSettings\.ini/i.test(title)) { file = 'GameUserSettings.ini'; section = null; }
      else if (/^Game\.ini$/i.test(title)) { file = 'Game.ini'; section = '/Script/ShooterGame.ShooterGameMode'; }
      else { const b = /^\[(.+)\]$/.exec(title); if (b) section = resolveSection(b[1]); else if (file === 'Game.ini') section = '/Script/ShooterGame.ShooterGameMode'; }
      // Game.ini struct options are documented under their own headings rather than templates.
      if (file === 'Game.ini' && h[1].length >= 5 && /^[A-Za-z][A-Za-z0-9_]+$/.test(title) && !entries.some((e) => e.key === title)) {
        entries.push({ file, section: '/Script/ShooterGame.ShooterGameMode', key: title, indexed: false, type: 'struct', default: '', cli: 'skip', inASA: 'Unknown', inASE: 'Unknown', info: 'Struct option documented in its own wiki section; see ark.wiki.gg Server configuration.' });
      }
      continue;
    }
    if (/^\{\{Server config variable/.test(l)) { flush(); cur = {}; continue; }
    if (!cur) continue;
    if (/^\}\}/.test(l)) { flush(); continue; }
    const f = /^\|\s*(name|type|default|cli|inASA|inASE|info|version)\s*=\s*(.*)$/.exec(l);
    if (f) { if (f[1] === 'version') { lastField = null; continue; } cur[f[1]] = f[2]; lastField = f[1]; continue; }
    if (/^\|/.test(l)) { cur.info = (cur.info ? cur.info + ' ' : '') + l.slice(1); lastField = 'info'; continue; }
    if (lastField) cur[lastField] += ' ' + l;
  }
  flush();
  // dedupe (same file/section/key) keeping the first
  const seen = new Set(); const uniq = entries.filter((e) => { const k = `${e.file}|${e.section}|${e.key}`.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
  process.stdout.write(JSON.stringify({ source: 'https://ark.wiki.gg/wiki/Server_configuration', revisionFetched: new Date().toISOString().slice(0, 10), entries: uniq }, null, 1) + '\n');
}

// ── config snapshots (state/config-history/<stamp>/) ─────────────────────────
function snapshot(files, meta) {
  const dir = path.join(HISTORY, stamp());
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) if (text !== null && text !== undefined) fs.writeFileSync(path.join(dir, name), text);
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
  const all = fs.readdirSync(HISTORY).sort();
  for (const old of all.slice(0, Math.max(0, all.length - C.keepHistory))) fs.rmSync(path.join(HISTORY, old), { recursive: true, force: true });
  return path.basename(dir);
}
function readAllConfig() {
  const o = {};
  for (const f of MANAGED) o[f] = hostRead(C.hostConfig, f);
  return o;
}

// Plan edits against current files, then (unless dry-run) stop → re-read → snapshot → write → start.
async function changeConfig(edits, flags, label) {
  const preview = {};
  const changes = [];
  // Validate every set/add against the wiki catalog before anything is read or stopped.
  const errors = []; const confirm = [];
  const liveKeys = new Set();
  for (const f of new Set(edits.map((e) => e.file))) {
    const m = parseIni(hostRead(C.hostConfig, f) || ''); let sec = null;
    for (const l of m.lines) { const h = headerOf(l); if (h !== null) { sec = resolveSection(h); continue; } const k = keyOf(l); if (k && sec) liveKeys.add(`${sec}|${baseKey(k)}`.toLowerCase()); }
  }
  for (const e of edits) {
    if (e.op === 'unset') continue;
    const r = validateEdit(e, { ...flags, liveKeys });
    e.value = r.value;
    errors.push(...r.errors); confirm.push(...r.confirm);
    for (const w of r.warnings) out(`warning: ${w}`);
  }
  if (errors.length) throw new Refusal(`INVALID — nothing changed:\n  ${errors.join('\n  ')}`, 2);
  if (confirm.length) throw new Refusal(`CONFIRM FIRST — nothing changed:\n  ${confirm.join('\n  ')}`, 3);
  for (const f of new Set(edits.map((e) => e.file))) {
    const text = hostRead(C.hostConfig, f);
    if (text === null) throw new Refusal(`${f} does not exist yet — the server writes it on first start`, 5);
    preview[f] = parseIni(text);
  }
  for (const e of edits) { const c = applyEdit(preview[e.file], e); if (c) changes.push(c); }
  if (!changes.length) { out('NO CHANGE — every value is already what was asked. Nothing restarted.'); return; }
  out('planned changes:');
  for (const c of changes) out(`  ${c.file} [${c.section}] ${c.key}: ${redact(c.from)} -> ${redact(c.to)}`);
  if (flags['dry-run']) { out('(dry run — nothing written)'); return; }

  await withLock(async () => {
    const st = state();
    if (st.running) { guardRestart(flags); await stopServer({ warn: flags.warn ?? 30, reason: flags.reason || label }); }
    // Re-read after the stop: the game rewrites GameUserSettings.ini on shutdown,
    // so edits computed against the running copy could be stale.
    const before = readAllConfig();
    const id = snapshot(before, { by: flags.by || 'unknown', reason: flags.reason || label, action: label, changes });
    const fresh = {};
    for (const f of Object.keys(preview)) fresh[f] = parseIni(before[f]);
    const applied = [];
    for (const e of edits) { const c = applyEdit(fresh[e.file], e); if (c) applied.push(c); }
    for (const f of Object.keys(fresh)) hostWrite(C.hostConfig, f, serializeIni(fresh[f]));
    audit(label, { by: flags.by, reason: flags.reason, snapshot: id, changes: applied.map((c) => ({ ...c, from: redact(c.from), to: redact(c.to) })) });
    out(`written (${applied.length} change${applied.length === 1 ? '' : 's'}). Undo with: asa config revert ${id}`);
    if (st.running || flags.start) await startServer(flags);
    else out('server was stopped — left stopped. Start it with: asa start');
  });
}

function parseAssignments(list) {
  if (!list.length) throw new Refusal('nothing to set — give KEY=VALUE pairs', 2);
  return list.map((kv) => {
    const i = kv.indexOf('=');
    if (i < 1) throw new Refusal(`expected KEY=VALUE, got '${kv}'`, 2);
    const key = kv.slice(0, i).trim(); const value = kv.slice(i + 1);
    checkKey(key); checkValue(value);
    return { key, value };
  });
}

async function cmdConfig(pos, flags) {
  const sub = pos.shift() || 'show';
  if (sub === 'show') {
    const files = pos[0] ? [resolveFile(pos[0])] : INI_FILES;
    const sec = pos[1] ? resolveSection(pos[1]) : null;
    for (const f of files) {
      const text = hostRead(C.hostConfig, f);
      out(`===== ${f} =====`);
      if (text === null) { out('(missing)'); continue; }
      const m = parseIni(text);
      // Client-only sections the server writes into GameUserSettings.ini; never useful in chat.
      const skip = /^(ScalabilityGroups|\/Script\/ShooterGame\.ShooterGameUserSettings|\/Script\/Engine\.GameUserSettings|Rendering|.*Audio.*)$/i;
      let cur = null; const lines = [];
      for (const l of m.lines) {
        const h = headerOf(l); if (h !== null) cur = h;
        if (sec ? (cur || '').toLowerCase() !== sec.toLowerCase() : (cur && skip.test(cur))) continue;
        lines.push(l);
      }
      out(redact(lines.join('\n')).trim() || '(section not present — game defaults apply)');
    }
    return;
  }
  if (sub === 'get' && pos.length === 1) {
    // `config get <key>`: look in every section of both ini files.
    const key = pos[0]; const want = baseKey(key).toLowerCase(); let hits = 0;
    for (const f of INI_FILES) {
      const m = parseIni(hostRead(C.hostConfig, f) || ''); let sec = null;
      for (const l of m.lines) {
        const h = headerOf(l); if (h !== null) { sec = h; continue; }
        const k = keyOf(l); if (k && baseKey(k).toLowerCase() === want) { out(`${f} [${sec}] ${redact(l)}`); hits++; }
      }
    }
    if (!hits) { out(`${key} is not set in Game.ini or GameUserSettings.ini — the game default applies.`); describeKey(key); }
    return;
  }
  if (sub === 'get') {
    const f = resolveFile(pos[0]); const sec = resolveSection(pos[1]); const key = pos[2];
    if (!key) throw new Refusal('usage: config get <file> <section> <key>', 2);
    const text = hostRead(C.hostConfig, f); const m = parseIni(text || '');
    const r = sectionRange(m, sec);
    const idx = r ? keyLines(m, r, key) : [];
    if (!idx.length) out(`${key} is not set in ${f} [${sec}] — the game default applies`);
    else for (const i of idx) out(redact(m.lines[i]));
    return;
  }
  if (sub === 'set' || sub === 'add') {
    const f = resolveFile(pos.shift()); const sec = resolveSection(pos.shift());
    const edits = parseAssignments(pos).map(({ key, value }) => ({ op: sub, file: f, section: sec, key, value }));
    return changeConfig(edits, flags, `config ${sub}`);
  }
  if (sub === 'unset') {
    const f = resolveFile(pos.shift()); const sec = resolveSection(pos.shift());
    if (!pos.length) throw new Refusal('usage: config unset <file> <section> KEY [KEY…]', 2);
    pos.forEach(checkKey);
    return changeConfig(pos.map((key) => ({ op: 'unset', file: f, section: sec, key })), flags, 'config unset');
  }
  if (sub === 'history') {
    const n = Number(pos[0]) || 15;
    let all = [];
    try { all = fs.readdirSync(HISTORY).sort().reverse().slice(0, n); } catch { /* none */ }
    if (!all.length) { out('no config changes recorded yet'); return; }
    out('snapshot id (state BEFORE that change)   by / action / changes');
    for (const id of all) {
      let meta = {}; try { meta = JSON.parse(fs.readFileSync(path.join(HISTORY, id, 'meta.json'), 'utf8')); } catch { /* */ }
      const ch = (meta.changes || []).map((c) => c.key ? `${c.key}=${redact(c.to)}` : c).join(', ');
      out(`${id}   ${meta.by || '?'} / ${meta.action || '?'} / ${ch || meta.reason || ''}`);
    }
    return;
  }
  if (sub === 'revert') {
    const id = pos[0];
    if (!id || !/^[0-9TZ]+$/.test(id) || !fs.existsSync(path.join(HISTORY, id))) throw new Refusal('usage: config revert <snapshot id from `config history`>', 2);
    await withLock(async () => {
      const st = state();
      if (st.running) { guardRestart(flags); await stopServer({ warn: flags.warn ?? 30, reason: flags.reason || `config revert ${id}` }); }
      const before = readAllConfig();
      const now = snapshot(before, { by: flags.by || 'unknown', reason: `before revert to ${id}`, action: 'config revert', changes: [] });
      for (const f of MANAGED) {
        const p = path.join(HISTORY, id, f);
        if (fs.existsSync(p)) hostWrite(C.hostConfig, f, fs.readFileSync(p, 'utf8'));
        // No map.txt in the snapshot means the compose default map was in effect then.
        // Leaving a newer map.txt in place would make "undo the map change" a no-op.
        else if (f === MAP_FILE && before[MAP_FILE] !== null) writeMapFile(composeMap(), `restored by config revert ${id}`);
      }
      audit('config revert', { by: flags.by, to: id, undo: now });
      out(`restored Game.ini, GameUserSettings.ini, mods.txt, launch-options.txt and map.txt as they were before ${id}.`);
      out(`(the state just replaced is snapshot ${now}, if this revert needs undoing)`);
      if (st.running || flags.start) await startServer(flags); else out('server was stopped — left stopped.');
    });
    return;
  }
  if (sub === 'export') return exportConfig(flags);
  if (sub === 'describe') { if (!pos[0]) throw new Refusal('usage: config describe <key>', 2); pos.forEach(describeKey); return; }
  if (sub === 'check') return configCheck();
  throw new Refusal(`unknown config subcommand '${sub}'`, 2);
}

// ── zip writer (configs for Discord) ──────────────────────────────────────────
const crc32 = zlib.crc32 || ((buf) => {
  let c, crc = 0xffffffff;
  for (const b of buf) { c = (crc ^ b) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; crc = (crc >>> 8) ^ c; }
  return (crc ^ 0xffffffff) >>> 0;
});
function makeZip(files) {
  const d = new Date();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const locals = []; const centrals = []; let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name); const data = Buffer.from(f.data); const comp = zlib.deflateRawSync(data); const crc = crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(time, 10); lh.writeUInt16LE(date, 12); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(time, 12); ch.writeUInt16LE(date, 14); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, name, comp); centrals.push(ch, name);
    offset += lh.length + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

function cleanOutbox() {
  fs.mkdirSync(OUTBOX, { recursive: true });
  const files = fs.readdirSync(OUTBOX).map((f) => ({ f, t: fs.statSync(path.join(OUTBOX, f)).mtimeMs })).sort((a, b) => b.t - a.t);
  // *.ini can never be attached (see exportConfig), so never leave one lying around to try.
  files.forEach(({ f, t }, i) => { if (i >= 8 || f.endsWith('.ini') || Date.now() - t > 24 * 3600 * 1000) fs.rmSync(path.join(OUTBOX, f), { force: true }); });
}
function attachHint(file) {
  const p = path.join(OUTBOX, file); const mb = fs.statSync(p).size / 1048576;
  out(`attach: ${p}  (${mb.toFixed(2)} MB, limit ${C.discordMaxMB} MB) — see AGENTS.md "Attaching files"`);
}

function exportConfig() {
  cleanOutbox();
  const s = stamp(); const files = [];
  for (const f of MANAGED) {
    const t = hostRead(C.hostConfig, f);
    if (t !== null) files.push({ name: f, data: redact(t) });
  }
  const zipName = `asa-config-${s}.zip`;
  fs.writeFileSync(path.join(OUTBOX, zipName), makeZip(files));
  // OpenClaw's message tool only sends local text files named *.txt (it maps .ini to
  // text/plain, then rejects text/plain without a .txt extension — and one rejected
  // attachment fails the whole message). So the zip carries the real names for
  // running a server elsewhere, and loose copies are *.txt, which Discord previews.
  const loose = files.map((f) => ({ ...f, name: f.name.endsWith('.txt') ? f.name : `${f.name}.txt` }));
  for (const f of loose) fs.writeFileSync(path.join(OUTBOX, f.name), f.data);
  out(`exported ${files.map((f) => f.name).join(', ')} (passwords redacted)`);
  out('One `message` send per file; `filename` makes players receive the real name (e.g. GameUserSettings.ini).');
  out('Use these exactly — never point `media` at a .ini path (OpenClaw refuses it and the message fails):');
  const sendLine = (media, filename) => out(`  ${JSON.stringify({ action: 'send', message: /\.(ini|zip)$/.test(filename) ? `${filename} (passwords redacted)` : filename, media, filename })}`);
  sendLine(path.join(OUTBOX, zipName), zipName);
  files.forEach((f, i) => sendLine(path.join(OUTBOX, loose[i].name), f.name));
  audit('config export', {});
}

// ── mods ──────────────────────────────────────────────────────────────────────
function modsFromLaunchLine(extra) {
  const m = /(?:^|\s)-mods=([0-9,]+)/.exec(extra || '');
  return m ? m[1].split(',').filter(Boolean) : [];
}
function modLog() {
  // name/validity per mod id from the newest server log
  const r = hostSh([`${C.hostLogs}:/l:ro`], 'grep -ah "LogCFCore" /l/ShooterGame.log 2>/dev/null | tail -n 400 || true', { allowFail: true });
  const names = {}; const status = {};
  for (const l of r.stdout.split('\n')) {
    let x = /Mod valid: (.*) \((\d+)\)\s*$/.exec(l); if (x) { names[x[2]] = x[1]; status[x[2]] = 'loaded'; continue; }
    x = /No need to update existing mod: (.*) \((\d+)\)\s*$/.exec(l); if (x) { names[x[2]] ||= x[1]; continue; }
    x = /(Error|Warning): Mod: (.*) \((\d+)\)(.*)$/.exec(l); if (x) { names[x[3]] ||= x[2]; status[x[3]] = `ERROR${x[4]}`.slice(0, 160); continue; }
    x = /(?:Downloading|Installing|Updating|Installed) mod:? (.*) \((\d+)\)/i.exec(l); if (x) { names[x[2]] ||= x[1]; status[x[2]] ||= 'downloading/updated'; }
  }
  return { names, status };
}
function readMods() {
  const text = hostRead(C.hostConfig, MODS_FILE);
  if (text === null) return { ids: modsFromLaunchLine(containerEnv().GAME_PARAMS_EXTRA), names: {}, seeded: true };
  const ids = []; const names = {};
  for (const line of text.split(/\r?\n/)) {
    const [idPart, ...rest] = line.split('#');
    const id = idPart.trim();
    if (/^\d+$/.test(id) && !ids.includes(id)) { ids.push(id); if (rest.length) names[id] = rest.join('#').trim(); }
  }
  return { ids, names, seeded: false };
}
function writeMods(ids, names) {
  const body = [
    '# ARK: Survival Ascended mod list — CurseForge project ids, load order top to bottom.',
    '# Managed by the ark-ascended OpenClaw agent (asa mods …). Read at container start by',
    '# stacks/ark-ascended/entrypoint-wrapper.sh, which turns it into -mods=…',
    '# Changes take effect on the next restart.',
    ...ids.map((id) => `${id}${names[id] ? `  # ${names[id].replace(/[\r\n#]/g, ' ')}` : ''}`),
    '',
  ].join('\n');
  hostWrite(C.hostConfig, MODS_FILE, body);
}
function effectiveMods() {
  const t = hostRead(C.hostServer, EFFECTIVE);
  if (t === null) return null;
  return modsFromLaunchLine((/GAME_PARAMS_EXTRA=(.*)/.exec(t) || [])[1]);
}
async function modsMutation(flags, label, mutate) {
  await withLock(async () => {
    const cur = readMods(); const log = modLog();
    const names = { ...log.names, ...cur.names };
    const before = readAllConfig();
    const next = mutate([...cur.ids], names);
    if (next.join(',') === cur.ids.join(',')) { out('NO CHANGE — mod list already like that.'); return; }
    const id = snapshot(before, { by: flags.by || 'unknown', reason: flags.reason || label, action: label, changes: [{ key: 'mods', from: cur.ids.join(','), to: next.join(',') }] });
    writeMods(next, names);
    audit(label, { by: flags.by, from: cur.ids, to: next, snapshot: id });
    out(`mod list now (${next.length}, load order):`);
    next.forEach((m, i) => out(`  ${i + 1}. ${m}  ${names[m] || ''}`));
    out(`Takes effect on the next restart: asa restart --reason "${label}" --by "<name>"`);
    out(`After the restart, confirm with: asa mods verify   (undo: asa config revert ${id})`);
  });
}

// CurseForge API (optional). The key is read from 1Password per call by the reader
// script and never printed. Without it, add/remove still work but a mod is only
// proven by `mods verify` after the restart.
const CF_READER = '/root/.openclaw/credentials/onepassword/read-curseforge-api-key.sh';
let _cfKey;
function cfKey() {
  if (_cfKey !== undefined) return _cfKey;
  _cfKey = null;
  if (fs.existsSync(CF_READER)) {
    const r = spawnSync('sh', [CF_READER], { encoding: 'utf8', timeout: 20000 });
    if (r.status === 0 && r.stdout.trim()) _cfKey = r.stdout.trim();
  }
  return _cfKey;
}
async function cf(pathAndQuery) {
  const key = cfKey();
  if (!key) return { unavailable: true };
  const r = await fetch(`https://api.curseforge.com/v1${pathAndQuery}`, { headers: { 'x-api-key': key, accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
  if (r.status === 404) return { notFound: true };
  // Our key is a restricted one: per-mod lookups work, /mods/search and /games answer 403.
  if (r.status === 403) return { forbidden: true };
  if (!r.ok) throw new Refusal(`CurseForge API answered ${r.status}`, 5);
  return { data: (await r.json()).data };
}
const REL = { 1: 'embedded', 2: 'optional', 3: 'REQUIRED', 4: 'tool', 5: 'INCOMPATIBLE', 6: 'include' };
// Returns { ok, unavailable, name, problems[], required[], incompatible[] } for one id.
// Keyless sources, used when the API key is missing or refused (the 1Password key was
// rejected with 403 on 2026-12-02): api.cfwidget.com gives name/summary/description and
// the project URL (which names the game); curseforge.com's own site API gives the file
// list and dependencies. Together they prove "real ASA mod with a dedicated-server file".
const CF_UA = { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) asa-helper' };
async function getJson(url) {
  for (let i = 0; i < 2; i++) {
    const r = await fetch(url, { headers: CF_UA, signal: AbortSignal.timeout(20000) });
    if (r.status === 404) return { notFound: true };
    if (r.status === 202) { await sleep(4000); continue; } // cfwidget: "fetching, ask again"
    if (!r.ok) return { error: r.status };
    return { data: await r.json() };
  }
  return { error: 202 };
}
async function serverFiles(id) {
  const r = await getJson(`https://www.curseforge.com/api/v1/mods/${id}/files?pageIndex=0&pageSize=30&sort=dateCreated&sortDescending=true`);
  if (!r.data) return null;
  return (r.data.data || []).filter((f) => /windowsserver/i.test(f.fileName || '') && f.status === 4)
    .sort((a, b) => String(b.dateCreated).localeCompare(String(a.dateCreated)));
}
async function publicDeps(id) {
  const r = await getJson(`https://www.curseforge.com/api/v1/mods/${id}/dependencies?index=0&pageSize=50`);
  const rows = r.data?.data || [];
  const kind = (x) => x.relationType ?? x.type ?? x.relation;
  const mid = (x) => String(x.modId ?? x.id ?? x.projectId ?? '');
  return {
    required: rows.filter((x) => kind(x) === 3 || /required/i.test(String(kind(x)))).map(mid).filter(Boolean),
    incompatible: rows.filter((x) => kind(x) === 5 || /incompat/i.test(String(kind(x)))).map(mid).filter(Boolean),
    deps: rows.map((x) => `${mid(x)}${x.name ? ` ${x.name}` : ''} (${REL[kind(x)] || kind(x)})`),
  };
}
async function modLookupPublic(id) {
  const w = await getJson(`https://api.cfwidget.com/${id}`);
  if (w.notFound) return { ok: false, problems: [`${id}: no CurseForge project with that id`] };
  if (!w.data) return { unavailable: true };
  const d = w.data; const url = d.urls?.curseforge || d.urls?.project || '';
  const problems = [];
  if (!/\/ark-survival-ascended\//.test(url)) problems.push(`${id} "${d.title}" is not an ARK: Survival Ascended mod (${url || d.game || 'unknown game'})`);
  const files = await serverFiles(id);
  if (files && !files.length && !problems.length) problems.push(`${id} "${d.title}" has no Windows-server file on CurseForge, so the dedicated server cannot load it (client-only?)`);
  const dep = await publicDeps(id);
  return {
    ok: !problems.length, problems, name: d.title, summary: d.summary, url, source: 'public',
    updated: String(files?.[0]?.dateCreated || d.download?.uploaded_at || '').slice(0, 10),
    downloads: typeof d.downloads === 'object' ? d.downloads?.total : d.downloads,
    latestServerFile: files?.[0]?.id, description: d.description, ...dep,
  };
}
async function modLookup(id) {
  const r = await cf(`/mods/${id}`);
  if (r.unavailable || r.forbidden) return modLookupPublic(id);
  if (r.notFound) return { ok: false, problems: [`${id}: no CurseForge project with that id`] };
  const d = r.data; const problems = [];
  if (String(d.gameId) !== C.cfGameId) problems.push(`${id} "${d.name}" is not an ARK: Survival Ascended mod (gameId ${d.gameId})`);
  if (d.status && d.status !== 4) problems.push(`${id} "${d.name}" is not an approved/live project on CurseForge (status ${d.status})`);
  const files = (d.latestFiles || []).sort((a, b) => String(b.fileDate).localeCompare(String(a.fileDate)));
  const deps = files[0]?.dependencies || [];
  return {
    ok: !problems.length, problems, name: d.name, summary: d.summary, url: d.links?.websiteUrl,
    updated: (files[0]?.fileDate || d.dateModified || '').slice(0, 10), downloads: d.downloadCount,
    required: deps.filter((x) => x.relationType === 3).map((x) => String(x.modId)),
    incompatible: deps.filter((x) => x.relationType === 5).map((x) => String(x.modId)),
    deps: deps.map((x) => `${x.modId} (${REL[x.relationType] || x.relationType})`),
  };
}

async function cmdMods(pos, flags) {
  const sub = pos.shift() || 'list';
  if (sub === 'search') {
    const q = pos.join(' ').trim(); if (!q) throw new Refusal('usage: mods search <words>', 2);
    const r = await cf(`/mods/search?gameId=${C.cfGameId}&searchFilter=${encodeURIComponent(q)}&sortField=2&sortOrder=desc&pageSize=10`);
    if (r.unavailable || r.forbidden) {
      out(`CurseForge search is not available with our API key (${r.unavailable ? 'no key' : 'search is not allowed for it'}). Find the mod with ark_search (or web_search "<name> site:curseforge.com/ark-survival-ascended"), take the Project ID, then check it with: asa mods lookup <id>`);
      return;
    }
    for (const m of r.data || []) out(`${m.id}  ${m.name}  — ${String(m.summary || '').slice(0, 90)}  (${m.downloadCount} downloads, updated ${String(m.dateModified).slice(0, 10)})`);
    if (!(r.data || []).length) out('no ASA mods matched');
    return;
  }
  if (sub === 'lookup' || sub === 'info') {
    if (!/^\d{4,9}$/.test(pos[0] || '')) throw new Refusal(`usage: mods ${sub} <id>`, 2);
    const m = await modLookup(pos[0]);
    if (m.unavailable) { out('CurseForge could not be reached just now (API and public site). Confirm the mod with ark_search (name, ASA, Project ID); after a restart `mods verify` proves it loaded.'); return; }
    if (m.problems?.length && !m.name) { out(m.problems.join('\n')); process.exitCode = 1; return; }
    const cur = readMods();
    out(`${pos[0]}  ${m.name}\n  ${m.summary || ''}\n  ${m.url || ''}\n  latest file: ${m.updated} · downloads: ${m.downloads}`);
    if (m.deps.length) out(`  dependencies: ${m.deps.join(', ')}`);
    for (const d of m.required) out(`  requires ${d}: ${cur.ids.includes(d) ? 'already in the list' : 'NOT in the list — add it too (usually before this mod)'}`);
    for (const d of m.incompatible) if (cur.ids.includes(d)) out(`  INCOMPATIBLE with ${d}, which is in the list`);
    for (const p of m.problems) out(`  PROBLEM: ${p}`);
    if (sub === 'info') {
      const r = m.source === 'public' ? { data: m.description } : await cf(`/mods/${pos[0]}/description`);
      const html = String(r.data || '');
      out('\n--- description (mod settings are usually documented here) ---');
      out(html.replace(/<br\s*\/?>|<\/p>|<\/li>|<\/h\d>/gi, '\n').replace(/<li>/gi, '• ').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\n{3,}/g, '\n\n').trim().slice(0, 6000));
    }
    return;
  }
  const ids = pos.flatMap((p) => p.split(',')).map((s) => s.trim()).filter(Boolean);
  for (const id of ids) if (!/^\d{4,9}$/.test(id) && sub !== 'list') throw new Refusal(`'${id}' is not a CurseForge project id (digits only — the number on the mod's CurseForge page, "Project ID")`, 2);
  if (sub === 'list' || sub === 'verify') {
    const cur = readMods(); const log = modLog(); const eff = effectiveMods();
    out(`mod list${cur.seeded ? ' (no mods.txt yet — showing the compose launch line)' : ''}: ${cur.ids.length} mods, load order:`);
    cur.ids.forEach((m, i) => out(`  ${i + 1}. ${m}  ${cur.names[m] || log.names[m] || '(name unknown until it loads once)'}  — ${log.status[m] || 'not in current log'}`));
    const stray = Object.keys(log.status).filter((m) => !cur.ids.includes(m) && /^ERROR/.test(log.status[m]));
    for (const m of stray) out(`  note: log also mentions ${m} ${log.names[m] || ''}: ${log.status[m]} (not in the list — usually a client/dependency leftover, harmless)`);
    if (eff && eff.join(',') !== cur.ids.join(',')) out('PENDING RESTART — the running server was started with a different list.');
    else if (eff) out('running server matches this list.');
    return;
  }
  if (sub === 'add') {
    if (!ids.length) throw new Refusal('usage: mods add <id> [<id>…] [--first | --after <id>] [--name "Mod name"]', 2);
    // Validate before writing: real project, really an ASA mod, dependencies present.
    const problems = []; const notes = []; const looked = {};
    const current = readMods().ids;
    for (const id of ids) {
      const m = await modLookup(id);
      if (m.unavailable) { notes.push(`${id}: not verified (CurseForge unreachable right now) — it is only proven by \`mods verify\` after the restart`); continue; }
      looked[id] = m;
      problems.push(...m.problems);
      for (const d of m.required) if (!current.includes(d) && !ids.includes(d)) problems.push(`${id} "${m.name}" requires mod ${d}, which is not in the list — add both in one call (dependency first)`);
      for (const d of m.incompatible) if (current.includes(d)) problems.push(`${id} "${m.name}" is marked incompatible with ${d}, which is in the list`);
      if (m.ok) notes.push(`${id}: ${m.name} — ASA mod, latest file ${m.updated}`);
    }
    notes.forEach((n) => out(n));
    if (problems.length && !flags.unverified) throw new Refusal(`INVALID — mod list unchanged:\n  ${problems.join('\n  ')}`, 2);
    return modsMutation(flags, `mods add ${ids.join(',')}`, (list, names) => {
      for (const id of ids) if (looked[id]?.name && !names[id]) names[id] = looked[id].name;
      const fresh = ids.filter((i) => !list.includes(i));
      if (flags.name && fresh.length === 1) names[fresh[0]] = String(flags.name);
      if (flags.first) return [...fresh, ...list];
      if (flags.after) { const at = list.indexOf(String(flags.after)); if (at < 0) throw new Refusal(`--after ${flags.after}: not in the list`, 2); list.splice(at + 1, 0, ...fresh); return list; }
      return [...list, ...fresh];
    });
  }
  if (sub === 'remove') {
    if (!ids.length) throw new Refusal('usage: mods remove <id> [<id>…] --yes', 2);
    if (!flags.yes) {
      throw new Refusal('CONFIRM FIRST — removing a mod deletes everything it added from the world on the next start: its creatures (tamed ones too), items and structures. Take `asa backup create` first, tell the channel, then re-run with --yes.', 3);
    }
    return modsMutation(flags, `mods remove ${ids.join(',')}`, (list) => list.filter((i) => !ids.includes(i)));
  }
  if (sub === 'updates') {
    const u = await modUpdates();
    if (u.error) { out(u.error); return; }
    for (const m of u.rows) out(`  ${m.id}  ${m.name}: ${m.newer ? `UPDATE ${m.installed} → ${m.latest} (${m.date})` : m.latest ? 'up to date' : 'could not check'}`);
    out(u.rows.some((m) => m.newer) ? 'MOD UPDATES AVAILABLE — a restart downloads them (mods update on every start).' : 'all mods up to date.');
    return;
  }
  if (sub === 'order') {
    return modsMutation(flags, 'mods order', (list) => {
      if (ids.length !== list.length || ids.some((i) => !list.includes(i))) throw new Refusal('order must list exactly the current mods, each once, in the new order', 2);
      return ids;
    });
  }
  throw new Refusal(`unknown mods subcommand '${sub}'`, 2);
}

// Installed file per mod comes from the server's CurseForge library (pathOnDisk
// "83374/<modId>_<fileId>"); the newest server file comes from curseforge.com.
async function modUpdates() {
  const t = hostRead(`${C.hostServer}/ShooterGame/Binaries/Win64/ShooterGame/ModsUserData/${C.cfGameId}`, 'library.json');
  if (t === null) return { error: 'no mod library yet (the server has not installed mods)' };
  let lib; try { lib = JSON.parse(t.replace(/^\uFEFF/, '')); } catch { return { error: 'mod library unreadable' }; }
  const inst = {};
  for (const m of lib.installedMods || []) {
    const x = /(\d+)_(\d+)$/.exec(m.pathOnDisk || ''); if (x) inst[x[1]] = { file: Number(x[2]), name: m.details?.name };
  }
  const rows = [];
  for (const id of readMods().ids) {
    const files = await serverFiles(id).catch(() => null);
    const latest = files?.[0];
    rows.push({ id, name: inst[id]?.name || '', installed: inst[id]?.file, latest: latest?.id, date: String(latest?.dateCreated || '').slice(0, 10),
      newer: !!(latest && inst[id]?.file && latest.id > inst[id].file) });
  }
  return { rows };
}

// ── launch options & events ───────────────────────────────────────────────────
// Allowlist of extra launch options players may change. Source: ark.wiki.gg Server
// configuration, command line options marked ASA = Yes. Anything not here (ports, mods,
// clustering, -exclusivejoin, -ServerPlatform, -usestore, -ForceRespawnDinos …) is
// refused; the entrypoint wrapper refuses the dangerous ones a second time.
const EVENTS = {
  vday: "Valentine's — Love Evolved / Love Ascended", Summer: 'Summer Bash', Easter: 'Eggcellent Adventure (Easter)',
  FearEvolved: 'Fear Evolved / Fear Ascended (Halloween)', TurkeyTrial: 'Turkey Trial (Thanksgiving)',
  WinterWonderland: 'Winter Wonderland (Christmas)', birthday: 'ARK anniversary', PAX: 'PAX Party',
  None: 'no event (also switches off any default event)',
};
const LAUNCH_ALLOWED = {
  ActiveEvent: { value: 'enum', enum: Object.keys(EVENTS), info: 'seasonal event — use `asa event`' },
  WinLiveMaxPlayers: { value: 'int', min: 1, max: 100, info: 'player cap (ASA ignores the ini MaxPlayers keys); default 70' },
  ServerUseEventColors: { info: 'wild creatures use the active event colour palette' },
  EasterColors: { info: 'chance of Easter colours on spawning creatures' },
  ForceAllowCaveFlyers: { info: 'flyers allowed into caves' },
  NoWildBabies: { info: 'no wild baby creatures spawn' },
  EnableIdlePlayerKick: { info: 'kick idle players after KickIdlePlayersPeriod (GameUserSettings)' },
  DisableCustomCosmetics: { info: 'turns off the custom cosmetics system' },
  servergamelog: { info: 'admin/game log (RCON GetGameLog)' },
  servergamelogincludetribelogs: { info: 'tribe logs in the game log' },
  ServerRCONOutputTribeLogs: { info: 'tribe logs in RCON output' },
  StasisKeepControllers: { info: 'keeps creature AI controllers in stasis (more RAM, fewer AI glitches)' },
  UnstasisDinoObstructionCheck: { info: 'stops creatures ghosting through structures when they wake from stasis' },
  UseServerNetSpeedCheck: { info: 'anti speed-hack movement check' },
  AutoDestroyStructures: { confirm: 'old abandoned structures get destroyed automatically (timer: AutoDestroyOldStructuresMultiplier)' },
  NoDinos: { confirm: 'NO wild creatures spawn at all' },
};
function parseLaunch(text) {
  const opts = [];
  for (const raw of (text || '').split(/\r?\n/)) {
    const l = raw.replace(/#.*/, '').trim(); if (!l) continue;
    const m = /^-([A-Za-z][A-Za-z0-9_]*)(?:=(.*))?$/.exec(l); if (m) opts.push({ name: m[1], value: m[2] });
  }
  return opts;
}
const fmtOpt = (o) => `-${o.name}${o.value !== undefined ? '=' + o.value : ''}`;
function writeLaunch(opts) {
  hostWrite(C.hostConfig, LAUNCH_FILE, [
    '# Extra ARK launch options — managed by the ark-ascended agent (asa launch/event).',
    '# Read at container start by stacks/ark-ascended/entrypoint-wrapper.sh. Takes effect on restart.',
    ...opts.map(fmtOpt), ''].join('\n'));
}
function effectiveExtra() {
  const t = hostRead(C.hostServer, EFFECTIVE);
  return t ? ((/GAME_PARAMS_EXTRA=(.*)/.exec(t) || [])[1] || '') : null;
}
function validateLaunch(name, value, flags) {
  const key = Object.keys(LAUNCH_ALLOWED).find((k) => k.toLowerCase() === name.toLowerCase());
  if (!key) throw new Refusal(`-${name} is not a launch option players can change. Allowed: ${Object.keys(LAUNCH_ALLOWED).join(', ')}. Ports, mods (use \`mods\`), clustering, whitelist/platform and save-format options stay with Patrick.`, 2);
  const spec = LAUNCH_ALLOWED[key];
  if (spec.value === 'enum') {
    const v = spec.enum.find((e) => e.toLowerCase() === String(value || '').toLowerCase());
    if (!v) throw new Refusal(`-${key} needs one of: ${spec.enum.join(', ')}`, 2);
    value = v;
  } else if (spec.value === 'int') {
    if (!/^\d+$/.test(value || '') || Number(value) < spec.min || Number(value) > spec.max) throw new Refusal(`-${key} needs a whole number ${spec.min}-${spec.max}`, 2);
  } else if (value !== undefined) throw new Refusal(`-${key} is an on/off flag — it takes no value (unset it to turn it off)`, 2);
  if (spec.confirm && !flags.yes) throw new Refusal(`CONFIRM FIRST — -${key}: ${spec.confirm}. Tell the requester, get a yes, re-run with --yes.`, 3);
  return { name: key, value };
}
async function launchMutation(flags, label, mutate) {
  await withLock(async () => {
    const before = readAllConfig();
    const cur = parseLaunch(before[LAUNCH_FILE]);
    const next = mutate(cur.map((o) => ({ ...o })));
    if (next.map(fmtOpt).join(' ') === cur.map(fmtOpt).join(' ')) { out('NO CHANGE — launch options already like that.'); return; }
    const id = snapshot(before, { by: flags.by || 'unknown', reason: flags.reason || label, action: label,
      changes: [{ key: 'launch', from: cur.map(fmtOpt).join(' ') || '(none)', to: next.map(fmtOpt).join(' ') || '(none)' }] });
    writeLaunch(next);
    audit(label, { by: flags.by, from: cur.map(fmtOpt), to: next.map(fmtOpt), snapshot: id });
    out(`launch options now: ${next.map(fmtOpt).join(' ') || '(none)'}`);
    out(`Takes effect on the next restart: asa restart --reason "${label}" --by "<name>"   (undo: asa config revert ${id})`);
  });
}
async function cmdLaunch(pos, flags) {
  const sub = pos.shift() || 'list';
  if (sub === 'list') {
    const cur = parseLaunch(hostRead(C.hostConfig, LAUNCH_FILE));
    out(`launch options set by players: ${cur.map(fmtOpt).join(' ') || '(none)'}`);
    const eff = effectiveExtra();
    if (eff !== null) {
      const running = cur.every((o) => eff.toLowerCase().includes(fmtOpt(o).toLowerCase()));
      out(`running server was started with: ${eff.replace(/-mods=\S+/, '-mods=…')}`);
      out(running ? 'running server matches.' : 'PENDING RESTART — the running server does not have all of these yet.');
    }
    out('\nchangeable: ' + Object.entries(LAUNCH_ALLOWED).map(([k, s]) => `${k}${s.value ? '=<' + (s.value === 'enum' ? s.enum.join('|') : s.min + '-' + s.max) + '>' : ''}`).join(', '));
    return;
  }
  if (sub === 'set') {
    if (!pos[0]) throw new Refusal('usage: launch set -Name[=value]  (e.g. launch set -WinLiveMaxPlayers=25)', 2);
    const m = /^-?([A-Za-z][A-Za-z0-9_]*)(?:=(.*))?$/.exec(pos[0]); if (!m) throw new Refusal('bad option', 2);
    const v = validateLaunch(m[1], m[2], flags);
    return launchMutation(flags, `launch set ${fmtOpt(v)}`, (list) => [...list.filter((o) => o.name.toLowerCase() !== v.name.toLowerCase()), v]);
  }
  if (sub === 'unset') {
    const name = String(pos[0] || '').replace(/^-/, '').replace(/=.*/, '');
    if (!name) throw new Refusal('usage: launch unset -Name', 2);
    return launchMutation(flags, `launch unset -${name}`, (list) => list.filter((o) => o.name.toLowerCase() !== name.toLowerCase()));
  }
  throw new Refusal(`unknown launch subcommand '${sub}'`, 2);
}
async function cmdEvent(pos, flags) {
  const arg = pos[0] || 'status';
  if (arg === 'list') {
    for (const [k, v] of Object.entries(EVENTS)) out(`${k.padEnd(17)} ${v}`);
    out('\nOutside the official event dates only part of an event may show up (often the colours and some items); the wiki notes WinterWonderland as the most complete. Say so — do not promise the full event.');
    return;
  }
  if (arg === 'status') {
    const cur = parseLaunch(hostRead(C.hostConfig, LAUNCH_FILE)).find((o) => o.name === 'ActiveEvent');
    const running = (/-ActiveEvent=(\S+)/i.exec(effectiveExtra() || '') || [])[1];
    out(`configured event: ${cur ? `${cur.value} — ${EVENTS[cur.value]}` : '(none set)'}`);
    out(`running server: ${running || 'no -ActiveEvent'}${(cur?.value || '') !== (running || '') ? '  — PENDING RESTART' : ''}`);
    return;
  }
  // plain-English names players actually type
  const ALIASES = { off: 'None', none: 'None', valentines: 'vday', valentine: 'vday', 'valentines-day': 'vday', love: 'vday',
    halloween: 'FearEvolved', fear: 'FearEvolved', christmas: 'WinterWonderland', xmas: 'WinterWonderland', winter: 'WinterWonderland',
    thanksgiving: 'TurkeyTrial', turkey: 'TurkeyTrial', easter: 'Easter', summer: 'Summer', anniversary: 'birthday' };
  const v = validateLaunch('ActiveEvent', ALIASES[arg.toLowerCase()] || arg, flags);
  const sets = [v];
  if (flags.colors) sets.push({ name: 'ServerUseEventColors', value: undefined });
  return launchMutation(flags, `event ${v.value}`, (list) => [...list.filter((o) => !sets.some((s) => s.name === o.name)), ...sets]);
}

// ── maps ──────────────────────────────────────────────────────────────────────
// ASA map ids: ark.wiki.gg "Server configuration" map table, cross-checked on 2026-11-30
// against the .umap list inside this server build's paks (no LostIsland_WP there).
// Every map keeps its own world in Saved/SavedArks/<MapId>/ (characters, tribes, tames,
// bases), so a switch never deletes a world, and switching back resumes it.
// The ini files and the mod list are shared by all maps.
const MAPS = {
  TheIsland_WP: { name: 'The Island' },
  TheCenter_WP: { name: 'The Center' },
  ScorchedEarth_WP: { name: 'Scorched Earth', paid: true },
  Aberration_WP: { name: 'Aberration', paid: true },
  Extinction_WP: { name: 'Extinction', paid: true },
  Ragnarok_WP: { name: 'Ragnarok' },
  Valguero_WP: { name: 'Valguero' },
  Genesis_WP: { name: 'Genesis: Part 1', paid: true },
  Astraeos_WP: { name: 'Astraeos', paid: true },
  LostColony_WP: { name: 'Lost Colony', paid: true },
  BobsMissions_WP: { name: 'Club ARK', mod: '1005639' },
};
const MAP_ALIASES = {
  island: 'TheIsland_WP', theisland: 'TheIsland_WP', center: 'TheCenter_WP', thecenter: 'TheCenter_WP',
  scorched: 'ScorchedEarth_WP', scorchedearth: 'ScorchedEarth_WP', se: 'ScorchedEarth_WP',
  aberration: 'Aberration_WP', ab: 'Aberration_WP', extinction: 'Extinction_WP', ext: 'Extinction_WP',
  ragnarok: 'Ragnarok_WP', rag: 'Ragnarok_WP', valguero: 'Valguero_WP', val: 'Valguero_WP',
  genesis: 'Genesis_WP', genesis1: 'Genesis_WP', gen1: 'Genesis_WP', astraeos: 'Astraeos_WP',
  lostcolony: 'LostColony_WP', colony: 'LostColony_WP', clubark: 'BobsMissions_WP', club: 'BobsMissions_WP',
};
// Official maps that exist in ASE but are not in ASA (wiki: "Unavailable"; not in this build).
const MAPS_NOT_IN_ASA = {
  lostisland: 'Lost Island', crystalisles: 'Crystal Isles', fjordur: 'Fjordur',
  genesis2: 'Genesis: Part 2', gen2: 'Genesis: Part 2', aquatica: 'Aquatica',
};
const MAP_ID = /^[A-Za-z0-9_]{3,64}$/;
const composeMap = () => containerEnv().MAP || 'Ragnarok_WP';
function parseMapFile(text) {
  for (const raw of (text || '').split(/\r?\n/)) {
    const l = raw.replace(/#.*/, '').trim();
    if (l) return MAP_ID.test(l) ? l : null;
  }
  return null;
}
function writeMapFile(id, why) {
  hostWrite(C.hostConfig, MAP_FILE, [
    '# The ARK map to load — managed by the ark-ascended agent (asa map).',
    '# Read at container start by stacks/ark-ascended/entrypoint-wrapper.sh. Takes effect on restart.',
    `# ${why}`, id, ''].join('\n'));
}
const configuredMap = () => parseMapFile(hostRead(C.hostConfig, MAP_FILE)) || composeMap();
function runningMap() {
  const t = hostRead(C.hostServer, EFFECTIVE);
  return (t && (/^MAP=(\S+)/m.exec(t) || [])[1]) || null;
}
function resolveMap(arg, flags) {
  const raw = String(arg || '').trim();
  const k = raw.toLowerCase().replace(/[\s:_'-]/g, '').replace(/wp$/, '');
  if (MAPS_NOT_IN_ASA[k]) {
    throw new Refusal(`${MAPS_NOT_IN_ASA[k]} is not available in ARK: Survival Ascended. ark.wiki.gg lists it as "Unavailable" for ASA, and this server build does not contain it, so there is nothing to load. Status (checked 2026-11-30): Wildcard has announced Lost Island, Fjordur and Crystal Isles for ASA "across 2026-2027" with no release date (Lost Island was dropped from its August 2025 slot), and no CurseForge mod ports the map. When it ships, a normal server update brings it and \`map set\` will offer it. To confirm the latest news, use ark_search. Maps you can switch to: asa map list. A mod may bring its creatures to the current map.`, 2);
  }
  const id = MAP_ALIASES[k] || Object.keys(MAPS).find((m) => m.toLowerCase() === raw.toLowerCase() || m.toLowerCase().replace(/_wp$/, '') === k);
  if (id) return { id, ...MAPS[id] };
  if (flags['mod-map']) {
    if (!MAP_ID.test(raw)) throw new Refusal(`'${raw}' is not a valid map id (letters, digits, underscore)`, 2);
    return { id: raw, name: `${raw} (mod map)`, mod: String(flags['mod-map']), modMap: true };
  }
  throw new Refusal(`unknown map '${raw}'. Official ASA maps: ${Object.entries(MAPS).map(([i, m]) => `${m.name} (${i})`).join(', ')}. A CurseForge mod map: add its mod first, then \`map set <MapId> --mod-map <modId>\` with the map id from the mod page.`, 2);
}
// name|size|newest .ark mtime (epoch) for every world folder on disk
function worldsOnDisk() {
  const r = hostSh([`${C.hostSaved}/SavedArks:/s:ro`],
    'for d in /s/*/; do [ -d "$d" ] || continue; n=$(basename "$d"); s=$(du -sh "$d" | cut -f1); f=$(ls -t "$d"*.ark 2>/dev/null | head -1); t=""; [ -n "$f" ] && t=$(stat -c %Y "$f"); echo "$n|$s|$t"; done', { allowFail: true });
  const w = {};
  for (const line of r.stdout.trim().split('\n').filter(Boolean)) { const [n, size, t] = line.split('|'); w[n] = { size, saved: t ? new Date(Number(t) * 1000).toISOString().slice(0, 16).replace('T', ' ') + 'Z' : null }; }
  return w;
}
async function cmdMap(pos, flags) {
  const sub = pos.shift() || 'status';
  if (sub === 'status') {
    const conf = configuredMap(); const run = runningMap() || (state().running ? composeMap() : null);
    out(`configured map: ${MAPS[conf]?.name || conf} (${conf})`);
    out(`running server: ${run ? `${MAPS[run]?.name || run} (${run})` : 'stopped'}${run && run !== conf ? '  — PENDING RESTART' : ''}`);
    return;
  }
  if (sub === 'list') {
    const worlds = worldsOnDisk(); const conf = configuredMap(); const run = runningMap() || composeMap();
    out('map                 id                 world on disk');
    for (const [id, m] of Object.entries(MAPS)) {
      const w = worlds[id];
      const tags = [id === run ? 'RUNNING' : '', id === conf && conf !== run ? 'NEXT RESTART' : '', m.paid ? 'DLC' : '', m.mod ? `needs mod ${m.mod}` : ''].filter(Boolean).join(', ');
      out(`${m.name.padEnd(19)} ${id.padEnd(18)} ${w ? `${w.size}, last saved ${w.saved || '?'}` : 'none yet (starts fresh)'}${tags ? `  [${tags}]` : ''}`);
    }
    const extra = Object.keys(worlds).filter((n) => !MAPS[n]);
    if (extra.length) out(`other worlds on disk (mod maps): ${extra.map((n) => `${n} (${worlds[n].size})`).join(', ')}`);
    out(`\nNot in ASA yet: ${[...new Set(Object.values(MAPS_NOT_IN_ASA))].join(', ')}.`);
    out('Each map has its own world; switching keeps the others and switching back resumes them. Settings and mods are shared.');
    return;
  }
  if (sub === 'set') {
    if (!pos[0]) throw new Refusal('usage: map set <map> --yes   (e.g. map set island; see map list)', 2);
    const m = resolveMap(pos.join(' '), flags);
    const conf = configuredMap();
    if (m.id === conf) { out(`NO CHANGE — ${m.name} (${m.id}) is already the configured map.`); return; }
    if (m.mod && !readMods().ids.includes(m.mod)) {
      throw new Refusal(`${m.name} needs mod ${m.mod} in the mod list first: asa mods add ${m.mod} --by … then run map set again.`, 2);
    }
    const w = worldsOnDisk()[m.id];
    const what = w
      ? `the existing ${m.name} world comes back (${w.size}, last saved ${w.saved || '?'})`
      : `a brand-new ${m.name} world is created; everyone starts fresh there (new characters, no tames or bases)`;
    if (!flags.yes) {
      throw new Refusal([
        `CONFIRM FIRST — switch the server from ${MAPS[conf]?.name || conf} to ${m.name} (${m.id}).`,
        `- Confirming saves and restarts the server straight away (everyone is disconnected), and ${what}.`,
        `- The ${MAPS[conf]?.name || conf} world is kept as it is; switching back resumes it.`,
        '- Settings (rates etc.) and the mod list carry over to the new map.',
        m.paid ? `- ${m.name} is paid DLC: players who do not own it may not be able to join.` : null,
        m.modMap ? `- Mod map: the id '${m.id}' must match the mod page exactly, or the server will not boot (undo with config revert).` : null,
        'Tell the channel all of this, get a clear yes from the requester (and check nobody objects), then re-run with --yes.',
      ].filter(Boolean).join('\n'), 3);
    }
    // The whole switch in one command, like `config set`: save + stop, write map.txt and
    // ActiveMapMod while the server is down (the game rewrites GameUserSettings.ini on
    // shutdown, so an ini edit made while it runs is lost), then start on the new map.
    // The map itself is the first launch argument (start-server.sh: `${MAP}?listen…`);
    // the only ini key involved is ActiveMapMod, which names a MOD map's mod id.
    await withLock(async () => {
      const st = state();
      if (st.running) { guardRestart(flags); await stopServer({ warn: flags.warn ?? 30, reason: flags.reason || `map: ${m.name}` }); }
      const before = readAllConfig();
      const ini = before['GameUserSettings.ini'] !== null ? parseIni(before['GameUserSettings.ini']) : null;
      const amm = ini ? applyEdit(ini, m.modMap
        ? { op: 'set', file: 'GameUserSettings.ini', section: 'ServerSettings', key: 'ActiveMapMod', value: m.mod }
        : { op: 'unset', file: 'GameUserSettings.ini', section: 'ServerSettings', key: 'ActiveMapMod' }) : null;
      const changes = [{ key: 'map', from: conf, to: m.id }, ...(amm ? [{ key: 'ActiveMapMod', from: amm.from, to: amm.to }] : [])];
      const id = snapshot(before, { by: flags.by || 'unknown', reason: flags.reason || `map ${m.id}`, action: `map set ${m.id}`, changes });
      writeMapFile(m.id, `set by ${flags.by || 'unknown'}: ${flags.reason || ''}`.trim());
      if (amm) hostWrite(C.hostConfig, 'GameUserSettings.ini', serializeIni(ini));
      audit('map set', { by: flags.by, reason: flags.reason, from: conf, to: m.id, activeMapMod: amm ? amm.to : undefined, snapshot: id });
      out(`map set: ${MAPS[conf]?.name || conf} → ${m.name} (${m.id}); ${what}.`);
      if (amm) out(`GameUserSettings.ini [ServerSettings] ActiveMapMod: ${amm.from} → ${amm.to}`);
      out(`Undo: asa config revert ${id} (restores the previous map and ini).`);
      if (st.running || flags.start) {
        out('A first boot on a new map builds the world, so it can take longer. After READY: asa map status && asa mods verify');
        await startServer(flags);
      } else out('server was stopped — left stopped. `asa start` loads the new map.');
    });
    return;
  }
  throw new Refusal(`unknown map subcommand '${sub}' — map status | map list | map set <map> --yes`, 2);
}

// ── backups ───────────────────────────────────────────────────────────────────
async function cmdBackup(pos, flags) {
  const sub = pos.shift() || 'list';
  if (sub === 'list') {
    const r = hostSh([`${C.hostBackups}:/b:ro`, `${C.hostSaved}/SavedArks:/s:ro`],
      'echo "== Backups/ (weekly asa-saved-*, on-demand asa-ondemand-*) =="; ls -lhte /b 2>/dev/null | grep -E "tar.gz$" | head -20 || true; echo; echo "== game rolling saves (SavedArks) =="; find /s -name "*.ark" -exec ls -lhte {} + 2>/dev/null | sort -k10 | tail -12 || true');
    out(r.stdout.replace(/\/[bs]\//g, ''));
    out('Weekly copies run Sunday 05:20 (keep 8). On-demand copies keep the newest 5. Restoring is owner-only.');
    return;
  }
  if (sub === 'create') {
    await withLock(async () => {
      const st = state();
      if (st.running) {
        await rcon('SaveWorld', 60000).then(() => out('world saved (SaveWorld)')).catch((e) => out(`SaveWorld failed (${e.message}) — copying the last autosave (every 5 min)`));
        await sleep(3000);
      }
      const name = `asa-ondemand-${stamp()}${flags.full ? '-full' : ''}.tar.gz`;
      // Lean by default: current .ark, player/tribe files and config. --full adds the
      // game's own timestamped rolling saves (much bigger). Config is copied with
      // password lines blanked so the archive is safe to hand to players.
      const rolling = flags.full ? '' : "! -name '*_[0-9][0-9].[0-9][0-9].[0-9][0-9][0-9][0-9]_*.ark'";
      // /w/SavedArks is the live save dir (read-only bind); /w/Config is a small redacted
      // copy made inside the throwaway container, so one tar covers both without copying
      // hundreds of MB of world data anywhere first.
      const script = `set -e
        mkdir -p /w/Config && cp -r /cfgsrc/. /w/Config/
        find /w/Config -name '*.ini' -exec sed -i -E 's/^([^=]*[Pp]assword[^=]*)=.*/\\1=/' {} +
        cd /w && { find SavedArks -type f ${rolling}; find Config -type f; } > /tmp/list
        tar -C /w -czf /dst/.${name}.partial -T /tmp/list
        mv -f /dst/.${name}.partial /dst/${name}
        chown ${C.uid}:${C.gid} /dst/${name}
        cd /dst && ls -1t asa-ondemand-*.tar.gz | tail -n +$((${C.keepOnDemand} + 1)) | xargs -r rm -f --
        wc -c < /dst/${name}`;
      out(`creating ${name} …`);
      const r = hostSh([`${C.hostSaved}/SavedArks:/w/SavedArks:ro`, `${C.hostSaved}/Config:/cfgsrc:ro`, `${C.hostBackups}:/dst`], script, { timeout: 30 * 60 * 1000 });
      const bytes = Number(r.stdout.trim().split('\n').pop());
      const mb = bytes / 1048576;
      audit('backup create', { by: flags.by, file: name, bytes });
      out(`wrote Backups/${name} (${mb.toFixed(1)} MB). Hot copy of a running server — fine for safety, cleanest right after a restart.`);
      if (mb <= C.discordMaxMB) copyToOutbox(name); else out(`TOO LARGE to attach (limit ${C.discordMaxMB} MB). It is kept on Tower in Backups/; say so — do not try to upload it. Offer \`config export\` for the ini files.`);
    });
    return;
  }
  if (sub === 'fetch') {
    const name = pos[0];
    if (!/^asa-ondemand-[0-9TZ]+(-full)?\.tar\.gz$/.test(name || '')) throw new Refusal('fetch only takes an asa-ondemand-*.tar.gz name from `backup list` (weekly archives carry unredacted config and stay on Tower)', 2);
    const r = hostSh([`${C.hostBackups}:/b:ro`], `[ -f /b/${name} ] && wc -c < /b/${name} || echo missing`);
    if (r.stdout.trim() === 'missing') throw new Refusal(`${name} not found`, 2);
    const mb = Number(r.stdout.trim()) / 1048576;
    if (mb > C.discordMaxMB) throw new Refusal(`${name} is ${mb.toFixed(1)} MB — over the ${C.discordMaxMB} MB Discord limit. It stays on Tower.`);
    copyToOutbox(name);
    return;
  }
  throw new Refusal(`unknown backup subcommand '${sub}'`, 2);
}
function copyToOutbox(name) {
  cleanOutbox();
  hostSh([`${C.hostBackups}:/b:ro`, `${HOST_OUTBOX}:/o`], `cp /b/${name} /o/${name}`);
  attachHint(name);
}

// ── status / logs / update / news ─────────────────────────────────────────────
function installedBuild() {
  const t = hostRead(`${C.hostServer}/steamapps`, `appmanifest_${C.gameApp}.acf`) || '';
  return { build: (/"buildid"\s+"(\d+)"/.exec(t) || [])[1], updated: Number((/"LastUpdated"\s+"(\d+)"/.exec(t) || [])[1]) };
}
function updateStatus() {
  const t = (() => { try { return hostRead(C.hostServer, UPDATE_STATUS); } catch { return null; } })() || '';
  const o = {}; for (const l of t.split('\n')) { const i = l.indexOf('='); if (i > 0) o[l.slice(0, i)] = l.slice(i + 1).trim(); }
  return o;
}
async function latestBuild() {
  const r = await fetch(`https://api.steamcmd.net/v1/info/${C.gameApp}`, { signal: AbortSignal.timeout(15000) });
  const j = await r.json();
  const pub = j?.data?.[C.gameApp]?.depots?.branches?.public;
  return { build: pub?.buildid, updated: Number(pub?.timeupdated) };
}
const fmtTs = (s) => (s ? new Date(s * 1000).toISOString().replace('T', ' ').slice(0, 16) + 'Z' : '?');

function dockerLogs(n) {
  const r = docker(['logs', '--tail', String(n), C.container], { allowFail: true });
  return redact((r.stdout + r.stderr).replace(/\r/g, ''));
}

async function cmdStatus() {
  const st = state(); const env = containerEnv();
  const map = runningMap() || env.MAP || '?';
  out(`server: ${env.SERVER_NAME || '?'} · map ${MAPS[map]?.name ? `${MAPS[map].name} (${map})` : map} · join ${C.join}`);
  out(`container: ${st.status}${st.running ? ` since ${st.startedAt.slice(0, 19)}Z` : ''}`);
  if (st.running) {
    const s = docker(['stats', '--no-stream', '--format', '{{.CPUPerc}} cpu · {{.MemUsage}}', C.container], { allowFail: true });
    out(`usage: ${s.stdout.trim()}`);
    const logs = docker(['logs', '--since', st.startedAt, C.container], { allowFail: true });
    const all = logs.stdout + logs.stderr;
    const ready = /advertising for join/.test(all);
    const kills = crashesSince(new Date(Date.now() - 30 * 60000).toISOString());
    out(`state: ${ready ? 'READY — advertising for join'
      : kills.length >= 2 ? `CRASH LOOP — game process died ${kills.length}x in 30 min (${kills[kills.length - 1]})`
      : /---Update Server---|Update state|Downloading/.test(all) && !/---Start Server---/.test(all) ? 'BOOTING — SteamCMD update' : 'BOOTING — loading mods/world'}`);
    if (kills.length >= 2) out(crashReport(kills, 0, st.memLimit));
    else if (kills.length) out(`note: the game process died once in the last 30 min: ${kills[0]}`);
    out(`container restarts (lifetime): ${st.restartCount}${st.memLimit ? ` · memory cap ${gib(st.memLimit)}` : ''}`);
    // RCON only answers once the world is up; asking earlier hangs for the timeout and
    // pushes this quick command into the background (spurious wakes on 2026-12-02).
    if (ready) {
      const p = await players();
      out(`players: ${p.ok ? `${p.count}${p.count ? ` — ${p.names.join(', ')}` : ''}` : `unknown (${p.error})`}`);
    } else out('players: none can join until READY');
  } else if (st.restarting) out('state: RESTARTING — Docker is restarting it after the game process exited; run status again in a minute');
  const ib = installedBuild();
  out(`build: ${ib.build || '?'} (installed ${fmtTs(ib.updated)})`);
  const cur = readMods(); const eff = effectiveMods();
  out(`mods: ${cur.ids.length}${eff && eff.join(',') !== cur.ids.join(',') ? ' — PENDING RESTART (list changed since start)' : ''}`);
  const lo = parseLaunch(hostRead(C.hostConfig, LAUNCH_FILE)); const ev = lo.find((o) => o.name === 'ActiveEvent');
  out(`event: ${ev ? ev.value : 'none'}${lo.length ? ` · launch options: ${lo.map(fmtOpt).join(' ')}` : ''}`);
  const rr = recentRestarts().length;
  if (rr) out(`restarts in last ${C.restartWindowMin} min: ${rr}/${C.restartMaxInWindow}`);
  const us = updateStatus();
  if (us.result && us.result !== 'ok') out(`last start's game update: ${us.result} (${us.at || '?'})`);
  const lim = readJson(LIMITS, null);
  if (lim) out(`memory cap chosen by ${lim.by}: ${lim.memoryGiB} GiB (${lim.reason})`);
  const wd = readJson(WATCHDOG, null);
  if (wd?.lastRun) out(`watchdog: last check ${wd.lastRun}${wd.lastAction ? ` · last action: ${wd.lastAction}` : ''}`);
}

function doRestart(flags, reason) {
  return withLock(async () => {
    guardRestart(flags);
    audit('restart', { by: flags.by, reason });
    if (state().running) await stopServer({ warn: flags.warn ?? 30, reason });
    return startServer(flags);
  });
}

async function cmdWaitReady(pos) {
  // Crashes from the last 30 min count, so a wait started mid-loop still sees it.
  await waitForReady(Math.min(Number(pos[0]) || 600, 1800), new Date(Date.now() - 30 * 60000).toISOString());
}

async function cmdUpdate(pos, flags) {
  const sub = pos[0] || 'check';
  if (sub === 'apply') {
    const ib0 = installedBuild(); let lb0 = {};
    try { lb0 = await latestBuild(); } catch (e) { out(`could not reach api.steamcmd.net: ${e.message} — restarting anyway (SteamCMD checks for itself)`); }
    if (ib0.build && lb0.build && ib0.build === lb0.build && !flags.force) { out(`UP TO DATE already (build ${ib0.build}). Nothing to do. Mods: \`mods updates\`.`); return; }
    const r = await doRestart(flags, `game update ${ib0.build || '?'} → ${lb0.build || 'latest'}`);
    const ib1 = installedBuild();
    if (lb0.build && ib1.build === lb0.build) out(`${ib0.build === ib1.build ? `ON LATEST: build ${ib1.build} (restarted; mods refreshed)` : `UPDATED: build ${ib0.build} → ${ib1.build}`}${r === 'ready' ? ', server READY' : ` — but the server is not ready (${r})`}.`);
    else { out(`NOT UPDATED: still on build ${ib1.build || '?'} (latest ${lb0.build || '?'}). Wrapper result: ${JSON.stringify(updateStatus())}. Do not keep restarting; report it — Patrick needs to look.`); process.exitCode = 6; }
    return;
  }
  if (sub !== 'check') throw new Refusal('usage: update check | update apply [--warn 60]', 2);
  const ib = installedBuild();
  let lb = {};
  try { lb = await latestBuild(); } catch (e) { out(`could not reach api.steamcmd.net: ${e.message}`); }
  out(`installed build: ${ib.build || '?'} (${fmtTs(ib.updated)})`);
  out(`latest public build: ${lb.build || '?'} (${fmtTs(lb.updated)})`);
  if (ib.build && lb.build) out(ib.build === lb.build ? 'UP TO DATE' : 'UPDATE AVAILABLE — `update apply` installs it (restart + verify). Mods also update on every start.');
  const us = updateStatus();
  if (us.result) out(`last start's update step: ${us.result}${us.at ? ` at ${us.at}` : ''}${us.result === 'repaired' ? ' (SteamCMD manifest was reset automatically — normal after Steam refuses an old manifest)' : ''}`);
}

async function cmdNews(pos) {
  const n = Math.min(Number(pos[0]) || 3, 8);
  const r = await fetch(`https://api.steampowered.com/ISteamNews/GetNewsForApp/v0002/?appid=${C.newsApp}&count=${n}&maxlength=1500&format=json`, { signal: AbortSignal.timeout(15000) });
  const items = (await r.json())?.appnews?.newsitems || [];
  for (const it of items) {
    out(`TITLE: ${it.title}\nDATE: ${fmtTs(it.date)}\nURL: ${it.url}\nBODY: ${String(it.contents || '').replace(/\[\/?[^\]]+\]/g, '').replace(/\s+/g, ' ').slice(0, 1200)}\n`);
  }
}

// Any ASA admin console command can go over RCON. Three tiers:
//   SAFE     — read-only or harmless; runs straight away.
//   anything else — changes the game for someone (items, XP, bans, kills, wipes, time
//              scale…): CONFIRM FIRST (exit 3) until the requester agrees, then --yes.
//              Destructive ones save the world first so the rolling saves hold the
//              state from just before.
//   BLOCKED  — shuts the server down or wipes the whole map; stop/restart go through
//              asa so the save, guard and wait happen; a whole-map wipe is Patrick's.
const RCON_SAFE = /^(ListPlayers|SaveWorld|Broadcast|ServerChat|ServerChatTo|ServerChatToPlayer|GetChat|GetGameLog|SetMessageOfTheDay|ShowMessageOfTheDay|GetTribeIdPlayerList|SetTimeOfDay|KickPlayer|AllowPlayerToJoinNoCheck|DisallowPlayerToJoinNoCheck|ListAllPlayers)\b/i;
const RCON_BLOCKED = /^(DoExit|Exit|Quit|DestroyAll|DestroyAllStructures|Wipe\w*|EnableCheats|SetCheatPlayer|ExecSetSleeping)\b/i;
const RCON_DESTRUCTIVE = /^(Destroy\w*|Kill\w*|BanPlayer|ClearPlayerInventory|ForcePlayerToJoinTribe|RemovePlayerFromTribe|RenamePlayer|RenameTribe)\b/i;
async function cmdRcon(pos, flags) {
  const command = pos.join(' ').trim().replace(/^(admincheat|cheat)\s+/i, '');
  if (!command || /[\r\n]/.test(command)) throw new Refusal('usage: rcon <console command> [args]   e.g. rcon ListPlayers', 2);
  if (RCON_BLOCKED.test(command)) throw new Refusal(`REFUSED — '${command.split(/\s/)[0]}' ${/^(DoExit|Exit|Quit)/i.test(command) ? 'stops the server: use asa stop/restart (they save, guard and wait)' : 'wipes the whole map or hands out cheats permanently — owner only (Patrick)'}.`);
  if (!RCON_SAFE.test(command) && !flags.yes) {
    throw new Refusal(`CONFIRM FIRST — '${command.split(/\s/)[0]}' changes the game for players${RCON_DESTRUCTIVE.test(command) ? ' and cannot be undone except by restoring a save' : ''}. Tell the requester exactly what it will do (who/what it affects), get a clear yes, then re-run with --yes.`, 3);
  }
  if (RCON_DESTRUCTIVE.test(command)) await rcon('SaveWorld', 60000).then(() => out('world saved first (SaveWorld)')).catch(() => {});
  const res = await rcon(command, 60000);
  audit('rcon', { by: flags.by, reason: flags.reason, command: command.slice(0, 200) });
  out(redact(res || '(no output — most admin commands answer nothing on success)'));
}

// ── watchdog ──────────────────────────────────────────────────────────────────
// Run every 5 min by the Tower User Script ark-ascended-watchdog. No model call when
// the server is healthy. It fixes what is mechanical and safe (memory on an OOM crash
// loop, game and mod updates while nobody is on) and wakes the agent in its Discord
// channel for anything that needs judgement or a report. Each incident wakes it once.
function wdLog(line) {
  fs.mkdirSync(STATE, { recursive: true });
  fs.appendFileSync(WATCHDOG_LOG, `${new Date().toISOString()} ${line}\n`);
  try { const l = fs.readFileSync(WATCHDOG_LOG, 'utf8').split('\n'); if (l.length > 600) fs.writeFileSync(WATCHDOG_LOG, l.slice(-400).join('\n')); } catch { /* ignore */ }
}
function wakeAgent(text, { dry } = {}) {
  const msg = `[WATCHDOG — automatic check, not a player] ${text}\n\nTell the channel what happened in plain words (one short message). If something is still wrong, do what AGENTS.md → "Watchdog wakes" says. Never answer NO_REPLY to this.`;
  if (dry) { out(`(dry run) would wake the agent: ${text}`); return; }
  const p = spawnAsync('openclaw', ['agent', '--agent', 'ark-ascended', '--session-key', C.agentSession, '--message', msg,
    '--deliver', '--reply-channel', 'discord', '--reply-account', 'ark-ascended', '--reply-to', `channel:${C.discordChannel}`],
  { detached: true, stdio: 'ignore' });
  p.unref();
  wdLog(`woke agent: ${text.slice(0, 300)}`);
}
function lockHeld() {
  try { return Date.now() - fs.statSync(LOCK).mtimeMs < 25 * 60 * 1000; } catch { return false; }
}
async function cmdWatchdog(flags) {
  const dry = !!flags['dry-run'];
  const wd = readJson(WATCHDOG, { notified: {} });
  wd.notified ||= {};
  const now = Date.now();
  const once = (key, ttlMin, text) => {
    const last = wd.notified[key];
    if (last && now - Date.parse(last) < ttlMin * 60000) return false;
    wd.notified[key] = new Date().toISOString();
    wakeAgent(text, { dry });
    return true;
  };
  const act = (a) => { wd.lastAction = `${new Date().toISOString()} ${a}`; wdLog(a); out(a); };
  const save = () => { wd.lastRun = new Date().toISOString(); if (!dry) writeJson(WATCHDOG, wd); };

  if (lockHeld()) { out('a change is in progress (lock held) — skipping this check'); return save(); }
  const st = state();
  if (!st.running && !st.restarting) {
    // Docker restarts a crashed container itself (unless-stopped), so "exited" means someone
    // stopped it on purpose (asa stop, or Patrick). Leave it alone; say so once.
    out(`container is ${st.status} — stopped on purpose; leaving it`);
    return save();
  }
  // Only kills after the last memory change count, so one raise is judged on its own.
  const since = Math.max(now - 30 * 60000, Date.parse(wd.memRaisedAt || 0) || 0);
  const kills = crashesSince(new Date(since).toISOString());
  const restartsDelta = st.restartCount - (wd.restartCount ?? st.restartCount);
  wd.restartCount = st.restartCount;
  const logs = docker(['logs', '--since', st.startedAt, C.container], { allowFail: true });
  const all = logs.stdout + logs.stderr;
  const ready = /advertising for join/.test(all);
  // Joinable and no restart since the last check: earlier kills are history, not a loop.
  if ((kills.length >= 2 || restartsDelta >= 2) && !(ready && restartsDelta <= 0)) {
    const oom = kills.some((l) => /Killed/.test(l));
    const curG = Math.round(st.memLimit / 1024 ** 3);
    if (oom && st.memLimit && curG < C.memMaxGiB) {
      const next = Math.min(C.memMaxGiB, curG + C.memStepGiB);
      if (!dry) { setMemory(next, { by: 'watchdog', reason: `OOM crash loop at ${curG} GiB` }); wd.memRaisedAt = new Date().toISOString(); }
      act(`OOM crash loop (${kills.length} kills in 30 min) — memory cap raised ${curG} → ${next} GiB`);
      once(`oom-${next}`, 120, `The server was crash-looping: the game was killed ${kills.length} times in 30 min for running out of memory at the ${curG} GiB cap. I raised the cap to ${next} GiB (limit ${C.memMaxGiB}); Docker is restarting it. Run \`asa wait-ready 900\` and report whether it came back. If it still dies at ${C.memMaxGiB} GiB, look at \`config history 3\` for a recent mod that could be the cause.`);
    } else {
      act(`crash loop (${kills.length} kills / ${restartsDelta} restarts) — needs the agent${oom ? ` (OOM at the ${curG} GiB ceiling)` : ''}`);
      once('crashloop', 120, `The server is in a crash loop: the game process died ${kills.length} times in 30 min${oom ? ` (out of memory, already at the ${C.memMaxGiB} GiB ceiling)` : ''}. Last line: ${kills[kills.length - 1] || 'n/a'}. Look at \`config history 3\` and \`logs 200 'error|fatal|crash'\`; if a recent mod or setting change lines up, revert it (config revert <id>) — that is allowed without asking because the server is down anyway. Otherwise tell the channel it is down and that Patrick needs to look.`);
    }
    return save();
  }
  if (!ready) {
    if (/sleep mode/i.test(all)) {
      act('image is in sleep mode');
      once(`sleep-${st.startedAt}`, 24 * 60, `The server container put itself into "sleep mode" and the game is not running. Last lines: ${redact(all.split('\n').slice(-6).join(' | ')).slice(0, 600)}. This is usually host-side (vm.max_map_count, missing exe). Tell the channel the server is down and that Patrick needs to look.`);
    } else if (now - Date.parse(st.startedAt) > C.bootStuckMin * 60000) {
      act(`boot stuck for ${Math.round((now - Date.parse(st.startedAt)) / 60000)} min`);
      once(`stuck-${st.startedAt}`, 24 * 60, `The server has been starting for over ${C.bootStuckMin} minutes without becoming joinable (no crash seen). Check \`status\` and \`logs 80\`, tell the channel what you see. One restart is allowed if the log shows it is hung (no new lines for 10+ min).`);
    } else out('booting — not ready yet, within normal time');
    return save();
  }
  // Healthy and joinable from here on.
  let lb = {};
  try { lb = await latestBuild(); } catch { /* steamcmd.net down — skip the update check */ }
  const ib = installedBuild();
  const gameBehind = ib.build && lb.build && ib.build !== lb.build;
  let modsBehind = [];
  if (!wd.modCheck || now - Date.parse(wd.modCheck) > C.modCheckEveryMin * 60000) {
    const u = await modUpdates().catch(() => ({ rows: [] }));
    modsBehind = (u.rows || []).filter((m) => m.newer);
    wd.modCheck = new Date().toISOString(); wd.modsBehind = modsBehind.map((m) => `${m.id} ${m.name}`);
  } else modsBehind = (wd.modsBehind || []).map((x) => ({ id: x.split(' ')[0], name: x.split(' ').slice(1).join(' ') }));
  if (!gameBehind && !modsBehind.length) { out(`healthy · build ${ib.build} up to date · mods up to date`); return save(); }

  const what = [gameBehind ? `game build ${ib.build} → ${lb.build}` : null, modsBehind.length ? `${modsBehind.length} mod update(s): ${modsBehind.map((m) => m.name || m.id).join(', ')}` : null].filter(Boolean).join(' and ');
  if (gameBehind && wd.failedTarget === lb.build && now - Date.parse(wd.failedAt) < 6 * 3600000) { out(`update to ${lb.build} failed recently — not retrying until ${new Date(Date.parse(wd.failedAt) + 6 * 3600000).toISOString()}`); return save(); }
  const p = await players();
  if (!p.ok || p.count > 0) {
    out(`update waiting for an empty server: ${what} (players: ${p.ok ? p.count : 'unknown'})`);
    if (gameBehind) once(`update-wait-${lb.build}`, 24 * 60, `A game update is out (${what}). ${p.count || 'Some'} player(s) are on, so I am waiting; I will install it automatically the next time the server is empty. Tell the channel, and that players can say "update now" if they want it sooner (\`update apply\`). Players on the new game version may not be able to join until then.`);
    return save();
  }
  if (recentRestarts().length >= C.restartMaxInWindow) { out('restart window full — update later'); return save(); }
  if (dry) { out(`(dry run) would restart to install ${what}`); return save(); }
  act(`nobody online — restarting to install ${what}`);
  save();
  let r;
  try { r = await doRestart({ by: 'watchdog', reason: `auto-update: ${what}`, warn: 0 }, `auto-update: ${what}`); }
  catch (e) { act(`auto-update restart refused: ${e.message}`); return save(); }
  const ib2 = installedBuild();
  const ok = r === 'ready' && (!gameBehind || ib2.build === lb.build);
  if (!ok && gameBehind && ib2.build !== lb.build) { wd.failedTarget = lb.build; wd.failedAt = new Date().toISOString(); }
  wd.modCheck = null;
  act(`auto-update finished: ${r}, build ${ib2.build}`);
  wakeAgent(ok
    ? `Nobody was online, so I installed ${what} and restarted. The server is back up on build ${ib2.build}. Run \`mods verify\`, then post one short "updated and back up" message.`
    : `I tried to install ${what} while nobody was online. Result: ${r}; installed build is now ${ib2.build} (wanted ${lb.build || 'n/a'}). Check \`status\` and \`update check\`, tell the channel, and follow AGENTS.md → "Watchdog wakes".`);
  return save();
}

// ── main ──────────────────────────────────────────────────────────────────────
const HELP = `asa — ARK: Survival Ascended server "blockbuster" (container ${C.container})

READ
  status                              state, players, build, mods, memory
  logs [lines] [regex]                container log tail, optional case-insensitive filter
  players                             who is online, with EOS ids (for kick/ban/give)
  config show [file] [section]        current ini, passwords redacted
  config get <key>                    current value, searched in every section of both ini files
  config get <file> <section> <key>   current value in one section
  config history [n]                  every change with who/why and a snapshot id
  config describe <key or word>       what a setting does, its file/section/type/default, ASA support;
                                      a plain word ("steal", "imprint") also searches the descriptions
  config check                        lint the live ini files against the wiki settings list
  mods list | mods verify             load order, names, loaded/error status from the server log
  event [status|list]                 seasonal event configured vs running
  launch list                         player-changeable launch options and what the server runs with
  map [status|list]                   map configured vs running; every map, its world on disk, DLC notes
  mods search <words>                 find ASA mods on CurseForge (needs the API key)
  mods lookup <id> | mods info <id>   validate an id: real ASA mod, deps; info adds the description (mod settings)
  backup list
  update check                        installed vs latest Steam build, and the last start's update result
  mods updates                        installed mod files vs the newest on CurseForge
  limits                              memory cap and usage
  news [n]                            Steam patch notes
  wait-ready [seconds]                block until READY, a crash loop (exit 6) or the limit; restart already waits

CHANGE (all take --by "<discord name>" --reason "<why>"; config/restart take --warn <sec>)
  config set   <file> <section> KEY=VALUE [KEY=VALUE…] [--dry-run]   stops, edits, starts
  config add   <file> <section> KEY=VALUE              append a repeated line (e.g. ConfigOverrideItemMaxQuantity)
  config unset <file> <section> KEY [KEY…]             back to the game default
  config revert <snapshot-id>                           restore ini files, mod list, launch options and map from history
  config export                                         redacted ini + mods.txt (+ zip) into outbox/ for Discord
  mods add <id>[,<id>…] [--first|--after <id>] [--name "…"]   then restart
  mods remove <id>[,<id>…] --yes                         destructive for that mod's content; back up first
  mods order <id,id,…>                                   same ids, new load order; then restart
  event <vday|Summer|Easter|FearEvolved|TurkeyTrial|WinterWonderland|birthday|PAX|off> [--colors]   then restart
  launch set -Name[=value] | launch unset -Name         allowlisted launch options (e.g. -WinLiveMaxPlayers=25); then restart
  map set <map> --yes                                    save, stop, switch map, start (island, center, scorched, aberration, extinction, ragnarok,
                                                         valguero, genesis, astraeos, lostcolony, clubark); each map keeps its
                                                         own world. Mod map: map set <MapId> --mod-map <modId> --yes (sets ActiveMapMod)
  backup create [--full]                                 world + redacted config to Backups/; attachable if ≤ ${C.discordMaxMB} MB
  backup fetch <asa-ondemand-….tar.gz>                   copy an on-demand backup into outbox/ if it fits
  restart [--warn 60] [--no-wait]                        save, stop, start, then WAIT until READY or a crash loop (also installs updates)
  stop | start
  update apply [--warn 60]                               restart to install a game update, then verify the build
  limits memory <GiB>                                    memory cap ${C.memMinGiB}–${C.memMaxGiB} GiB, live, kept across restarts
  rcon <any admin console command>                       safe ones run; anything that changes the game for players
                                                         needs --yes after the requester agrees; DoExit/DestroyAll/cheat grants are refused
  watchdog [--dry-run]                                   (run by Tower every 5 min) health, OOM, updates; wakes you when needed

VALIDATION (config set/add and mods add refuse mistakes before anything changes)
  settings: key must exist in that file+section on ark.wiki.gg, be used by ASA, and match its type;
            multipliers ≥50x or ≤1/50 of default need --yes after the requester agrees
  --mod-setting   allow a key in a mod's own ini section (check \`mods info <id>\` for the exact names)
  --unverified    write a key the wiki does not list / mod the API could not confirm — say so in chat

files: game = Game.ini, gus = GameUserSettings.ini
sections: ServerSettings, SessionSettings, MessageOfTheDay, GameSession (=/Script/Engine.GameSession),
          GameMode (=/Script/ShooterGame.ShooterGameMode)
exit codes: 0 ok · 2 usage · 3 needs --yes · 4 refused (guard/protected/busy) · 5 docker/host error · 6 server failed to come up`;

async function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const cmd = pos.shift() || 'help';
  switch (cmd) {
    case 'help': case '-h': case '--help': out(HELP); return;
    case 'status': return cmdStatus();
    case 'players': {
      const p = await players();
      if (!p.ok) { out(`unknown — ${p.error}`); return; }
      out(`${p.count} online`);
      for (const r of p.rows) out(`  ${r.name}${r.id ? `  (EOS id ${r.id} — use it for KickPlayer/BanPlayer/GiveItemToPlayer…)` : ''}`);
      return;
    }
    case 'logs': {
      const n = Math.min(Number(pos[0]) || 100, 2000);
      let text = dockerLogs(pos[1] ? 5000 : n);
      if (pos[1]) {
        let re; try { re = new RegExp(pos.slice(1).join(' '), 'i'); } catch { throw new Refusal('bad regex', 2); }
        const hits = text.split('\n').filter((l) => re.test(l)).slice(-n);
        text = hits.length ? hits.join('\n') : `(no lines matched /${pos.slice(1).join(' ')}/ in the last 5000 — that is a normal answer, not a failure)`;
      }
      out(text); return;
    }
    case 'config': return cmdConfig(pos, flags);
    case 'mods': return cmdMods(pos, flags);
    case 'backup': return cmdBackup(pos, flags);
    case 'update': return cmdUpdate(pos, flags);
    case 'news': return cmdNews(pos);
    case 'wait-ready': return cmdWaitReady(pos);
    case 'rcon': return cmdRcon(pos, flags);
    case 'event': return cmdEvent(pos, flags);
    case 'launch': return cmdLaunch(pos, flags);
    case 'map': return cmdMap(pos, flags);
    case 'catalog':
      if (pos[0] === 'build') return catalogBuild();
      { const c = catalog(); out(c ? `${c.entries.length} settings from ${c.source} (fetched ${c.revisionFetched})` : 'catalog missing'); return; }
    case 'restart': return doRestart(flags, flags.reason || 'restart');
    case 'limits': return cmdLimits(pos, flags);
    case 'watchdog': return cmdWatchdog(flags);
    case 'stop':
      return withLock(async () => { audit('stop', { by: flags.by, reason: flags.reason }); await stopServer({ warn: flags.warn ?? 30, reason: flags.reason || 'stopping' }); out('stopped. Start with: asa start'); });
    case 'start':
      return withLock(async () => {
        if (state().running) { out('already running'); return; }
        guardRestart(flags); audit('start', { by: flags.by, reason: flags.reason }); await startServer(flags);
      });
    default: throw new Refusal(`unknown command '${cmd}' — run: asa help`, 2);
  }
}

main().catch((e) => {
  console.error(e instanceof Refusal ? e.message : `ERROR: ${redact(e.stack || e.message)}`);
  process.exit(e.code && Number.isInteger(e.code) ? e.code : 1);
});
