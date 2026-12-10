import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { ChattingMode, Config } from '../config.js';
import { extractAllowGroups } from '../config-settings.js';
import { isRecord, validId } from '../record.js';
import type { GroupAttentionCoordinator, WakeDecisionTrace } from './coordinator.js';
import { JsonGroupMemberStore, type MemberImpressionCard, type MemberStore } from './member-store.js';
import { JsonGroupMemoryStore, type GroupMemoryRecord, type MemoryStore } from './memory-store.js';
import { GroupOcoController } from './oco.js';
import { JsonProactiveHookStore, type ProactiveHook, type ProactiveStore } from './proactive-store.js';

export const memoryMutationSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('delete_memory'),
    groupId: z.string().refine(validId),
    memoryId: z.string().trim().min(1),
  }),
  z.object({
    action: z.literal('clear_memories'),
    groupId: z.string().refine(validId),
  }),
  z.object({
    action: z.literal('update_member'),
    groupId: z.string().refine(validId),
    qqId: z.string().refine(validId),
    affinity: z.number().min(-1).max(1).finite().optional(),
    traits: z.array(z.string().trim().min(1).max(32)).max(4).optional(),
    relationshipNote: z.string().trim().max(40).optional(),
  }),
  z.object({
    action: z.literal('remove_member_pending'),
    groupId: z.string().refine(validId),
    qqId: z.string().refine(validId),
    trait: z.string().trim().min(1),
  }),
  z.object({
    action: z.literal('reset_member'),
    groupId: z.string().refine(validId),
    qqId: z.string().refine(validId),
  }),
  z.object({
    action: z.literal('delete_member'),
    groupId: z.string().refine(validId),
    qqId: z.string().refine(validId),
  }),
  z.object({
    action: z.literal('remove_hook'),
    groupId: z.string().refine(validId),
    hookId: z.string().trim().min(1),
  }),
  z.object({
    action: z.literal('clear_proactive_backoff'),
    groupId: z.string().refine(validId),
  }),
  z.object({
    action: z.literal('clear_closure_cooldown'),
    groupId: z.string().refine(validId),
  }),
]);

export type MemoryMutation = z.infer<typeof memoryMutationSchema>;

export interface GroupDiagnosticsEntry {
  groupId: string;
  configuredMode: ChattingMode;
  effectiveMode: ChattingMode;
  passiveWindowCount10m: number;
  oco: {
    lambda: number;
    updatedAt: number;
    closureCooldownUntil: number;
    lastBotReplyAt: number;
    thresholdBias: number;
    hasPendingObservation: boolean;
  };
  proactive: {
    enabled: boolean;
    lastInitiatedAt: number;
    dailyCount: number;
    dayKey: string;
    silenceBackoffUntil: number;
    pendingOutcome?: {summary: string; initiatedAt: number; observeUntil: number};
    pendingHooksCount: number;
  };
}

export interface DiagnosticsSnapshot {
  updatedAt: number;
  live: boolean;
  ownerBusy: boolean;
  groups: GroupDiagnosticsEntry[];
  recentDecisions: WakeDecisionTrace[];
  models: {
    imageMode: string;
    embeddingEnabled: boolean;
    embeddingModel: string;
    embeddingManaged: boolean;
    coldPathEnabled: boolean;
    coldPathModel: string;
    coldPathManaged: boolean;
  };
}

export interface PublicGroupMemory {
  id: string;
  kind: GroupMemoryRecord['kind'];
  summary: string;
  tags: string[];
  salience: number;
  createdAt: number;
  updatedAt: number;
  hits: number;
}

export interface GroupMemoryInspection {
  groupId: string;
  memories: PublicGroupMemory[];
  members: MemberImpressionCard[];
  proactive: {
    lastInitiatedAt: number;
    dailyCount: number;
    dayKey: string;
    silenceBackoffUntil: number;
    pendingOutcome?: {hookId?: string; summary: string; initiatedAt: number; observeUntil: number};
    pendingHooks: ProactiveHook[];
    recentInitiations: Array<{text: string; createdAt: number}>;
  };
}

export interface GroupAdminDeps {
  stateDir: string;
  configFile: string;
  config?: Config;
  coordinator?: GroupAttentionCoordinator;
  hasPendingOwner?: () => boolean;
  secrets?: readonly string[];
  sensitivePaths?: readonly string[];
  now?: () => number;
}

async function readConfiguredAllowGroups(configFile: string): Promise<string[]> {
  try {
    const raw: unknown = JSON.parse((await readFile(configFile, 'utf8')).replace(/^\uFEFF/u, ''));
    return isRecord(raw) ? extractAllowGroups(raw) : [];
  } catch {
    return [];
  }
}

