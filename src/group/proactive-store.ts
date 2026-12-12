import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { writeAtomicFile } from '../atomic-file.js';
import { logEvent, logFailure } from '../log.js';
import { cosineSimilarity } from '../media/embedding.js';
import { hasCode, validId } from '../record.js';
import { localDayKey } from '../agent/session-binding.js';
import {
  bigramSimilarity,
  buildModelSpace,
  decodeFloat32Base64,
  encodeFloat32Base64,
  prepareMemoryVector,
} from './memory-store.js';

export type ProactiveHookKind = 'callback' | 'lore';

const hookSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['callback', 'lore']),
  targetMemberCode: z.string().optional(),
  targetName: z.string().optional(),
  summary: z.string().trim().min(1),
  notBefore: z.number().finite(),
  expiresAt: z.number().finite(),
  createdAt: z.number().finite(),
});

const initiationRecordSchema = z.object({
  text: z.string().trim().min(1),
  embeddingB64: z.string().optional(),
  modelSpace: z.string().optional(),
  dim: z.number().int().positive().optional(),
  createdAt: z.number().finite(),
});

const pendingOutcomeSchema = z.object({
  hookId: z.string().optional(),
  summary: z.string().trim().min(1),
  initiatedAt: z.number().finite(),
  observeUntil: z.number().finite(),
});

const hooksFileSchema = z.object({
  version: z.literal(1),
  lastGroupMessageAt: z.number().finite().default(0),
  activityTimestamps: z.array(z.number().finite()).max(500).default([]),
  lastInitiatedAt: z.number().finite().default(0),
  dayKey: z.string().default(''),
  dailyCount: z.number().int().nonnegative().default(0),
  silenceBackoffUntil: z.number().finite().default(0),
  pendingOutcome: pendingOutcomeSchema.optional(),
  pendingHooks: z.array(hookSchema).max(24).default([]),
  recentInitiations: z.array(initiationRecordSchema).max(24).default([]),
});

export type ProactiveHook = z.infer<typeof hookSchema>;
export type ProactiveGroupState = z.infer<typeof hooksFileSchema>;

export interface ProactiveHookDraft {
  kind: ProactiveHookKind;
  targetMemberCode?: string;
  targetName?: string;
  summary: string;
  notBefore: number;
  expiresAt: number;
}

export interface ProactiveStoreOptions {
  vectorDim?: number;
  activeWithinMs?: number;
  now?: () => number;
}

export interface ProactiveStore {
  listGroupIds(): Promise<string[]>;
  getState(groupId: string): Promise<ProactiveGroupState>;
  recordGroupActivity(groupId: string, timestamp: number): Promise<void>;
  addHooks(groupId: string, drafts: readonly ProactiveHookDraft[]): Promise<number>;
  removeHook(groupId: string, hookId: string): Promise<boolean>;
  clearSilenceBackoff?(groupId: string): Promise<boolean>;
  isDuplicateInitiation(
    groupId: string,
    candidateText: string,
    candidateVector: readonly number[] | undefined,
    modelSpace: string | undefined,
  ): Promise<boolean>;
  markInitiated(
    groupId: string,
    input: {
      hookId?: string;
      summary: string;
      sentText?: string;
      vector?: readonly number[];
      modelSpace?: string;
      observeWindowMs: number;
      initiatedAt?: number;
      latestActivityAt?: number;
      silent?: boolean;
    },
  ): Promise<void>;
  settleExpiredOutcomeIfDue(groupId: string, backoffMs: number): Promise<boolean>;
  flush(): Promise<void>;
}

const MAX_ACTIVITY_TIMESTAMPS = 500;
const MAX_PENDING_HOOKS = 24;
const MAX_RECENT_INITIATIONS = 24;
const INITIATION_DEDUP_WINDOW_MS = 7 * 86_400_000;

function extractGroupId(conversationIdOrGroup: string): string {
  return conversationIdOrGroup.startsWith('group:')
    ? conversationIdOrGroup.slice('group:'.length)
    : conversationIdOrGroup;
}

