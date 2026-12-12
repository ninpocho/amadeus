import type { ChattingMode, Config } from '../config.js';
import type { ChatMessage } from '../core/contracts.js';
import { makeConversationRef } from '../core/conversation.js';
import { logEvent, logFailure } from '../log.js';
import type { EmbeddingClient } from '../media/embedding.js';
import { localDayKey } from '../agent/session-binding.js';
import { isQuietHours } from './guards.js';
import type { GroupMemoryService } from './memory-service.js';
import type { ProactiveHook, ProactiveStore } from './proactive-store.js';

export const PROACTIVE_HOOK_HEADER = '【主动发起话题参考】\n';

export interface ProactiveInitiatorDeps {
  config: Pick<Config, 'groupAllowed' | 'chatting' | 'embedding' | 'memory'>;
  proactiveStore: ProactiveStore;
  memoryService?: GroupMemoryService;
  embeddingClient?: EmbeddingClient;
  hasPendingOwner: () => boolean;
  enqueue: (message: ChatMessage) => void;
  now?: () => number;
}

interface InflightProactive {
  hookId?: string;
  summary: string;
  snapshotAt: number;
}

function extractGroupId(conversationIdOrGroup: string): string {
  return conversationIdOrGroup.startsWith('group:')
    ? conversationIdOrGroup.slice('group:'.length)
    : conversationIdOrGroup;
}

function buildProactivePromptBody(
  candidate: {kind: 'callback' | 'lore' | 'micro'; targetName?: string; summary: string},
): string {
  if (candidate.kind === 'callback') {
    const who = candidate.targetName ? `关于群友 ${candidate.targetName} 的近期近况` : '关于群友近期公开聊过的话题';
    return `${PROACTIVE_HOOK_HEADER}类型：记忆回响（${who}）\n线索：${candidate.summary}`;
  }
  if (candidate.kind === 'lore') {
    return `${PROACTIVE_HOOK_HEADER}类型：隔夜热聊余韵\n线索：${candidate.summary}`;
  }
  return `${PROACTIVE_HOOK_HEADER}类型：日常微碎片\n线索：${candidate.summary}`;
}

/**
 * L4 Hook-driven proactive topic initiator.
 * Monitors active-group quiet windows via `ProactiveStore`, enforces daily/cooldown/quiet-hour budgets,
 * deduplicates against the past 7 days of initiations, and supports synchronous pre-dequeue & pre-send cancellation.
 */
export class ProactiveInitiator {
  private readonly now: () => number;
  private readonly lifetime = new AbortController();
  private readonly liveActivityAt = new Map<string, number>();
  private readonly inflightGroups = new Map<string, InflightProactive>();
  private activityChain = Promise.resolve();
  private confirmChain = Promise.resolve();
  private sweepTimer: ReturnType<typeof setInterval> | undefined;
  private sweepChain = Promise.resolve();
  private disposed = false;

