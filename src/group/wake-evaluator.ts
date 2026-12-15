import type { ChattingMode, Config } from '../config.js';
import type { ChatMessage } from '../core/contracts.js';
import { logEvent, logFailure } from '../log.js';
import {
  emaVector,
  PrototypeVectorCache,
  type EmbeddingClient,
} from '../media/embedding.js';
import {
  DEFAULT_QUESTION_PROTOTYPES,
  extractWakeFeatures,
  scoreWakeFeatures,
  type PromptRoute,
  type WakeFeatures,
} from './features.js';
import {
  isFishBurst,
  isJunkMessage,
  isQuietHours,
  isSpamOrCommand,
} from './guards.js';
import type { WakeMemoryContext } from './memory-service.js';
import type { GroupOcoController, WakeChargeToken } from './oco.js';
import type { PassiveEntry, PassiveGroupBuffer } from './passive-buffer.js';

const EMA_ALPHA = 0.25;
const MAX_DIAGNOSTIC_DECISIONS = 30;

export type WakeDecisionOutcome =
  | 'wake'
  | 'below_threshold'
  | 'mention_only'
  | 'closure_cooldown'
  | 'at_other'
  | 'quote_other'
  | 'junk'
  | 'spam'
  | 'quiet_hours'
  | 'fish_burst'
  | 'owner_busy';

export interface WakeDecisionTrace {
  timestamp: number;
  groupId: string;
  trigger: 'direct' | 'soft';
  outcome: WakeDecisionOutcome;
  score?: number;
  threshold?: number;
  lambda?: number;
  driver?: PromptRoute;
  features?: WakeFeatures;
}

export class WakeDecisionLog {
  private readonly entries: WakeDecisionTrace[] = [];

  constructor(
    private readonly now: () => number,
    private readonly limit = MAX_DIAGNOSTIC_DECISIONS,
  ) {}

  record(entry: Omit<WakeDecisionTrace, 'timestamp'>): void {
    this.entries.push({
      ...entry,
      timestamp: this.now(),
    });
    if (this.entries.length > this.limit) {
      this.entries.splice(0, this.entries.length - this.limit);
    }
  }

  snapshot(): readonly WakeDecisionTrace[] {
    return [...this.entries];
  }

  groupIds(): string[] {
    return [...new Set(this.entries.map(entry => entry.groupId))];
  }
}

export interface SoftWakeEvaluatorDeps {
  chatting: Config['chatting'];
  passiveBuffer: PassiveGroupBuffer;
  oco: GroupOcoController;
  decisions: WakeDecisionLog;
  hasPendingOwner: () => boolean;
  effectiveModeFor: (conversationId: string) => ChattingMode;
  embeddingClient?: EmbeddingClient;
  now: () => number;
}

export interface SoftBatchEvaluationInput {
  conversationId: string;
  groupId: string;
  batchText: string;
  senderIds: readonly string[];
  recentEntries: readonly PassiveEntry[];
  lastBotReplyAt?: number;
  lastBotInterlocutors?: ReadonlySet<string>;
  signal: AbortSignal;
  queryMemory: (messageEmbedding?: readonly number[]) => Promise<WakeMemoryContext | undefined>;
}

export type SoftBatchEvaluationResult =
  | {wake: false}
  | {
    wake: true;
    driver: PromptRoute;
    memCtx?: WakeMemoryContext;
    charge?: WakeChargeToken;
  };

export class SoftWakeEvaluator {
  private readonly interestCache?: PrototypeVectorCache;
  private readonly questionCache?: PrototypeVectorCache;
  private readonly groupEmas = new Map<string, number[]>();

  constructor(private readonly deps: SoftWakeEvaluatorDeps) {
    if (deps.embeddingClient) {
      this.interestCache = new PrototypeVectorCache(deps.embeddingClient);
      this.questionCache = new PrototypeVectorCache(deps.embeddingClient);
    }
  }

  checkIngressSoftBlock(message: Pick<ChatMessage, 'atOther' | 'quoteTargetIsOther' | 'text'>, effectiveMode: ChattingMode): WakeDecisionOutcome | undefined {
    if (effectiveMode === 'mentionOnly') return 'mention_only';
    if (message.atOther) return 'at_other';
    if (message.quoteTargetIsOther) return 'quote_other';
    if (isQuietHours(this.deps.now(), this.deps.chatting.quietHours)) return 'quiet_hours';
    if (isJunkMessage(message.text)) return 'junk';
    if (isSpamOrCommand(message.text)) return 'spam';
    return undefined;
  }

