import type { ChattingMode, Config } from '../config.js';
import type { ChatMessage, PlatformMessage } from '../core/contracts.js';
import { classifyPlatformMessage } from '../input/normalize.js';
import { logFailure } from '../log.js';
import type { EmbeddingClient } from '../media/embedding.js';
import type { ChatCompletionClient } from '../media/local-vlm.js';
import { GroupBatcher, type FlushedBatch } from './batcher.js';
import type { PromptRoute } from './features.js';
import { classifyClosureSignal } from './guards.js';
import { GroupMemoryService, type WakeMemoryContext } from './memory-service.js';
import {
  GroupOcoController,
  resolveEffectiveMode,
  type WakeChargeToken,
} from './oco.js';
import { PassiveGroupBuffer, type PassiveEntry } from './passive-buffer.js';
import { ProactiveInitiator } from './proactive-initiator.js';
import { JsonProactiveHookStore } from './proactive-store.js';
import { applyGroupRoutingContext } from './prompt-routing.js';
import {
  SoftWakeEvaluator,
  WakeDecisionLog,
  type WakeDecisionOutcome,
  type WakeDecisionTrace,
} from './wake-evaluator.js';

export type { WakeDecisionOutcome, WakeDecisionTrace } from './wake-evaluator.js';

export interface CoordinatorDeps {
  config: Pick<Config, 'owner' | 'ownerAllowed' | 'blockedUsers' | 'groupAllowed' | 'chatting' | 'embedding' | 'memory' | 'coldPath'> & {
    media?: Pick<Config['media'], 'imageMode'>;
  };
  stateDir: string;
  enqueue: (message: ChatMessage) => void;
  hasPendingOwner: () => boolean;
  onOwnerControlMessage?: (text: string) => boolean;
  embeddingClient?: EmbeddingClient;
  chatClient?: ChatCompletionClient;
  memoryService?: GroupMemoryService;
  secrets?: readonly string[];
  sensitivePaths?: readonly string[];
  now?: () => number;
}

const CLOSURE_WINDOW_MS = 180_000;

function groupPeerId(conversationId: string): string {
  return conversationId.startsWith('group:') ? conversationId.slice('group:'.length) : conversationId;
}

export class GroupAttentionCoordinator {
  private readonly passiveBuffer: PassiveGroupBuffer;
  private readonly batcher: GroupBatcher;
  readonly oco: GroupOcoController;
  private readonly decisions: WakeDecisionLog;
  private readonly evaluator: SoftWakeEvaluator;
  private readonly embeddingClient?: EmbeddingClient;
  readonly memoryService?: GroupMemoryService;
  readonly proactive?: ProactiveInitiator;
  readonly proactiveStore?: JsonProactiveHookStore;
  private readonly pendingCharges = new Map<string, WakeChargeToken>();
  private readonly lastBotInterlocutors = new Map<string, Set<string>>();
  private readonly lastBotReplies = new Map<string, number>();
  private readonly flushChains = new Map<string, Promise<void>>();
  private readonly now: () => number;
  private readonly lifetime = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(private readonly deps: CoordinatorDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.passiveBuffer = new PassiveGroupBuffer({now: this.now});
    this.batcher = new GroupBatcher({
      directWindowMs: deps.config.chatting.directWindowMs,
      softWindowMs: deps.config.chatting.softWindowMs,
      now: this.now,
    });
    this.oco = new GroupOcoController(deps.stateDir, this.now);
    this.decisions = new WakeDecisionLog(this.now);
    this.embeddingClient = deps.embeddingClient;
    this.evaluator = new SoftWakeEvaluator({
      chatting: deps.config.chatting,
      passiveBuffer: this.passiveBuffer,
      oco: this.oco,
      decisions: this.decisions,
      hasPendingOwner: deps.hasPendingOwner,
      effectiveModeFor: cid => this.effectiveModeFor(cid),
      embeddingClient: this.embeddingClient,
      now: this.now,
    });
    if (deps.memoryService) {
      this.memoryService = deps.memoryService;
    } else if (deps.config.memory.enabled || deps.config.coldPath.enabled) {
      this.memoryService = new GroupMemoryService({
        config: deps.config,
        stateDir: deps.stateDir,
        embeddingClient: this.embeddingClient,
        chatClient: deps.chatClient,
        hasPendingOwner: deps.hasPendingOwner,
        secrets: deps.secrets,
        sensitivePaths: deps.sensitivePaths,
        now: this.now,
      });
    }
    if (deps.config.chatting.proactive.enabled) {
      const proactiveStore = this.memoryService?.proactiveStore ?? new JsonProactiveHookStore(deps.stateDir, {
        vectorDim: deps.config.memory.vectorDim,
        activeWithinMs: deps.config.chatting.proactive.activeWithinMs,
        now: this.now,
      });
      this.proactiveStore = proactiveStore instanceof JsonProactiveHookStore ? proactiveStore : undefined;
      this.proactive = new ProactiveInitiator({
        config: deps.config,
        proactiveStore,
        memoryService: this.memoryService,
        embeddingClient: this.embeddingClient,
        hasPendingOwner: deps.hasPendingOwner,
        enqueue: deps.enqueue,
        now: this.now,
      });
      this.proactive.start();
    }
  }