function normalizeSummaryKey(value: string): string {
  return value.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

/**
 * Isolated per-group L4 repository (`<stateDir>/chatting/groups/<groupId>/hooks.json`)
 * storing pending hooks, persisted group activity windows, initiation budgets, 48h silence cooldowns,
 * and 7-day initiation deduplication records.
 */
export class JsonProactiveHookStore implements ProactiveStore {
  private readonly cache = new Map<string, ProactiveGroupState>();
  private readonly inflightLoads = new Map<string, Promise<ProactiveGroupState>>();
  private readonly vectorDim: number;
  private readonly activeWithinMs: number;
  private readonly now: () => number;
  private writes = Promise.resolve();

  constructor(
    private readonly stateDir: string,
    options: ProactiveStoreOptions = {},
  ) {
    this.vectorDim = options.vectorDim ?? 512;
    this.activeWithinMs = options.activeWithinMs ?? 48 * 3_600_000;
    this.now = options.now ?? (() => Date.now());
  }

  private fileFor(groupId: string): string {
    return path.join(this.stateDir, 'chatting', 'groups', extractGroupId(groupId), 'hooks.json');
  }

  private defaultState(): ProactiveGroupState {
    return {
      version: 1,
      lastGroupMessageAt: 0,
      activityTimestamps: [],
      lastInitiatedAt: 0,
      dayKey: '',
      dailyCount: 0,
      silenceBackoffUntil: 0,
      pendingHooks: [],
      recentInitiations: [],
    };
  }

  private pruneState(state: ProactiveGroupState, currentNow: number): boolean {
    let dirty = false;
    const activityCutoff = currentNow - this.activeWithinMs;
    const keptActivity = state.activityTimestamps.filter(ts => ts >= activityCutoff);
    if (keptActivity.length !== state.activityTimestamps.length) {
      state.activityTimestamps = keptActivity.slice(-MAX_ACTIVITY_TIMESTAMPS);
      dirty = true;
    }

    const keptHooks = state.pendingHooks.filter(hook => hook.expiresAt > currentNow);
    if (keptHooks.length !== state.pendingHooks.length) {
      state.pendingHooks = keptHooks;
      dirty = true;
    }

    const dedupCutoff = currentNow - INITIATION_DEDUP_WINDOW_MS;
    const keptRecent = state.recentInitiations.filter(item => item.createdAt >= dedupCutoff);
    if (keptRecent.length !== state.recentInitiations.length) {
      state.recentInitiations = keptRecent;
      dirty = true;
    }

    if (state.silenceBackoffUntil > 0 && state.silenceBackoffUntil <= currentNow) {
      state.silenceBackoffUntil = 0;
      dirty = true;
    }
    return dirty;
  }

  private async load(groupId: string): Promise<ProactiveGroupState> {
    const gid = extractGroupId(groupId);
    const existing = this.cache.get(gid);
    if (existing) {
      this.pruneState(existing, this.now());
      return existing;
    }
    const inflight = this.inflightLoads.get(gid);
    if (inflight) return inflight;

    const promise = (async () => {
      let state = this.defaultState();
      try {
        const raw = await readFile(this.fileFor(gid), 'utf8');
        state = hooksFileSchema.parse(JSON.parse(raw.replace(/^\uFEFF/, '')));
      } catch (error) {
        if (!hasCode(error, 'ENOENT')) {
          logFailure('warn', 'group_hooks_read_failed', 'load_group_hooks', error, 'invalid_config');
        }
      }
      this.pruneState(state, this.now());
      this.cache.set(gid, state);
      return state;
    })().finally(() => {
      this.inflightLoads.delete(gid);
    });
    this.inflightLoads.set(gid, promise);
    return promise;
  }

  private persist(groupId: string, state: ProactiveGroupState): Promise<void> {
    const gid = extractGroupId(groupId);
    const snapshot = structuredClone(state);
    const task = this.writes.then(() =>
      writeAtomicFile(this.fileFor(gid), JSON.stringify(snapshot, null, 2) + '\n'),
    );
    this.writes = task.catch(error => {
      logFailure('warn', 'group_hooks_write_failed', 'save_group_hooks', error);
    });
    return task;
  }

  async listGroupIds(): Promise<string[]> {
    const ids = new Set<string>(this.cache.keys());
    try {
      const entries = await readdir(path.join(this.stateDir, 'chatting', 'groups'), {withFileTypes: true});
      for (const entry of entries) {
        if (entry.isDirectory() && validId(entry.name)) {
          ids.add(entry.name);
        }
      }
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) {
        logFailure('warn', 'group_hooks_scan_failed', 'scan_group_hooks', error);
      }
    }
    return [...ids];
  }

  async getState(groupId: string): Promise<ProactiveGroupState> {
    const state = await this.load(groupId);
    return structuredClone(state);
  }

  async recordGroupActivity(groupId: string, timestamp: number): Promise<void> {
    const gid = extractGroupId(groupId);
    const state = await this.load(gid);
    const ts = Number.isFinite(timestamp) ? timestamp : this.now();
    state.lastGroupMessageAt = Math.max(state.lastGroupMessageAt, ts);
    state.activityTimestamps.push(ts);
    if (state.activityTimestamps.length > MAX_ACTIVITY_TIMESTAMPS) {
      state.activityTimestamps.splice(0, state.activityTimestamps.length - MAX_ACTIVITY_TIMESTAMPS);
    }
    if (state.pendingOutcome && ts >= state.pendingOutcome.initiatedAt && ts <= state.pendingOutcome.observeUntil) {
      state.pendingOutcome = undefined;
      logEvent('info', 'group_proactive_engaged', 'settle_proactive_outcome');
    }
    this.pruneState(state, this.now());
    try {
      await this.persist(gid, state);
    } catch (error) {
      this.cache.delete(gid);
      throw error;
    }
  }

  async addHooks(groupId: string, drafts: readonly ProactiveHookDraft[]): Promise<number> {
    if (drafts.length === 0) return 0;
    const gid = extractGroupId(groupId);
    const state = await this.load(gid);
    const currentNow = this.now();
    this.pruneState(state, currentNow);
    let added = 0;

    for (const draft of drafts) {
      const summary = draft.summary.replace(/\s+/gu, ' ').trim();
      if (!summary || draft.expiresAt <= currentNow) continue;
      const key = normalizeSummaryKey(summary);
      if (!key) continue;
      const duplicate = state.pendingHooks.some(existing => normalizeSummaryKey(existing.summary) === key);
      if (duplicate) continue;

      state.pendingHooks.push({
        id: randomUUID(),
        kind: draft.kind,
        ...(draft.targetMemberCode ? {targetMemberCode: draft.targetMemberCode} : {}),
        ...(draft.targetName ? {targetName: draft.targetName} : {}),
        summary: summary.slice(0, 140),
        notBefore: draft.notBefore,
        expiresAt: draft.expiresAt,
        createdAt: currentNow,
      });
      added++;
    }

    if (state.pendingHooks.length > MAX_PENDING_HOOKS) {
      state.pendingHooks.sort((a, b) => a.createdAt - b.createdAt);
      state.pendingHooks.splice(0, state.pendingHooks.length - MAX_PENDING_HOOKS);
    }

    if (added > 0) {
      try {
        await this.persist(gid, state);
      } catch (error) {
        this.cache.delete(gid);
        throw error;
      }
    }
    return added;
  }

  async removeHook(groupId: string, hookId: string): Promise<boolean> {
    const gid = extractGroupId(groupId);
    const state = await this.load(gid);
    const before = state.pendingHooks.length;
    state.pendingHooks = state.pendingHooks.filter(hook => hook.id !== hookId);
    if (state.pendingHooks.length === before) return false;
    try {
      await this.persist(gid, state);
    } catch (error) {
      this.cache.delete(gid);
      throw error;
    }
    return true;
  }

  async isDuplicateInitiation(
    groupId: string,
    candidateText: string,
    candidateVector: readonly number[] | undefined,
    modelSpace: string | undefined,
  ): Promise<boolean> {
    const state = await this.load(groupId);
    const prepared = prepareMemoryVector(candidateVector, this.vectorDim);
    const space = prepared.length > 0 && modelSpace ? buildModelSpace(modelSpace, prepared.length) : undefined;
    const candidateKey = normalizeSummaryKey(candidateText);

    for (const prev of state.recentInitiations) {
      if (candidateKey && normalizeSummaryKey(prev.text) === candidateKey) return true;
      if (space && prev.modelSpace === space && prev.embeddingB64) {
        const stored = decodeFloat32Base64(prev.embeddingB64);
        if (stored.length === prepared.length && cosineSimilarity(prepared, stored) >= 0.85) {
          return true;
        }
      } else if (bigramSimilarity(candidateText, prev.text) >= 0.65) {
        return true;
      }
    }
    return false;
  }

  async markInitiated(
    groupId: string,
    input: {
      hookId?: string;
      summary: string;
      sentText?: string;
      vector?: readonly number[];
      modelSpace?: string;
      observeWindowMs: number;
      initiatedAt?: number;
      latestActivityAt?: number;
      silent?: boolean;
    },
  ): Promise<void> {
    const gid = extractGroupId(groupId);
    const state = await this.load(gid);
    const currentNow = this.now();
    const initiatedAt = input.initiatedAt ?? currentNow;
    const observeUntil = initiatedAt + input.observeWindowMs;
    const isSilent = Boolean(input.silent);
    this.pruneState(state, currentNow);
    if (!isSilent) {
      const today = localDayKey(initiatedAt);
      if (state.dayKey !== today) {
        state.dayKey = today;
        state.dailyCount = 0;
      }
      state.dayKey = today;
      state.dailyCount += 1;
    }
    state.lastInitiatedAt = initiatedAt;
    if (input.hookId) {
      state.pendingHooks = state.pendingHooks.filter(h => h.id !== input.hookId);
    }

    if (!isSilent) {
      const latestActivity = Math.max(state.lastGroupMessageAt, input.latestActivityAt ?? 0);
      if (latestActivity >= initiatedAt && latestActivity <= observeUntil) {
        state.pendingOutcome = undefined;
        logEvent('info', 'group_proactive_engaged', 'settle_proactive_outcome');
      } else {
        state.pendingOutcome = {
          ...(input.hookId ? {hookId: input.hookId} : {}),
          summary: input.summary.slice(0, 140),
          initiatedAt,
          observeUntil,
        };
      }

      const dedupText = (input.sentText || input.summary).replace(/\s+/gu, ' ').trim();
      if (dedupText) {
        const prepared = prepareMemoryVector(input.vector, this.vectorDim);
        const modelSpace = prepared.length > 0 && input.modelSpace
          ? buildModelSpace(input.modelSpace, prepared.length)
          : undefined;
        state.recentInitiations.push({
          text: dedupText.slice(0, 220),
          ...(prepared.length > 0 ? {embeddingB64: encodeFloat32Base64(prepared), dim: prepared.length, modelSpace} : {}),
          createdAt: currentNow,
        });
        if (state.recentInitiations.length > MAX_RECENT_INITIATIONS) {
          state.recentInitiations.splice(0, state.recentInitiations.length - MAX_RECENT_INITIATIONS);
        }
      }
    }

    try {
      await this.persist(gid, state);
    } catch (error) {
      this.cache.delete(gid);
      throw error;
    }
  }

  async settleExpiredOutcomeIfDue(groupId: string, backoffMs: number): Promise<boolean> {
    const gid = extractGroupId(groupId);
    const state = await this.load(gid);
    const currentNow = this.now();
    const outcome = state.pendingOutcome;
    if (!outcome || currentNow <= outcome.observeUntil) {
      return false;
    }
    state.pendingOutcome = undefined;
    state.silenceBackoffUntil = Math.max(state.silenceBackoffUntil, outcome.observeUntil + backoffMs);
    logEvent('info', 'group_proactive_silence_backoff', 'settle_proactive_outcome');
    try {
      await this.persist(gid, state);
    } catch (error) {
      this.cache.delete(gid);
      throw error;
    }
    return true;
  }

  async clearSilenceBackoff(groupId: string): Promise<boolean> {
    const gid = extractGroupId(groupId);
    const state = await this.load(gid);
    const hadState = state.silenceBackoffUntil > 0 || state.pendingOutcome !== undefined;
    if (!hadState) return false;
    state.silenceBackoffUntil = 0;
    state.pendingOutcome = undefined;
    try {
      await this.persist(gid, state);
    } catch (error) {
      this.cache.delete(gid);
      throw error;
    }
    return true;
  }

  flush(): Promise<void> {
    return this.writes.then(() => undefined, () => undefined);
  }
}