  constructor(private readonly deps: ProactiveInitiatorDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  start(): void {
    if (this.disposed || this.sweepTimer !== undefined || !this.deps.config.chatting.proactive.enabled) return;
    const interval = this.deps.config.chatting.proactive.sweepIntervalMs;
    this.sweepTimer = setInterval(() => {
      void this.sweep();
    }, interval);
    this.sweepTimer.unref?.();
  }

  onGroupActivity(conversationId: string, timestamp?: number, persist = true): void {
    const gid = extractGroupId(conversationId);
    const ts = timestamp ?? this.now();
    const prev = this.liveActivityAt.get(gid) ?? 0;
    if (ts > prev) this.liveActivityAt.set(gid, ts);
    if (!persist) return;
    const task = this.activityChain.then(() => this.deps.proactiveStore.recordGroupActivity(gid, ts));
    this.activityChain = task.catch(error => {
      logFailure('warn', 'proactive_activity_record_failed', 'record_proactive_activity', error);
    });
  }

  async flush(): Promise<void> {
    await this.activityChain;
    await this.confirmChain;
    await this.deps.proactiveStore.flush();
  }

  isStale(message: ChatMessage): boolean {
    if (message.promptRoute !== 'proactive' || message.proactiveSnapshotAt === undefined) return false;
    const gid = extractGroupId(message.conversationId);
    const liveAt = this.liveActivityAt.get(gid) ?? 0;
    return liveAt > message.proactiveSnapshotAt;
  }

  releaseInflight(conversationId: string): void {
    this.inflightGroups.delete(extractGroupId(conversationId));
  }

  confirmSilent(conversationId: string): Promise<void> {
    const gid = extractGroupId(conversationId);
    const inflight = this.inflightGroups.get(gid);
    this.inflightGroups.delete(gid);
    if (!inflight) return Promise.resolve();

    const initiatedAt = this.now();
    const task = this.confirmChain.then(async () => {
      if (this.disposed || this.lifetime.signal.aborted) return;
      await this.deps.proactiveStore.markInitiated(gid, {
        hookId: inflight.hookId,
        summary: inflight.summary,
        observeWindowMs: 0,
        initiatedAt,
        silent: true,
      });
      logEvent('info', 'group_proactive_silenced', 'confirm_proactive_silence');
    }).catch(error => {
      if (!this.disposed && !this.lifetime.signal.aborted) {
        logFailure('warn', 'group_proactive_confirm_failed', 'confirm_proactive_silence', error);
      }
    });
    this.confirmChain = task;
    return task;
  }

  confirmSent(conversationId: string, sentText: string): Promise<void> {
    const gid = extractGroupId(conversationId);
    const inflight = this.inflightGroups.get(gid);
    this.inflightGroups.delete(gid);
    if (!inflight) return Promise.resolve();

    const sentAt = this.now();
    const task = this.confirmChain.then(async () => {
      let vector: number[] | undefined;
      if (this.deps.embeddingClient && this.deps.config.embedding.enabled && sentText.trim()) {
        try {
          vector = (await this.deps.embeddingClient.embed([sentText.trim()], this.lifetime.signal))[0];
        } catch (error) {
          if (this.lifetime.signal.aborted) return;
          logFailure('warn', 'proactive_embedding_failed', 'embed_proactive_sent', error);
        }
      }
      await this.activityChain;
      if (this.disposed || this.lifetime.signal.aborted) return;
      await this.deps.proactiveStore.markInitiated(gid, {
        hookId: inflight.hookId,
        summary: inflight.summary,
        sentText,
        vector,
        modelSpace: this.deps.config.embedding.enabled ? this.deps.config.embedding.model : undefined,
        observeWindowMs: this.deps.config.chatting.proactive.silenceObserveMs,
        initiatedAt: sentAt,
        latestActivityAt: this.liveActivityAt.get(gid),
      });
      logEvent('info', 'group_proactive_sent', 'confirm_proactive_send');
    }).catch(error => {
      if (!this.disposed && !this.lifetime.signal.aborted) {
        logFailure('warn', 'group_proactive_confirm_failed', 'confirm_proactive_send', error);
      }
    });
    this.confirmChain = task;
    return task;
  }

  private configuredModeFor(groupId: string): ChattingMode {
    return this.deps.config.chatting.groupModes[groupId] ?? this.deps.config.chatting.mode;
  }

  sweep(): Promise<void> {
    if (this.disposed || !this.deps.config.chatting.proactive.enabled) return Promise.resolve();
    const task = this.sweepChain.then(async () => {
      await this.activityChain;
      await this.confirmChain;
      if (this.disposed || this.lifetime.signal.aborted) return;
      const groupIds = await this.deps.proactiveStore.listGroupIds();
      for (const gid of groupIds) {
        if (this.disposed || this.lifetime.signal.aborted) break;
        if (this.deps.hasPendingOwner()) break;
        await this.tryInitiateGroup(gid);
      }
    }).catch(error => {
      if (!this.disposed && !this.lifetime.signal.aborted) {
        logFailure('warn', 'group_proactive_sweep_failed', 'sweep_proactive_hooks', error);
      }
    });
    this.sweepChain = task;
    return task;
  }

  async tryInitiateGroup(groupId: string): Promise<boolean> {
    const gid = extractGroupId(groupId);
    const proactiveCfg = this.deps.config.chatting.proactive;
    if (this.disposed || this.lifetime.signal.aborted || !proactiveCfg.enabled) return false;
    await this.activityChain;
    await this.confirmChain;
    if (!this.deps.config.groupAllowed(gid)) return false;
    if (this.inflightGroups.has(gid)) return false;
    if (this.configuredModeFor(gid) === 'mentionOnly') return false;

    const currentNow = this.now();
    if (isQuietHours(currentNow, this.deps.config.chatting.quietHours)) return false;
    if (this.deps.hasPendingOwner()) return false;

    await this.deps.proactiveStore.settleExpiredOutcomeIfDue(gid, proactiveCfg.silenceBackoffMs);
    const state = await this.deps.proactiveStore.getState(gid);
    if (state.pendingOutcome) return false;

    const liveAt = Math.max(state.lastGroupMessageAt, this.liveActivityAt.get(gid) ?? 0);
    if (liveAt <= 0) return false;
    const idleMs = currentNow - liveAt;
    if (idleMs < proactiveCfg.minIdleMs || idleMs > proactiveCfg.maxIdleMs) return false;

    const activeCutoff = currentNow - proactiveCfg.activeWithinMs;
    const recentActiveCount = state.activityTimestamps.filter(ts => ts >= activeCutoff).length;
    if (recentActiveCount < proactiveCfg.minRecentMessages) return false;

    if (state.silenceBackoffUntil > currentNow) return false;
    if (state.lastInitiatedAt > 0 && currentNow - state.lastInitiatedAt < proactiveCfg.minGapMs) return false;
    const today = localDayKey(currentNow);
    const todayCount = state.dayKey === today ? state.dailyCount : 0;
    if (todayCount >= proactiveCfg.dailyMaxPerGroup) return false;

    const readyHooks = state.pendingHooks
      .filter(h => h.notBefore <= currentNow && h.expiresAt > currentNow)
      .sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'callback' ? -1 : 1;
        return a.createdAt - b.createdAt;
      });