  handlePlatformMessage(input: PlatformMessage): void {
    if (this.disposed) return;
    const classified = classifyPlatformMessage(input, this.deps.config, {
      aliases: this.deps.config.chatting.aliases,
      markOwnerInGroup: this.deps.config.chatting.markOwnerInGroup,
    });
    if (!classified) return;

    if (classified.kind === 'owner') {
      if (this.deps.onOwnerControlMessage?.(classified.message.text)) return;
      this.deps.enqueue(classified.message);
      return;
    }

    const {message, direct} = classified;
    const msgTimestamp = message.timestamp ?? this.now();
    if (!this.deps.config.chatting.passiveListen) {
      this.proactive?.onGroupActivity(message.conversationId, msgTimestamp, direct);
      if (direct) {
        void this.memoryService?.observeMessage(message, direct);
        this.deps.enqueue({
          ...message,
          groupMeta: {
            ...message.groupMeta,
            ttlMs: this.deps.config.chatting.groupTtlMs,
            promptRoute: 'direct',
          },
        });
      }
      return;
    }
    this.proactive?.onGroupActivity(message.conversationId, msgTimestamp, true);
    void this.memoryService?.observeMessage(message, direct);

    const recorded = this.passiveBuffer.recordMessage(message);
    const taggedMessage: ChatMessage = recorded
      ? {...message, groupMeta: {...message.groupMeta, batchPassiveSeqs: [recorded.seq]}}
      : message;
    const effectiveMode = this.effectiveModeFor(message.conversationId);

    if (direct) {
      void this.oco.recordDirectFollowup(message.conversationId, effectiveMode);
    } else {
      const lastBotAt = this.lastBotReplies.get(message.conversationId) ?? 0;
      const closure = classifyClosureSignal(message.text);
      if (lastBotAt > 0 && this.now() - lastBotAt <= CLOSURE_WINDOW_MS &&
          (closure === 'farewell' || closure === 'ack')) {
        void this.oco.applyClosureCooldown(message.conversationId, effectiveMode);
      }
    }

    const blockedOutcome = this.evaluator.checkIngressSoftBlock(message, effectiveMode);
    if (!direct && blockedOutcome) {
      this.decisions.record({
        groupId: groupPeerId(message.conversationId),
        trigger: 'soft',
        outcome: blockedOutcome,
      });
      return;
    }

    const immediate = this.batcher.push({
      message: taggedMessage,
      direct,
      softEligible: !direct && !blockedOutcome,
      arrivedAt: this.now(),
    });
    if (immediate) this.scheduleBatchProcessing(immediate);
    this.armTimer();
  }

