import type { Config } from '../config.js';
import type { ChatMessage } from '../core/contracts.js';
import type { EmbeddingClient } from '../media/embedding.js';
import { createColdPathClient, type ChatCompletionClient } from '../media/local-vlm.js';
import { ColdPathProcessor } from './cold-path.js';
import { JsonGroupMemberStore, type MemberStore } from './member-store.js';
import { JsonGroupMemoryStore, type MemoryStore } from './memory-store.js';
import { JsonProactiveHookStore, type ProactiveStore } from './proactive-store.js';

export interface GroupMemoryServiceDeps {
  config: Pick<Config, 'owner' | 'ownerAllowed' | 'chatting' | 'embedding' | 'memory' | 'coldPath'>;
  stateDir: string;
  embeddingClient?: EmbeddingClient;
  chatClient?: ChatCompletionClient;
  memoryStore?: MemoryStore;
  memberStore?: MemberStore;
  proactiveStore?: ProactiveStore;
  hasPendingOwner: () => boolean;
  secrets?: readonly string[];
  sensitivePaths?: readonly string[];
  now?: () => number;
}

export interface WakeMemoryContext {
  s_memory: number;
  d_affinity: number;
  memoryContext: string;
  memberRoster: string;
}

function extractGroupId(conversationId: string): string {
  return conversationId.startsWith('group:') ? conversationId.slice('group:'.length) : conversationId;
}

/**
 * Facade over L2 vector memory store, L3 member impression store, and async cold-path extraction.
 * Keeps `GroupAttentionCoordinator` decoupled from persistence, embedding encoding, and VLM lifecycle.
 */
export class GroupMemoryService {
  readonly memoryStore: MemoryStore;
  readonly memberStore: MemberStore;
  readonly proactiveStore?: ProactiveStore;
  readonly coldPath?: ColdPathProcessor;
  private readonly chatClient?: ChatCompletionClient;
  private observeChain = Promise.resolve();

  constructor(private readonly deps: GroupMemoryServiceDeps) {
    this.memoryStore = deps.memoryStore ?? new JsonGroupMemoryStore(deps.stateDir, {
      vectorDim: deps.config.memory.vectorDim,
      maxMemoriesPerGroup: deps.config.memory.maxMemoriesPerGroup,
      now: deps.now,
    });
    this.memberStore = deps.memberStore ?? new JsonGroupMemberStore(deps.stateDir, {
      lazyMinMessages: deps.config.memory.memberLazyMinMessages,
      secrets: deps.secrets,
      sensitivePaths: deps.sensitivePaths,
      now: deps.now,
    });
    this.proactiveStore = deps.proactiveStore ?? (
      deps.config.chatting.proactive.enabled || deps.config.coldPath.enabled
        ? new JsonProactiveHookStore(deps.stateDir, {
          vectorDim: deps.config.memory.vectorDim,
          activeWithinMs: deps.config.chatting.proactive.activeWithinMs,
          now: deps.now,
        })
        : undefined
    );
    this.chatClient = deps.chatClient ?? createColdPathClient(deps.config.coldPath);
    if (this.chatClient) {
      this.coldPath = new ColdPathProcessor(deps.stateDir, {
        config: deps.config.coldPath,
        embeddingModel: deps.config.embedding.model,
        embeddingClient: deps.embeddingClient,
        chatClient: this.chatClient,
        memoryStore: this.memoryStore,
        memberStore: this.memberStore,
        proactiveStore: this.proactiveStore,
        hasPendingOwner: deps.hasPendingOwner,
        secrets: deps.secrets,
        sensitivePaths: deps.sensitivePaths,
        now: deps.now,
      });
      this.coldPath.start();
    }
  }

  observeMessage(message: ChatMessage, direct: boolean): Promise<void> {
    if (message.audience !== 'group' || !message.senderId) return Promise.resolve();
    const task = this.observeChain.then(async () => {
      const groupId = extractGroupId(message.conversationId);
      const displayName = message.senderName || '群友';
      const ts = message.timestamp ?? (this.deps.now?.() ?? Date.now());
      await this.memberStore.observeActivity(groupId, message.senderId!, displayName, direct);

      if (this.coldPath) {
        const code = await this.memberStore.ensureMemberCode(groupId, message.senderId!);
        const replyToCode = message.replyTo?.senderId
          ? await this.memberStore.resolveMemberCode(groupId, message.replyTo.senderId)
          : (message.replyTo?.isSelf ? 'self' : undefined);
        await this.coldPath.enqueueMessage(groupId, {
          memberCode: code,
          displayName,
          text: message.text,
          timestamp: ts,
          ...(replyToCode ? {replyToCode} : {}),
        });
      }
    });
    this.observeChain = task.catch(() => {});
    return task;
  }

  observeBotReply(conversationId: string, text: string, timestamp?: number): Promise<void> {
    if (!this.coldPath) return Promise.resolve();
    const task = this.observeChain.then(async () => {
      const groupId = extractGroupId(conversationId);
      await this.coldPath!.enqueueMessage(groupId, {
        memberCode: 'self',
        displayName: '我',
        text,
        timestamp: timestamp ?? (this.deps.now?.() ?? Date.now()),
      });
    });
    this.observeChain = task.catch(() => {});
    return task;
  }

  async queryWakeContext(input: {
    conversationId: string;
    text: string;
    messageEmbedding?: readonly number[];
    senderIds: readonly string[];
    rosterIds: readonly string[];
  }): Promise<WakeMemoryContext> {
    await this.observeChain;
    if (!this.deps.config.memory.enabled) {
      return {s_memory: 0, d_affinity: 0, memoryContext: '', memberRoster: ''};
    }
    const groupId = extractGroupId(input.conversationId);
    const [memoryResult, d_affinity, memberRoster] = await Promise.all([
      this.memoryStore.search(
        groupId,
        input.text,
        input.messageEmbedding,
        this.deps.config.embedding.enabled ? this.deps.config.embedding.model : undefined,
        {topK: this.deps.config.memory.topK, minScore: this.deps.config.memory.minScore},
      ),
      this.memberStore.maxAffinityFor(groupId, input.senderIds),
      this.memberStore.formatPresentRoster(groupId, input.rosterIds, {
        maxMembers: this.deps.config.memory.maxRosterMembers,
        markOwnerInGroup: this.deps.config.chatting.markOwnerInGroup,
        ownerId: this.deps.config.owner,
        ownerAllowed: this.deps.config.ownerAllowed,
      }),
    ]);

    const memoryContext = memoryResult.hits.length > 0
      ? memoryResult.hits.map(hit => `- ${hit.record.summary}`).join('\n')
      : '';

    return {
      s_memory: Math.max(0, Math.min(1, memoryResult.maxSimilarity)),
      d_affinity,
      memoryContext,
      memberRoster,
    };
  }

  async flush(): Promise<void> {
    await this.observeChain;
    await Promise.all([
      this.memoryStore.flush(),
      this.memberStore.flush(),
      this.proactiveStore?.flush(),
    ]);
  }

  async dispose(): Promise<void> {
    await this.coldPath?.dispose();
    await this.flush();
    await this.chatClient?.dispose?.();
  }
}
