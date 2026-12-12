/**
 * Two-step confirmation for destructive calls.
 *
 * The workspace rule was "show the preview, ask, and only in a LATER turn, after
 * the user's yes, run it with --yes". The shell scripts could only ask the model
 * to behave; this gate enforces it. A preview records what would happen, keyed
 * by session and the action's target (the caller picks the key: app + id for a
 * library removal, command + ids for an NZBGet edit). A confirmed call is
 * accepted only when a matching preview exists, it came from an earlier agent
 * run (turn) of the same session, and it is less than PREVIEW_TTL_MS old. Each
 * preview can be used once.
 */

export const PREVIEW_TTL_MS = 30 * 60 * 1000;

export type RunContext = { sessionKey?: string; runId?: string };

type Pending = { runId: string; at: number };

export class ConfirmGate {
  private pending = new Map<string, Pending>();

  constructor(private readonly now: () => number = Date.now) {}

  private key(ctx: RunContext, action: string): string | null {
    if (!ctx.sessionKey) return null;
    return `${ctx.sessionKey}\u0000${action}`;
  }

  private prune(): void {
    const cutoff = this.now() - PREVIEW_TTL_MS;
    for (const [k, v] of this.pending) if (v.at < cutoff) this.pending.delete(k);
  }

  /** Record a preview. Returns false when the run has no session/run identity. */
  recordPreview(ctx: RunContext, action: string): boolean {
    this.prune();
    const key = this.key(ctx, action);
    if (!key || !ctx.runId) return false;
    this.pending.set(key, { runId: ctx.runId, at: this.now() });
    return true;
  }

  /** null when the confirmed call may proceed, otherwise the reason it may not. */
  checkConfirm(ctx: RunContext, action: string): string | null {
    this.prune();
    const key = this.key(ctx, action);
    if (!key || !ctx.runId) {
      return "this call has no session or run id, so a later-turn confirmation cannot be verified";
    }
    const p = this.pending.get(key);
    if (!p) {
      return "no matching preview in this session (or it expired after 30 minutes). Run the preview first, show it, and ask";
    }
    if (p.runId === ctx.runId) {
      return "the preview was made in this same turn. Show it to the user and wait for their yes; confirm only in a later turn";
    }
    return null;
  }

  /** Consume the preview once the confirmed action has been sent. */
  consume(ctx: RunContext, action: string): void {
    const key = this.key(ctx, action);
    if (key) this.pending.delete(key);
  }
}