  prepareForRun(message: ChatMessage): ChatMessage {
    if (message.audience !== 'group') return message;
    const meta = message.groupMeta;
    if (meta?.softWakeChargeIds?.length) {
      const charges = meta.softWakeChargeIds
        .map(id => {
          const charge = this.pendingCharges.get(id);
          if (charge) this.pendingCharges.delete(id);
          return charge;
        })
        .filter((charge): charge is WakeChargeToken => Boolean(charge));
      if (meta.promptRoute === 'direct') {
        for (const charge of charges) void this.oco.rollbackWake(charge);
      } else if (charges.length > 0) {
        this.oco.confirmChargeUsed(charges[charges.length - 1]);
        for (const extra of charges.slice(0, -1)) void this.oco.rollbackWake(extra);
      }
    }
    const replyTargets = meta?.batchReplyTargets ?? (message.replyTo ? [message.replyTo] : undefined);
    const allowImageRecall = this.deps.config.media?.imageMode !== 'off' && meta?.promptRoute !== 'proactive';
    if (!this.deps.config.chatting.passiveListen) {
      if (!allowImageRecall || !replyTargets?.length) return message;
      const recalledReplyImages = this.passiveBuffer.recallRecentImages(message.conversationId, {
        replyTargets,
        includeSenderRecent: false,
        includeGroupRecent: false,
      });
      if (!recalledReplyImages.length) return message;
      return applyGroupRoutingContext(message, {
        recentImages: recalledReplyImages,
        route: meta?.promptRoute,
      });
    }
    const excludeMessageIds = meta?.batchMessageIds ? new Set(meta.batchMessageIds) : undefined;
    const excludeSeqs = meta?.batchPassiveSeqs ? new Set(meta.batchPassiveSeqs) : undefined;
    const recentContext = this.passiveBuffer.formatContext(message.conversationId, {
      excludeMessageIds,
      excludeSeqs,
    });
    const hasOwnImage = message.parts.some(part => part.type === 'image');
    const recentImages = allowImageRecall
      ? this.passiveBuffer.recallRecentImages(message.conversationId, {
        replyTargets,
        senderId: message.senderId,
        text: message.text,
        includeSenderRecent: !hasOwnImage,
        includeGroupRecent: !hasOwnImage,
        excludeMessageIds,
        excludeSeqs,
      })
      : undefined;
    return applyGroupRoutingContext(message, {
      recentContext,
      recentImages,
      memoryContext: meta?.memoryContext,
      memberRoster: meta?.memberRoster,
      route: meta?.promptRoute,
    });
  }

  isProactiveStale(message: ChatMessage): boolean {
    return this.proactive?.isStale(message) ?? false;
  }

  onProactiveTurnFinished(message: ChatMessage, options?: {silent?: boolean}): void {
    if (message.groupMeta?.promptRoute !== 'proactive') return;
    if (options?.silent && !this.isProactiveStale(message)) {
      void this.proactive?.confirmSilent(message.conversationId);
      return;
    }
    this.proactive?.releaseInflight(message.conversationId);
  }

  onGroupExpired(message: ChatMessage): void {
    if (message.groupMeta?.promptRoute === 'proactive') {
      this.proactive?.releaseInflight(message.conversationId);
    }
    for (const id of message.groupMeta?.softWakeChargeIds ?? []) {
      const charge = this.pendingCharges.get(id);
      if (!charge) continue;
      this.pendingCharges.delete(id);
      void this.oco.rollbackWake(charge);
    }
  }