/**
 * Shared diagnostics & memory/impression management facade.
 * Uses live in-memory coordinator stores when running inside `bridge.js`, and lazily falls back
 * to direct JSON stores on disk when inspected offline or when optional subsystems are disabled.
 */
export class GroupAdminService {
  private readonly now: () => number;
  private fallbackOco?: GroupOcoController;
  private fallbackMemory?: JsonGroupMemoryStore;
  private fallbackMember?: JsonGroupMemberStore;
  private fallbackProactive?: JsonProactiveHookStore;

  constructor(private readonly deps: GroupAdminDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  private getOco(): GroupOcoController {
    if (this.deps.coordinator) return this.deps.coordinator.oco;
    this.fallbackOco ??= new GroupOcoController(this.deps.stateDir, this.now);
    return this.fallbackOco;
  }

  private getMemoryStore(): MemoryStore {
    const live = this.deps.coordinator?.memoryService?.memoryStore;
    if (live?.deleteMemory && live.clearGroup) return live;
    this.fallbackMemory ??= new JsonGroupMemoryStore(this.deps.stateDir, {
      vectorDim: this.deps.config?.memory.vectorDim,
      maxMemoriesPerGroup: this.deps.config?.memory.maxMemoriesPerGroup,
      now: this.now,
    });
    return this.fallbackMemory;
  }

  private getMemberStore(): MemberStore {
    const live = this.deps.coordinator?.memoryService?.memberStore;
    if (live?.listCards && live.updateCard && live.resetCard && live.deleteCard) return live;
    this.fallbackMember ??= new JsonGroupMemberStore(this.deps.stateDir, {
      lazyMinMessages: this.deps.config?.memory.memberLazyMinMessages,
      secrets: this.deps.secrets,
      sensitivePaths: this.deps.sensitivePaths,
      now: this.now,
    });
    return this.fallbackMember;
  }

  private getProactiveStore(): ProactiveStore {
    const live = this.deps.coordinator?.proactiveStore ?? this.deps.coordinator?.memoryService?.proactiveStore;
    if (live?.clearSilenceBackoff) return live;
    this.fallbackProactive ??= new JsonProactiveHookStore(this.deps.stateDir, {
      vectorDim: this.deps.config?.memory.vectorDim,
      activeWithinMs: this.deps.config?.chatting.proactive.activeWithinMs,
      now: this.now,
    });
    return this.fallbackProactive;
  }

  private configuredMode(groupId: string): ChattingMode {
    return this.deps.config?.chatting.groupModes[groupId] ?? this.deps.config?.chatting.mode ?? 'mentionOnly';
  }

  async snapshotDiagnostics(): Promise<DiagnosticsSnapshot> {
    const oco = this.getOco();
    const proactiveStore = this.getProactiveStore();
    const [allowGroups, ocoGroups, hookGroups] = await Promise.all([
      readConfiguredAllowGroups(this.deps.configFile),
      oco.listKnownGroupIds(),
      proactiveStore.listGroupIds(),
    ]);
    const allGroupIds = new Set<string>([
      ...allowGroups,
      ...ocoGroups,
      ...hookGroups,
      ...(this.deps.coordinator?.listLiveGroupIds() ?? []),
    ]);

    const groups: GroupDiagnosticsEntry[] = [];
    for (const gid of [...allGroupIds].filter(validId).sort()) {
      const runtime = this.deps.coordinator?.getGroupRuntimeInfo(gid);
      const configuredMode = runtime?.configuredMode ?? this.configuredMode(gid);
      const effectiveMode = runtime?.effectiveMode ?? configuredMode;
      const [ocoState, hookState] = await Promise.all([
        oco.getGroupSnapshot(gid, configuredMode),
        proactiveStore.getState(gid),
      ]);
      groups.push({
        groupId: gid,
        configuredMode,
        effectiveMode,
        passiveWindowCount10m: runtime?.passiveWindowCount10m ?? 0,
        oco: {
          lambda: Number(ocoState.lambda.toFixed(4)),
          updatedAt: ocoState.updatedAt,
          closureCooldownUntil: ocoState.closureCooldownUntil,
          lastBotReplyAt: ocoState.lastBotReplyAt,
          thresholdBias: Number(ocoState.thresholdBias.toFixed(4)),
          hasPendingObservation: Boolean(ocoState.pendingObservation && !ocoState.pendingObservation.resolved),
        },
        proactive: {
          enabled: Boolean(this.deps.config?.chatting.proactive.enabled),
          lastInitiatedAt: hookState.lastInitiatedAt,
          dailyCount: hookState.dailyCount,
          dayKey: hookState.dayKey,
          silenceBackoffUntil: hookState.silenceBackoffUntil,
          pendingOutcome: hookState.pendingOutcome ? {
            summary: hookState.pendingOutcome.summary,
            initiatedAt: hookState.pendingOutcome.initiatedAt,
            observeUntil: hookState.pendingOutcome.observeUntil,
          } : undefined,
          pendingHooksCount: hookState.pendingHooks.length,
        },
      });
    }

    return {
      updatedAt: this.now(),
      live: Boolean(this.deps.coordinator),
      ownerBusy: this.deps.hasPendingOwner?.() ?? false,
      groups,
      recentDecisions: [...(this.deps.coordinator?.getRecentDecisions() ?? [])].reverse(),
      models: {
        imageMode: this.deps.config?.media.imageMode ?? 'multimodal',
        embeddingEnabled: Boolean(this.deps.config?.embedding.enabled),
        embeddingModel: this.deps.config?.embedding.model ?? '',
        embeddingManaged: Boolean(this.deps.config?.embedding.managedProcess.enabled),
        coldPathEnabled: Boolean(this.deps.config?.coldPath.enabled),
        coldPathModel: this.deps.config?.coldPath.model ?? '',
        coldPathManaged: Boolean(this.deps.config?.coldPath.managedProcess.enabled),
      },
    };
  }

  async inspectGroupMemory(groupId: string): Promise<GroupMemoryInspection> {
    if (!validId(groupId)) throw new Error('无效群号');
    const memoryStore = this.getMemoryStore();
    const memberStore = this.getMemberStore();
    const proactiveStore = this.getProactiveStore();

    const [rawMemories, members, hookState] = await Promise.all([
      memoryStore.list(groupId),
      memberStore.listCards ? memberStore.listCards(groupId) : Promise.resolve([]),
      proactiveStore.getState(groupId),
    ]);

    return {
      groupId,
      memories: [...rawMemories]
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map(m => ({
          id: m.id,
          kind: m.kind,
          summary: m.summary,
          tags: [...m.tags],
          salience: m.salience,
          createdAt: m.createdAt,
          updatedAt: m.updatedAt,
          hits: m.hits,
        })),
      members,
      proactive: {
        lastInitiatedAt: hookState.lastInitiatedAt,
        dailyCount: hookState.dailyCount,
        dayKey: hookState.dayKey,
        silenceBackoffUntil: hookState.silenceBackoffUntil,
        ...(hookState.pendingOutcome ? {pendingOutcome: hookState.pendingOutcome} : {}),
        pendingHooks: [...hookState.pendingHooks],
        recentInitiations: hookState.recentInitiations.map(item => ({
          text: item.text,
          createdAt: item.createdAt,
        })),
      },
    };
  }

  async mutateGroupMemory(rawAction: unknown): Promise<{changed: boolean}> {
    const mutation = memoryMutationSchema.parse(rawAction);
    const gid = mutation.groupId;

    switch (mutation.action) {
      case 'delete_memory': {
        const store = this.getMemoryStore();
        return {changed: store.deleteMemory ? await store.deleteMemory(gid, mutation.memoryId) : false};
      }
      case 'clear_memories': {
        const store = this.getMemoryStore();
        const removed = store.clearGroup ? await store.clearGroup(gid) : 0;
        return {changed: removed > 0};
      }
      case 'update_member': {
        const store = this.getMemberStore();
        const updated = store.updateCard
          ? await store.updateCard(gid, mutation.qqId, {
            affinity: mutation.affinity,
            traits: mutation.traits,
            relationshipNote: mutation.relationshipNote,
          })
          : undefined;
        return {changed: Boolean(updated)};
      }
      case 'remove_member_pending': {
        const store = this.getMemberStore();
        const updated = store.updateCard
          ? await store.updateCard(gid, mutation.qqId, {removePendingTrait: mutation.trait})
          : undefined;
        return {changed: Boolean(updated)};
      }
      case 'reset_member': {
        const store = this.getMemberStore();
        const updated = store.resetCard ? await store.resetCard(gid, mutation.qqId) : undefined;
        return {changed: Boolean(updated)};
      }
      case 'delete_member': {
        const store = this.getMemberStore();
        return {changed: store.deleteCard ? await store.deleteCard(gid, mutation.qqId) : false};
      }
      case 'remove_hook': {
        const store = this.getProactiveStore();
        return {changed: await store.removeHook(gid, mutation.hookId)};
      }
      case 'clear_proactive_backoff': {
        const store = this.getProactiveStore();
        return {changed: store.clearSilenceBackoff ? await store.clearSilenceBackoff(gid) : false};
      }
      case 'clear_closure_cooldown': {
        const oco = this.getOco();
        return {changed: await oco.clearClosureCooldown(gid, this.configuredMode(gid))};
      }
    }
  }
}