    const chosen = await this.pickNonDuplicateCandidate(gid, readyHooks);
    if (!chosen) return false;

    // Re-check live activity right before enqueueing in case a message arrived during async embedding/dedup
    if ((this.liveActivityAt.get(gid) ?? 0) > liveAt) return false;

    const bodyText = buildProactivePromptBody(chosen);
    let memoryContext = '';
    let memberRoster = '';
    if (this.deps.memoryService && this.deps.config.memory.enabled) {
      const targetQqId = chosen.targetMemberCode
        ? await this.deps.memoryService.memberStore.resolveQqId(gid, chosen.targetMemberCode)
        : undefined;
      const targetIds = targetQqId ? [targetQqId] : [];
      const memCtx = await this.deps.memoryService.queryWakeContext({
        conversationId: `group:${gid}`,
        text: chosen.summary,
        messageEmbedding: chosen.vector,
        senderIds: targetIds,
        rosterIds: targetIds,
      });
      memoryContext = memCtx.memoryContext;
      memberRoster = memCtx.memberRoster;
    }

    this.inflightGroups.set(gid, {
      hookId: chosen.hookId,
      summary: chosen.summary,
      snapshotAt: liveAt,
    });

    logEvent('info', 'group_proactive_triggered', 'initiate_proactive_hook');
    this.deps.enqueue({
      conversation: makeConversationRef('group', gid),
      conversationId: `group:${gid}`,
      audience: 'group',
      ttlMs: proactiveCfg.ttlMs,
      formattedGroupContext: true,
      promptRoute: 'proactive',
      ...(chosen.hookId ? {proactiveHookId: chosen.hookId} : {}),
      proactiveSnapshotAt: liveAt,
      ...(memoryContext ? {memoryContext} : {}),
      ...(memberRoster ? {memberRoster} : {}),
      parts: [{type: 'text', text: bodyText}],
      text: bodyText,
    });
    return true;
  }

  private async pickNonDuplicateCandidate(
    groupId: string,
    readyHooks: readonly ProactiveHook[],
  ): Promise<{
    hookId?: string;
    kind: 'callback' | 'lore' | 'micro';
    targetMemberCode?: string;
    targetName?: string;
    summary: string;
    vector?: number[];
  } | undefined> {
    const modelSpace = this.deps.config.embedding.enabled ? this.deps.config.embedding.model : undefined;
    const embedOne = async (text: string): Promise<number[] | undefined> => {
      if (!this.deps.embeddingClient || !this.deps.config.embedding.enabled) return undefined;
      try {
        return (await this.deps.embeddingClient.embed([text], this.lifetime.signal))[0];
      } catch (error) {
        if (this.lifetime.signal.aborted) return undefined;
        logFailure('warn', 'proactive_embedding_failed', 'embed_proactive_candidate', error);
        return undefined;
      }
    };

    for (const hook of readyHooks) {
      const vec = await embedOne(hook.summary);
      if (this.lifetime.signal.aborted) return undefined;
      const dup = await this.deps.proactiveStore.isDuplicateInitiation(groupId, hook.summary, vec, modelSpace);
      if (!dup) {
        return {
          hookId: hook.id,
          kind: hook.kind,
          targetMemberCode: hook.targetMemberCode,
          targetName: hook.targetName,
          summary: hook.summary,
          vector: vec,
        };
      }
    }

    if (!this.deps.config.chatting.proactive.allowMicroThought) return undefined;
    const interests = this.deps.config.chatting.interestPrototypes;
    const microCandidates = interests.length > 0
      ? interests
      : ['分享一个符合自己人设的简短日常想法或轻松随口一问'];
    for (const topic of microCandidates) {
      const vec = await embedOne(topic);
      if (this.lifetime.signal.aborted) return undefined;
      const dup = await this.deps.proactiveStore.isDuplicateInitiation(groupId, topic, vec, modelSpace);
      if (!dup) {
        return {
          kind: 'micro',
          summary: topic,
          vector: vec,
        };
      }
    }
    return undefined;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.sweepTimer !== undefined) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    this.lifetime.abort();
    await this.activityChain.catch(() => {});
    await this.confirmChain.catch(() => {});
    await this.sweepChain.catch(() => {});
  }
}