  onBotReplySent(conversationId: string, text: string, promptRoute?: PromptRoute): void {
    const currentNow = this.now();
    this.passiveBuffer.recordBotReply(conversationId, text, currentNow);
    void this.memoryService?.observeBotReply(conversationId, text, currentNow);
    this.lastBotReplies.set(conversationId, currentNow);
    if (promptRoute === 'proactive') {
      void this.proactive?.confirmSent(conversationId, text);
      return;
    }

    const recentWindow = this.passiveBuffer.recent(conversationId, 180_000).filter(entry => !entry.isSelf);
    const interlocutors = new Set(recentWindow.slice(-4).map(entry => entry.senderId));
    if (interlocutors.size > 0) this.lastBotInterlocutors.set(conversationId, interlocutors);

    const baselineRatePerMin = this.passiveBuffer.countSince(conversationId, 180_000) / 3;
    const mode = this.effectiveModeFor(conversationId);
    void this.oco.recordBotReply(conversationId, mode, baselineRatePerMin);
  }

  async flushPending(): Promise<void> {
    const batches = this.batcher.flushAll(this.now());
    for (const batch of batches) {
      this.scheduleBatchProcessing(batch);
    }
    await Promise.all([...this.flushChains.values()]);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.lifetime.abort();
    this.pendingCharges.clear();
    await Promise.allSettled([...this.flushChains.values()]);
    await this.oco.flush();
    await this.proactive?.dispose();
    await this.memoryService?.dispose();
  }

  getRecentDecisions(): readonly WakeDecisionTrace[] {
    return this.decisions.snapshot();
  }

  getGroupRuntimeInfo(groupId: string): {
    configuredMode: ChattingMode;
    effectiveMode: ChattingMode;
    passiveWindowCount10m: number;
  } {
    const cid = `group:${groupPeerId(groupId)}`;
    return {
      configuredMode: this.configuredModeFor(cid),
      effectiveMode: this.effectiveModeFor(cid),
      passiveWindowCount10m: this.passiveBuffer.countSince(cid, 10 * 60_000),
    };
  }

  listLiveGroupIds(): string[] {
    const ids = new Set<string>(this.decisions.groupIds());
    for (const cid of this.lastBotReplies.keys()) ids.add(groupPeerId(cid));
    return [...ids];
  }

  private configuredModeFor(conversationId: string): ChattingMode {
    const peerId = groupPeerId(conversationId);
    return this.deps.config.chatting.groupModes[peerId] ?? this.deps.config.chatting.mode;
  }

  private effectiveModeFor(conversationId: string): ChattingMode {
    const recent10Min = this.passiveBuffer.countSince(conversationId, 10 * 60_000);
    return resolveEffectiveMode(
      this.configuredModeFor(conversationId),
      recent10Min,
      this.deps.config.chatting.largeGroupMessageThreshold,
    );
  }