  async embedText(text: string, signal: AbortSignal): Promise<number[] | undefined> {
    if (!this.deps.embeddingClient || !text) return undefined;
    try {
      return (await this.deps.embeddingClient.embed([text], signal))[0];
    } catch (error) {
      if (signal.aborted) return undefined;
      logFailure('warn', 'group_embedding_failed', 'fetch_embeddings', error);
      return undefined;
    }
  }

  async evaluateSoftBatch(input: SoftBatchEvaluationInput): Promise<SoftBatchEvaluationResult> {
    const {conversationId, groupId, batchText, senderIds, recentEntries, signal} = input;
    if (this.deps.hasPendingOwner()) {
      this.deps.decisions.record({groupId, trigger: 'soft', outcome: 'owner_busy'});
      return {wake: false};
    }

    const currentNow = this.deps.now();
    if (isQuietHours(currentNow, this.deps.chatting.quietHours)) {
      this.deps.decisions.record({groupId, trigger: 'soft', outcome: 'quiet_hours'});
      return {wake: false};
    }

    const recent5Min = this.deps.passiveBuffer.recent(conversationId, 5 * 60_000);
    if (isFishBurst(recent5Min)) {
      this.deps.decisions.record({groupId, trigger: 'soft', outcome: 'fish_burst'});
      return {wake: false};
    }

    const mode = this.deps.effectiveModeFor(conversationId);
    if (mode === 'mentionOnly') {
      this.deps.decisions.record({groupId, trigger: 'soft', outcome: 'mention_only'});
      return {wake: false};
    }

    const recent3MinCount = this.deps.passiveBuffer.countSince(conversationId, 180_000);
    await this.deps.oco.settleObservationIfDue(conversationId, mode, recent3MinCount / 3);

    let messageEmbedding: number[] | undefined;
    let interestEmbeddings: number[][] | undefined;
    let questionEmbeddings: number[][] | undefined;

    if (this.deps.embeddingClient && batchText) {
      try {
        const questionProtos = this.deps.chatting.questionPrototypes ?? DEFAULT_QUESTION_PROTOTYPES;
        const [msgVectors, interestVecs, questionVecs] = await Promise.all([
          this.deps.embeddingClient.embed([batchText], signal),
          this.interestCache
            ? this.interestCache.get(this.deps.chatting.interestPrototypes, signal)
            : Promise.resolve([]),
          this.questionCache
            ? this.questionCache.get(questionProtos, signal)
            : Promise.resolve([]),
        ]);
        messageEmbedding = msgVectors[0];
        interestEmbeddings = interestVecs;
        questionEmbeddings = questionVecs;
      } catch (error) {
        if (signal.aborted) return {wake: false};
        logFailure('warn', 'group_embedding_failed', 'fetch_embeddings', error);
      }
    }

    const previousEma = this.groupEmas.get(conversationId);
    const memCtx = await input.queryMemory(messageEmbedding);
    const features = extractWakeFeatures({
      text: batchText,
      senderIds,
      recentEntries,
      recent3MinCount,
      nowMs: currentNow,
      messageEmbedding,
      interestEmbeddings,
      questionEmbeddings,
      groupEmaEmbedding: previousEma,
      lastBotReplyAt: input.lastBotReplyAt,
      lastBotTargetSenders: input.lastBotInterlocutors,
      memorySimilarity: memCtx?.s_memory,
      speakerAffinity: memCtx?.d_affinity,
    });

    if (messageEmbedding?.length) {
      this.groupEmas.set(conversationId, emaVector(previousEma, messageEmbedding, EMA_ALPHA));
    }

    const scored = scoreWakeFeatures(
      features,
      this.deps.chatting.weights,
      this.deps.chatting.bias,
    );
    const decision = await this.deps.oco.evaluateSoftWake(
      conversationId,
      mode,
      scored.probability,
      this.deps.chatting.thresholdBias ?? 0,
    );

    this.deps.decisions.record({
      groupId,
      trigger: 'soft',
      outcome: decision.reason,
      score: Number(scored.probability.toFixed(4)),
      threshold: Number(decision.effectiveThreshold.toFixed(4)),
      lambda: Number(decision.lambda.toFixed(4)),
      driver: scored.dominantDriver,
      features: {...features},
    });

    if (!decision.wake) return {wake: false};

    logEvent('info', 'group_soft_wake_triggered', 'evaluate_soft_wake');
    return {
      wake: true,
      driver: scored.dominantDriver,
      memCtx,
      charge: decision.charge,
    };
  }
}
