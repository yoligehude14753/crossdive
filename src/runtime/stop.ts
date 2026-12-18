/**
 * CrossDive runtime: global emergency stop + tiny loop guard.
 *
 * Design rule (plan §1): no heavy safety engine. Two primitives only —
 *   1. EmergencyStop  — Esc×2 (or Ctrl+C) aborts everything at once.
 *   2. LoopGuard      — a local model repeating the same action 3x halts.
 */

export type StopReason = "esc_double_tap" | "sigint" | "loop_guard" | "max_steps" | "manual";

export class EmergencyStop {
  private aborted = false;
  private reason = "";
  private listeners: Array<(reason: string) => void> = [];

  trigger(reason: string = "manual"): void {
    if (this.aborted) return;
    this.aborted = true;
    this.reason = reason;
    for (const fn of [...this.listeners]) {
      try {
        fn(reason);
      } catch {
        /* listener errors must never break the stop path */
      }
    }
  }

  reset(): void {
    this.aborted = false;
    this.reason = "";
  }

  get isAborted(): boolean {
    return this.aborted;
  }

  get abortReason(): string {
    return this.reason;
  }

  onAbort(fn: (reason: string) => void): () => void {
    this.listeners.push(fn);
    return () => {
      this.listeners = this.listeners.filter((x) => x !== fn);
    };
  }
}

export class LoopGuard {
  private readonly history: string[] = [];
  private readonly maxRepeats: number;

  constructor(maxRepeats = 3) {
    this.maxRepeats = Math.max(2, maxRepeats);
  }

  record(signature: string): { tripped: boolean; count: number } {
    this.history.push(signature);
    if (this.history.length > 20) this.history.shift();
    let trailing = 0;
    for (let i = this.history.length - 1; i >= 0; i--) {
      if (this.history[i] === signature) trailing++;
      else break;
    }
    return { tripped: trailing >= this.maxRepeats, count: trailing };
  }

  reset(): void {
    this.history.length = 0;
  }
}

/** Process-wide singleton used by CLI, MCP server and the Strata loop. */
export const globalStop = new EmergencyStop();