  private armTimer(): void {
    if (this.disposed) return;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const deadline = this.batcher.nextDeadline();
    if (deadline === undefined) return;
    const delayMs = Math.max(0, deadline - this.now());
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.disposed) return;
      for (const batch of this.batcher.flushDue(this.now())) {
        this.scheduleBatchProcessing(batch);
      }
      this.armTimer();
    }, delayMs);
    this.timer.unref?.();
  }

  private scheduleBatchProcessing(batch: FlushedBatch): void {
    const previous = this.flushChains.get(batch.conversationId) ?? Promise.resolve();
    const task = previous
      .then(() => this.processBatch(batch))
      .catch(error => {
        if (!this.disposed && !this.lifetime.signal.aborted) {
          logFailure('warn', 'group_attention_batch_failed', 'process_group_batch', error);
        }
      })
      .finally(() => {
        if (this.flushChains.get(batch.conversationId) === task) {
          this.flushChains.delete(batch.conversationId);
        }
      });
    this.flushChains.set(batch.conversationId, task);
  }

  private collectRosterIds(batch: FlushedBatch, recentEntries: readonly PassiveEntry[], senderIds: readonly string[]): string[] {
    const ids = new Set<string>(senderIds);
    for (const msg of batch.messages) {
      if (msg.replyTo?.senderId) ids.add(msg.replyTo.senderId);
      for (const mentionedId of msg.mentionedIds ?? []) ids.add(mentionedId);
    }
    for (let i = recentEntries.length - 1; i >= 0; i--) {
      const entry = recentEntries[i]!;
      if (!entry.isSelf && entry.senderId) ids.add(entry.senderId);
    }
    return [...ids];
  }

  private async queryMemoryForBatch(
    batch: FlushedBatch,
    batchText: string,
    messageEmbedding: readonly number[] | undefined,
    senderIds: readonly string[],
    recentEntries: readonly PassiveEntry[],
  ): Promise<WakeMemoryContext | undefined> {
    if (!this.memoryService) return undefined;
    return this.memoryService.queryWakeContext({
      conversationId: batch.conversationId,
      text: batchText,
      messageEmbedding,
      senderIds,
      rosterIds: this.collectRosterIds(batch, recentEntries, senderIds),
    });
  }

  private async processBatch(batch: FlushedBatch): Promise<void> {
    if (this.disposed || this.lifetime.signal.aborted) return;
    const batchMessageIds = batch.messages
      .map(message => message.messageId)
      .filter((id): id is string => Boolean(id));
    const batchText = batch.merged.text.trim();
    const senderIds = batch.messages.map(m => m.senderId).filter((id): id is string => Boolean(id));
    const recentEntries = this.passiveBuffer.recent(batch.conversationId, 180_000);
    const groupId = groupPeerId(batch.conversationId);

    if (batch.hasDirect) {
      const directEmbedding = this.memoryService && this.deps.config.memory.enabled
        ? await this.evaluator.embedText(batchText, this.lifetime.signal)
        : undefined;
      if (this.lifetime.signal.aborted) return;
      const memCtx = await this.queryMemoryForBatch(batch, batchText, directEmbedding, senderIds, recentEntries);
      this.decisions.record({
        groupId,
        trigger: 'direct',
        outcome: 'wake',
        driver: 'direct',
      });
      this.deps.enqueue({
        ...batch.merged,
        groupMeta: {
          ...batch.merged.groupMeta,
          ttlMs: this.deps.config.chatting.groupTtlMs,
          formattedGroupContext: true,
          promptRoute: 'direct',
          ...(memCtx?.memoryContext ? {memoryContext: memCtx.memoryContext} : {}),
          ...(memCtx?.memberRoster ? {memberRoster: memCtx.memberRoster} : {}),
          ...(batchMessageIds.length ? {batchMessageIds} : {}),
        },
      });
      return;
    }

    if (!batch.hasSoftEligible) return;
    const result = await this.evaluator.evaluateSoftBatch({
      conversationId: batch.conversationId,
      groupId,
      batchText,
      senderIds,
      recentEntries,
      lastBotReplyAt: this.lastBotReplies.get(batch.conversationId),
      lastBotInterlocutors: this.lastBotInterlocutors.get(batch.conversationId),
      signal: this.lifetime.signal,
      queryMemory: messageEmbedding => this.queryMemoryForBatch(batch, batchText, messageEmbedding, senderIds, recentEntries),
    });
    if (!result.wake) return;

    if (result.charge) {
      this.pendingCharges.set(result.charge.id, result.charge);
    }
    this.deps.enqueue({
      ...batch.merged,
      groupMeta: {
        ...batch.merged.groupMeta,
        ttlMs: this.deps.config.chatting.softTtlMs,
        formattedGroupContext: true,
        promptRoute: result.driver,
        ...(result.memCtx?.memoryContext ? {memoryContext: result.memCtx.memoryContext} : {}),
        ...(result.memCtx?.memberRoster ? {memberRoster: result.memCtx.memberRoster} : {}),
        ...(batchMessageIds.length ? {batchMessageIds} : {}),
        ...(result.charge ? {softWakeChargeIds: [result.charge.id]} : {}),
      },
    });
  }
}
