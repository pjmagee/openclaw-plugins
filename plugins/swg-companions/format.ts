/**
 * Agent-facing text for a companion snapshot. The manager's JSON is the
 * source; this only picks the fields an agent needs to answer "who is up,
 * where, and what are they doing".
 */

export interface CompanionState {
  name?: string;
  fullName?: string | null;
  role?: string;
  profile?: string;
  leader?: string;
  phase?: string;
  lastError?: string | null;
  home?: {
    planet?: string;
    label?: string;
    x?: number;
    y?: number;
    z?: number;
    cellId?: number;
  } | null;
  self?: {
    x?: number;
    y?: number;
    z?: number;
    cellId?: number;
    posture?: string;
  } | null;
  group?: {
    leaderName?: string;
    members?: Array<{ name?: string }>;
  } | null;
  profileStatus?: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asCompanion(value: unknown): CompanionState | null {
  if (!isRecord(value) || typeof value.name !== "string") return null;
  return value as CompanionState;
}

/** online only when the manager phase is online. Everything else is offline, with the phase kept. */
export function presence(phase: string | undefined): string {
  if (phase === "online") return "online";
  if (!phase) return "offline";
  return `offline (${phase})`;
}

export function formatWhere(state: CompanionState): string {
  const self = state.self;
  if (!self || (self.x === undefined && self.y === undefined && self.cellId === undefined && !self.posture)) {
    return "not zoned in";
  }
  const bits: string[] = [];
  if (typeof self.x === "number") bits.push(`x=${trimNumber(self.x)}`);
  if (typeof self.y === "number") bits.push(`y=${trimNumber(self.y)}`);
  if (typeof self.z === "number") bits.push(`z=${trimNumber(self.z)}`);
  if (typeof self.cellId === "number" && self.cellId !== 0) bits.push(`cell ${self.cellId}`);
  if (self.posture) bits.push(`posture ${self.posture}`);
  return bits.join(" ") || "not zoned in";
}

export function formatHome(state: CompanionState): string {
  const home = state.home;
  if (!home) return "none";
  const place = [home.label, home.planet].filter((part): part is string => Boolean(part)).join(", ");
  return place || "set";
}

export function formatGroup(state: CompanionState): string {
  const group = state.group;
  const members = (group?.members ?? [])
    .map((member) => member?.name)
    .filter((name): name is string => Boolean(name));
  if (!group || members.length === 0) return "not in a group";
  const leader = group.leaderName ? `leader ${group.leaderName}` : "leader unknown";
  return `${leader} (${members.join(", ")})`;
}

export function formatDoing(state: CompanionState): string {
  const status = state.profileStatus;
  if (!status || Object.keys(status).length === 0) return "nothing reported";
  return JSON.stringify(status);
}

export function formatCompanion(value: unknown): string {
  const state = asCompanion(value);
  if (!state) return JSON.stringify(value, null, 2);
  const name = state.fullName ? `${state.fullName} (${state.name})` : (state.name ?? "companion");
  const role = state.role ? ` — ${state.role}` : "";
  const lines = [
    `${name}${role} — ${presence(state.phase)}`,
    `  profile: ${state.profile || "unknown"}`,
    `  leader: ${state.leader || "none"}`,
    `  where: ${formatWhere(state)}`,
    `  home: ${formatHome(state)}`,
    `  group: ${formatGroup(state)}`,
    `  doing: ${formatDoing(state)}`,
  ];
  if (state.lastError) lines.push(`  last error: ${state.lastError}`);
  return lines.join("\n");
}

/** Format a manager envelope ({companion} or {companions}) or fall back to JSON. */
export function formatPayload(payload: unknown): string {
  if (isRecord(payload) && Array.isArray(payload.companions)) {
    if (payload.companions.length === 0) return "no companions";
    return payload.companions.map((item) => formatCompanion(item)).join("\n\n");
  }
  if (isRecord(payload) && "companion" in payload) return formatCompanion(payload.companion);
  return JSON.stringify(payload, null, 2);
}

function trimNumber(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  const rounded = Math.round(value * 10) / 10;
  return String(rounded);
}
