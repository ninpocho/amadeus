import { failureReason } from '../failure.js';
import { hasCode, isRecord } from '../record.js';
import { logEvent } from '../log.js';
import type { ActiveTurn } from './active-turn.js';
import type { SessionFrame } from './events.js';

export type RecoveryState = 'idle' | 'waiting' | 'blocked' | 'cleanup_failed';

const RECOVERY_TIMEOUT_MS = 30_000;
const CLEANUP_RETRY_MS = 5_000;

export class TurnRecovery {
  state: RecoveryState = 'waiting';
  private turn?: ActiveTurn['turn'];
  private openTurn?: ActiveTurn['turn'];
  private verified?: 'turn_ended' | 'session_missing';
  private checking = false;
  private lastCheckFailure?: string;
  private readonly deadline: ReturnType<typeof setTimeout>;

  constructor(readonly record: ActiveTurn, private readonly clear: () => Promise<void>,
    private readonly changed: (state: RecoveryState) => void) {
    this.turn = record.turn;
    this.deadline = setTimeout(() => {
      logEvent('warn', 'turn_recovery_blocked', 'verify_turn', 'timeout');
      this.state = 'blocked';
      this.changed(this.state);
    }, RECOVERY_TIMEOUT_MS);
    logEvent('info', 'turn_recovery_started', 'verify_turn');
  }

  get acceptsInput(): boolean {
    return this.verified === undefined;
  }

  observe(frame: SessionFrame): void {
    if (this.verified || frame.sessionId !== this.record.sessionId) return;
    if (frame.type === 'session/snapshot') this.openTurn = undefined;
    for (const event of frame.type === 'session/snapshot' ? frame.records : [frame.event]) {
      const {turn: value, requestId, source} = event.data;
      const turn = typeof value === 'number' || typeof value === 'string' ? value : undefined;
      if (event.type === 'turn/start') this.openTurn = turn;
      if (event.type === 'turn/end' && this.openTurn === turn) this.openTurn = undefined;
      if (event.type === 'user/message' && isRecord(source) && source.kind === 'user' &&
          source.rpcId === this.record.requestId) this.turn ??= turn ?? this.openTurn;
      if (requestId !== undefined && requestId !== this.record.requestId) continue;
      if (requestId === this.record.requestId) this.turn ??= turn;
      if (event.type === 'turn/end' && turn !== undefined && turn === this.turn) {
        this.complete('turn_ended');
        return;
      }
    }
  }

  sessionMissing(sessionId: string): void {
    if (sessionId === this.record.sessionId) this.complete('session_missing');
  }

  async verifySession(confirm: (sessionId: string) => Promise<void>): Promise<void> {
    if (this.verified || this.checking) return;
    this.checking = true;
    try {
      await confirm(this.record.sessionId);
      this.lastCheckFailure = undefined;
    } catch (error) {
      if (this.verified) return;
      if (hasCode(error, 'session/not-found')) {
        this.sessionMissing(this.record.sessionId);
        return;
      }
      const reason = failureReason(error);
      if (reason !== this.lastCheckFailure) {
        this.lastCheckFailure = reason;
        logEvent('warn', 'turn_recovery_check_failed', 'verify_session', reason);
      }
    } finally {
      this.checking = false;
    }
  }

  private complete(result: 'turn_ended' | 'session_missing'): void {
    if (this.verified) return;
    this.verified = result;
    clearTimeout(this.deadline);
    void this.cleanup();
  }

  private async cleanup(): Promise<void> {
    try {
      await this.clear();
    } catch (error) {
      if (this.state !== 'cleanup_failed') {
        logEvent('error', 'turn_recovery_cleanup_failed', 'clear_active_turn', failureReason(error));
        this.state = 'cleanup_failed';
        this.changed(this.state);
      }
      setTimeout(() => void this.cleanup(), CLEANUP_RETRY_MS);
      return;
    }
    logEvent('info', this.verified === 'session_missing' ? 'turn_recovery_session_missing' : 'turn_recovery_completed',
      'clear_active_turn');
    this.state = 'idle';
    this.changed(this.state);
  }
}
