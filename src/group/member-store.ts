import { readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { writeAtomicFile } from '../atomic-file.js';
import { logFailure } from '../log.js';
import { hasCode, validId } from '../record.js';
import { containsSensitiveText } from '../sensitive.js';

export type FamiliarityTier = 'stranger' | 'familiar' | 'regular' | 'close';

const pendingObservationSchema = z.object({
  trait: z.string().trim().min(1),
  count: z.number().int().positive(),
  firstSeenAt: z.number().finite(),
  lastSeenAt: z.number().finite(),
});

const recentHookSchema = z.object({
  summary: z.string().trim().min(1),
  recordedAt: z.number().finite(),
});

const memberCardSchema = z.object({
  version: z.literal(1),
  qqId: z.string().min(1),
  memberCode: z.string().regex(/^#u\d+$/u),
  currentName: z.string().min(1),
  recentNames: z.array(z.string().min(1)).max(3).default([]),
  affinity: z.number().min(-1).max(1).default(0),
  familiarityTier: z.enum(['stranger', 'familiar', 'regular', 'close']).default('stranger'),
  pendingObservations: z.array(pendingObservationSchema).max(5).default([]),
  confirmedProfile: z.object({
    traits: z.array(z.string().trim().min(1)).max(4).default([]),
    relationshipNote: z.string().trim().optional(),
  }).default({traits: []}),
  recentHooks: z.array(recentHookSchema).max(2).default([]),
  recentColdBatches: z.array(z.string().min(1)).max(8).default([]),
  messageCount: z.number().int().nonnegative().default(0),
  interactionCount: z.number().int().nonnegative().default(0),
  lastSeenAt: z.number().finite(),
});

const memberCodesSchema = z.object({
  version: z.literal(1),
  nextId: z.number().int().positive().default(1),
  codes: z.record(z.string(), z.string().regex(/^#u\d+$/u)).default({}),
});

export type MemberImpressionCard = z.infer<typeof memberCardSchema>;

export interface ColdMemberUpdate {
  memberCode: string;
  affinityDelta?: number;
  observations?: readonly string[];
  relationshipNote?: string;
  hook?: string;
}

export interface RosterFormatOptions {
  maxMembers?: number;
  maxPerMemberChars?: number;
  maxTotalChars?: number;
  markOwnerInGroup?: boolean;
  ownerId?: string;
  ownerAllowed?: boolean;
}

export interface MemberStoreOptions {
  lazyMinMessages?: number;
  secrets?: readonly string[];
  sensitivePaths?: readonly string[];
  now?: () => number;
}

export interface MemberStore {
  observeActivity(groupId: string, qqId: string, displayName: string, interacted: boolean): Promise<void>;
  ensureMemberCode(groupId: string, qqId: string): Promise<string>;
  resolveMemberCode(groupId: string, qqId: string): Promise<string | undefined>;
  resolveQqId(groupId: string, memberCode: string): Promise<string | undefined>;
  getCard(groupId: string, qqId: string): Promise<MemberImpressionCard | undefined>;
  maxAffinityFor(groupId: string, qqIds: readonly string[]): Promise<number>;
  applyColdUpdates(groupId: string, updates: readonly ColdMemberUpdate[], batchKey?: string): Promise<number>;
  listCards?(groupId: string): Promise<MemberImpressionCard[]>;
  updateCard?(
    groupId: string,
    qqId: string,
    patch: {
      affinity?: number;
      traits?: readonly string[];
      relationshipNote?: string;
      removePendingTrait?: string;
    },
  ): Promise<MemberImpressionCard | undefined>;
  resetCard?(groupId: string, qqId: string): Promise<MemberImpressionCard | undefined>;
  deleteCard?(groupId: string, qqId: string): Promise<boolean>;
  formatPresentRoster(groupId: string, qqIds: readonly string[], options?: RosterFormatOptions): Promise<string>;
  flush(): Promise<void>;
}

const DEFAULT_LAZY_MIN_MESSAGES = 5;
const PENDING_EXPIRE_MS = 14 * 86_400_000;
const HOOK_EXPIRE_MS = 30 * 86_400_000;
const PROMOTION_COUNT_THRESHOLD = 2;

const PII_PATTERN = /(?:\b1[3-9]\d{9}\b|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-z]{2,}|\b\d{15,18}[0-9Xx]?\b|https?:\/\/)/iu;

function extractGroupId(conversationIdOrGroup: string): string {
  return conversationIdOrGroup.startsWith('group:')
    ? conversationIdOrGroup.slice('group:'.length)
    : conversationIdOrGroup;
}

function sanitizeCardText(
  raw: string,
  maxLen: number,
  secrets: readonly string[],
  sensitivePaths: readonly string[],
): string {
  const cleaned = raw.replace(/[\r\n]+/gu, ' ').replace(/\[/g, '［').replace(/\]/g, '］').trim();
  if (!cleaned || PII_PATTERN.test(cleaned)) return '';
  if (containsSensitiveText(cleaned, secrets, sensitivePaths)) return '';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen - 1).toWellFormed() + '…' : cleaned;
}

function computeFamiliarityTier(messageCount: number, interactionCount: number, affinity: number): FamiliarityTier {
  const score = messageCount * 0.25 + interactionCount * 2 + Math.max(0, affinity) * 4;
  if (interactionCount >= 8 && affinity >= 0.45 && score >= 25) return 'close';
  if (interactionCount >= 3 || score >= 10) return 'regular';
  if (interactionCount >= 1 || messageCount >= 5) return 'familiar';
  return 'stranger';
}

function normalizeTraitKey(value: string): string {
  return value.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Isolated per-`(groupId, qqId)` JSON repository for L3 group member impression cards.
 * Uses stable `#uN` local aliases for LLM prompts and enforces lazy creation + multi-mention trait promotion.
 */
export class JsonGroupMemberStore implements MemberStore {
  private readonly codeIndexCache = new Map<string, z.infer<typeof memberCodesSchema>>();
  private readonly inflightCodeLoads = new Map<string, Promise<z.infer<typeof memberCodesSchema>>>();
  private readonly cardCache = new Map<string, MemberImpressionCard | null>();
  private readonly inflightCardLoads = new Map<string, Promise<MemberImpressionCard | undefined>>();
  private readonly activityCounts = new Map<string, {messages: number; interactions: number; displayName: string}>();
  private readonly lazyMinMessages: number;
  private readonly secrets: readonly string[];
  private readonly sensitivePaths: readonly string[];
  private readonly now: () => number;
  private writes = Promise.resolve();

  constructor(
    private readonly stateDir: string,
    options: MemberStoreOptions = {},
  ) {
    this.lazyMinMessages = options.lazyMinMessages ?? DEFAULT_LAZY_MIN_MESSAGES;
    this.secrets = options.secrets ?? [];
    this.sensitivePaths = options.sensitivePaths ?? [];
    this.now = options.now ?? (() => Date.now());
  }

  private groupDir(groupId: string): string {
    return path.join(this.stateDir, 'chatting', 'groups', extractGroupId(groupId));
  }

  private codesFile(groupId: string): string {
    return path.join(this.groupDir(groupId), 'member-codes.json');
  }

  private cardFile(groupId: string, qqId: string): string {
    return path.join(this.groupDir(groupId), 'members', `${qqId}.json`);
  }

  private keyFor(groupId: string, qqId: string): string {
    return `${extractGroupId(groupId)}:${qqId}`;
  }

  private async loadCodes(groupId: string): Promise<z.infer<typeof memberCodesSchema>> {
    const gid = extractGroupId(groupId);
    const cached = this.codeIndexCache.get(gid);
    if (cached) return cached;
    const inflight = this.inflightCodeLoads.get(gid);
    if (inflight) return inflight;

    const promise = (async () => {
      let data: z.infer<typeof memberCodesSchema> = {version: 1, nextId: 1, codes: {}};
      try {
        const raw = await readFile(this.codesFile(gid), 'utf8');
        data = memberCodesSchema.parse(JSON.parse(raw.replace(/^\uFEFF/, '')));
      } catch (error) {
        if (!hasCode(error, 'ENOENT')) {
          logFailure('warn', 'group_member_codes_read_failed', 'load_member_codes', error, 'invalid_config');
        }
      }
      this.codeIndexCache.set(gid, data);
      return data;
    })().finally(() => {
      this.inflightCodeLoads.delete(gid);
    });
    this.inflightCodeLoads.set(gid, promise);
    return promise;
  }

  private persistCodes(groupId: string, data: z.infer<typeof memberCodesSchema>): Promise<void> {
    const gid = extractGroupId(groupId);
    const snapshot = structuredClone(data);
    const task = this.writes.then(() =>
      writeAtomicFile(this.codesFile(gid), JSON.stringify(snapshot, null, 2) + '\n'),
    );
    this.writes = task.catch(error => {
      logFailure('warn', 'group_member_codes_write_failed', 'save_member_codes', error);
    });
    return task;
  }

  private async loadCard(groupId: string, qqId: string): Promise<MemberImpressionCard | undefined> {
    if (!validId(qqId)) return undefined;
    const cacheKey = this.keyFor(groupId, qqId);
    if (this.cardCache.has(cacheKey)) {
      return this.cardCache.get(cacheKey) ?? undefined;
    }
    const inflight = this.inflightCardLoads.get(cacheKey);
    if (inflight) return inflight;

    const promise = (async () => {
      let card: MemberImpressionCard | null = null;
      try {
        const raw = await readFile(this.cardFile(groupId, qqId), 'utf8');
        card = memberCardSchema.parse(JSON.parse(raw.replace(/^\uFEFF/, '')));
      } catch (error) {
        if (!hasCode(error, 'ENOENT')) {
          logFailure('warn', 'group_member_card_read_failed', 'load_member_card', error, 'invalid_config');
        }
      }
      this.cardCache.set(cacheKey, card);
      return card ?? undefined;
    })().finally(() => {
      this.inflightCardLoads.delete(cacheKey);
    });
    this.inflightCardLoads.set(cacheKey, promise);
    return promise;
  }

  private persistCard(groupId: string, card: MemberImpressionCard): Promise<void> {
    const snapshot = structuredClone(card);
    const task = this.writes.then(() =>
      writeAtomicFile(this.cardFile(groupId, card.qqId), JSON.stringify(snapshot, null, 2) + '\n'),
    );
    this.writes = task.catch(error => {
      logFailure('warn', 'group_member_card_write_failed', 'save_member_card', error);
    });
    return task;
  }

  async resolveMemberCode(groupId: string, qqId: string): Promise<string | undefined> {
    if (!validId(qqId)) return undefined;
    const index = await this.loadCodes(groupId);
    return index.codes[qqId];
  }

  async resolveQqId(groupId: string, memberCode: string): Promise<string | undefined> {
    const clean = memberCode.trim();
    if (!clean) return undefined;
    const index = await this.loadCodes(groupId);
    for (const [qqId, code] of Object.entries(index.codes)) {
      if (code === clean) return qqId;
    }
    return undefined;
  }

  async ensureMemberCode(groupId: string, qqId: string): Promise<string> {
    if (!validId(qqId)) return '#u0';
    const index = await this.loadCodes(groupId);
    const existing = index.codes[qqId];
    if (existing) return existing;
    const code = `#u${index.nextId++}`;
    index.codes[qqId] = code;
    await this.persistCodes(groupId, index);
    return code;
  }

  private updateDisplayName(card: MemberImpressionCard, displayName: string): void {
    const clean = sanitizeCardText(displayName, 32, this.secrets, this.sensitivePaths);
    if (!clean || clean === card.currentName) return;
    card.recentNames = [card.currentName, ...card.recentNames.filter(n => n !== card.currentName && n !== clean)].slice(0, 3);
    card.currentName = clean;
  }

  async observeActivity(groupId: string, qqId: string, displayName: string, interacted: boolean): Promise<void> {
    if (!validId(qqId)) return;
    const currentNow = this.now();
    const safeName = sanitizeCardText(displayName, 32, this.secrets, this.sensitivePaths) || '群友';
    const existing = await this.loadCard(groupId, qqId);

    if (existing) {
      existing.messageCount += 1;
      if (interacted) existing.interactionCount += 1;
      existing.lastSeenAt = currentNow;
      this.updateDisplayName(existing, safeName);
      existing.familiarityTier = computeFamiliarityTier(
        existing.messageCount,
        existing.interactionCount,
        existing.affinity,
      );
      await this.persistCard(groupId, existing);
      return;
    }

    const key = this.keyFor(groupId, qqId);
    const counter = this.activityCounts.get(key) ?? {messages: 0, interactions: 0, displayName: safeName};
    counter.messages += 1;
    if (interacted) counter.interactions += 1;
    counter.displayName = safeName;
    this.activityCounts.set(key, counter);

    if (!interacted && counter.messages < this.lazyMinMessages) {
      return;
    }

    const code = await this.ensureMemberCode(groupId, qqId);
    const created: MemberImpressionCard = {
      version: 1,
      qqId,
      memberCode: code,
      currentName: counter.displayName,
      recentNames: [],
      affinity: 0,
      familiarityTier: computeFamiliarityTier(counter.messages, counter.interactions, 0),
      pendingObservations: [],
      confirmedProfile: {traits: []},
      recentHooks: [],
      recentColdBatches: [],
      messageCount: counter.messages,
      interactionCount: counter.interactions,
      lastSeenAt: currentNow,
    };
    this.cardCache.set(key, created);
    this.activityCounts.delete(key);
    await this.persistCard(groupId, created);
  }

  async getCard(groupId: string, qqId: string): Promise<MemberImpressionCard | undefined> {
    return this.loadCard(groupId, qqId);
  }

  async maxAffinityFor(groupId: string, qqIds: readonly string[]): Promise<number> {
    let best = 0;
    let found = false;
    for (const qqId of qqIds) {
      const card = await this.loadCard(groupId, qqId);
      if (!card) continue;
      if (!found || card.affinity > best) {
        best = card.affinity;
        found = true;
      }
    }
    return found ? best : 0;
  }

  async applyColdUpdates(groupId: string, updates: readonly ColdMemberUpdate[], batchKey?: string): Promise<number> {
    if (updates.length === 0) return 0;
    const index = await this.loadCodes(groupId);
    const codeToQq = new Map<string, string>();
    for (const [qqId, code] of Object.entries(index.codes)) {
      codeToQq.set(code, qqId);
    }

    const cleanBatchKey = batchKey?.trim() || undefined;
    const currentNow = this.now();
    let updatedCount = 0;

    for (const update of updates) {
      const qqId = codeToQq.get(update.memberCode.trim());
      if (!qqId) continue;

      let card = await this.loadCard(groupId, qqId);
      if (!card) {
        const counter = this.activityCounts.get(this.keyFor(groupId, qqId));
        if (!counter || counter.messages < 2) continue;
        card = {
          version: 1,
          qqId,
          memberCode: update.memberCode.trim(),
          currentName: counter.displayName,
          recentNames: [],
          affinity: 0,
          familiarityTier: computeFamiliarityTier(counter.messages, counter.interactions, 0),
          pendingObservations: [],
          confirmedProfile: {traits: []},
          recentHooks: [],
          recentColdBatches: [],
          messageCount: counter.messages,
          interactionCount: counter.interactions,
          lastSeenAt: currentNow,
        };
        this.cardCache.set(this.keyFor(groupId, qqId), card);
        this.activityCounts.delete(this.keyFor(groupId, qqId));
      }

      if (cleanBatchKey && card.recentColdBatches.includes(cleanBatchKey)) {
        continue;
      }

      let dirty = false;
      if (typeof update.affinityDelta === 'number' && Number.isFinite(update.affinityDelta) && update.affinityDelta !== 0) {
        const delta = clamp(update.affinityDelta, -0.15, 0.15);
        card.affinity = Number(clamp(card.affinity + delta, -1, 1).toFixed(4));
        card.familiarityTier = computeFamiliarityTier(card.messageCount, card.interactionCount, card.affinity);
        dirty = true;
      }

      // Prune stale pending observations before evaluating promotions
      card.pendingObservations = card.pendingObservations.filter(p => currentNow - p.lastSeenAt <= PENDING_EXPIRE_MS);

      const batchSeenKeys = new Set<string>();
      for (const rawObs of update.observations ?? []) {
        const cleanObs = sanitizeCardText(rawObs, 28, this.secrets, this.sensitivePaths);
        const key = normalizeTraitKey(cleanObs);
        if (!cleanObs || !key || batchSeenKeys.has(key)) continue;
        batchSeenKeys.add(key);

        if (card.confirmedProfile.traits.some(t => normalizeTraitKey(t) === key)) {
          continue;
        }
        const pendingIdx = card.pendingObservations.findIndex(p => normalizeTraitKey(p.trait) === key);
        if (pendingIdx >= 0) {
          const item = card.pendingObservations[pendingIdx]!;
          item.count += 1;
          item.lastSeenAt = currentNow;
          if (item.count >= PROMOTION_COUNT_THRESHOLD) {
            card.pendingObservations.splice(pendingIdx, 1);
            card.confirmedProfile.traits = [...card.confirmedProfile.traits, item.trait].slice(-4);
          }
          dirty = true;
        } else {
          card.pendingObservations.push({
            trait: cleanObs,
            count: 1,
            firstSeenAt: currentNow,
            lastSeenAt: currentNow,
          });
          if (card.pendingObservations.length > 5) {
            card.pendingObservations.sort((a, b) => b.count - a.count || b.lastSeenAt - a.lastSeenAt);
            card.pendingObservations.length = 5;
          }
          dirty = true;
        }
      }

      if (update.relationshipNote) {
        const cleanNote = sanitizeCardText(update.relationshipNote, 28, this.secrets, this.sensitivePaths);
        if (cleanNote && cleanNote !== card.confirmedProfile.relationshipNote) {
          card.confirmedProfile.relationshipNote = cleanNote;
          dirty = true;
        }
      }

      card.recentHooks = card.recentHooks.filter(h => currentNow - h.recordedAt <= HOOK_EXPIRE_MS);
      if (update.hook) {
        const cleanHook = sanitizeCardText(update.hook, 36, this.secrets, this.sensitivePaths);
        if (cleanHook && !card.recentHooks.some(h => normalizeTraitKey(h.summary) === normalizeTraitKey(cleanHook))) {
          card.recentHooks = [...card.recentHooks, {summary: cleanHook, recordedAt: currentNow}].slice(-2);
          dirty = true;
        }
      }

      if (dirty) {
        if (cleanBatchKey) {
          card.recentColdBatches = [...card.recentColdBatches, cleanBatchKey].slice(-8);
        }
        try {
          await this.persistCard(groupId, card);
        } catch (error) {
          this.cardCache.delete(this.keyFor(groupId, qqId));
          throw error;
        }
        updatedCount++;
      }
    }

    return updatedCount;
  }

  async formatPresentRoster(
    groupId: string,
    qqIds: readonly string[],
    options: RosterFormatOptions = {},
  ): Promise<string> {
    const maxMembers = options.maxMembers ?? 4;
    const maxPerMemberChars = options.maxPerMemberChars ?? 80;
    const maxTotalChars = options.maxTotalChars ?? 350;
    const uniqueIds = [...new Set(qqIds)].filter(id => validId(id));
    if (uniqueIds.length === 0) return '';

    const cards: MemberImpressionCard[] = [];
    for (const qqId of uniqueIds) {
      const card = await this.loadCard(groupId, qqId);
      if (card) cards.push(card);
    }
    if (cards.length === 0) return '';

    cards.sort((a, b) => b.interactionCount - a.interactionCount || b.lastSeenAt - a.lastSeenAt);
    const lines: string[] = [];
    let used = 0;

    for (const card of cards.slice(0, maxMembers)) {
      const isOwner = Boolean(options.markOwnerInGroup && options.ownerAllowed && card.qqId === options.ownerId);
      const header = `${card.currentName}${isOwner ? '(主人)' : ''}${card.memberCode}`;
      const details: string[] = [];
      if (card.confirmedProfile.traits.length > 0) {
        details.push(card.confirmedProfile.traits.join('、'));
      }
      if (card.confirmedProfile.relationshipNote) {
        details.push(card.confirmedProfile.relationshipNote);
      }
      const latestHook = card.recentHooks[card.recentHooks.length - 1];
      if (latestHook) {
        details.push(`近期:${latestHook.summary}`);
      }
      if (details.length === 0 && !isOwner) {
        continue;
      }
      const rawLine = details.length > 0 ? `- ${header}：${details.join('；')}` : `- ${header}`;
      const line = rawLine.length > maxPerMemberChars
        ? rawLine.slice(0, maxPerMemberChars - 1).toWellFormed() + '…'
        : rawLine;
      if (lines.length > 0 && used + line.length + 1 > maxTotalChars) break;
      lines.push(line);
      used += line.length + 1;
    }

    return lines.join('\n');
  }

  async listCards(groupId: string): Promise<MemberImpressionCard[]> {
    const gid = extractGroupId(groupId);
    const qqIds = new Set<string>();
    const prefix = `${gid}:`;
    for (const [key, cached] of this.cardCache) {
      if (key.startsWith(prefix) && cached) {
        qqIds.add(key.slice(prefix.length));
      }
    }
    try {
      const entries = await readdir(path.join(this.groupDir(gid), 'members'), {withFileTypes: true});
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const qqId = entry.name.slice(0, -'.json'.length);
        if (validId(qqId)) qqIds.add(qqId);
      }
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) {
        logFailure('warn', 'group_member_cards_scan_failed', 'list_member_cards', error);
      }
    }
    const cards: MemberImpressionCard[] = [];
    for (const qqId of qqIds) {
      const card = await this.loadCard(gid, qqId);
      if (card) cards.push(structuredClone(card));
    }
    cards.sort((a, b) => b.interactionCount - a.interactionCount || b.lastSeenAt - a.lastSeenAt);
    return cards;
  }

  async updateCard(
    groupId: string,
    qqId: string,
    patch: {
      affinity?: number;
      traits?: readonly string[];
      relationshipNote?: string;
      removePendingTrait?: string;
    },
  ): Promise<MemberImpressionCard | undefined> {
    if (!validId(qqId)) return undefined;
    const gid = extractGroupId(groupId);
    const card = await this.loadCard(gid, qqId);
    if (!card) return undefined;

    if (typeof patch.affinity === 'number' && Number.isFinite(patch.affinity)) {
      card.affinity = Number(clamp(patch.affinity, -1, 1).toFixed(4));
      card.familiarityTier = computeFamiliarityTier(card.messageCount, card.interactionCount, card.affinity);
    }
    if (patch.traits !== undefined) {
      const deduped: string[] = [];
      const seen = new Set<string>();
      for (const raw of patch.traits) {
        const clean = sanitizeCardText(raw, 28, this.secrets, this.sensitivePaths);
        const key = normalizeTraitKey(clean);
        if (!clean || !key || seen.has(key)) continue;
        seen.add(key);
        deduped.push(clean);
        if (deduped.length >= 4) break;
      }
      card.confirmedProfile.traits = deduped;
    }
    if (patch.relationshipNote !== undefined) {
      const cleanNote = sanitizeCardText(patch.relationshipNote, 28, this.secrets, this.sensitivePaths);
      card.confirmedProfile.relationshipNote = cleanNote || undefined;
    }
    if (patch.removePendingTrait !== undefined) {
      const targetKey = normalizeTraitKey(patch.removePendingTrait);
      card.pendingObservations = card.pendingObservations.filter(
        p => p.trait !== patch.removePendingTrait && normalizeTraitKey(p.trait) !== targetKey,
      );
    }

    try {
      await this.persistCard(gid, card);
    } catch (error) {
      this.cardCache.delete(this.keyFor(gid, qqId));
      throw error;
    }
    return structuredClone(card);
  }

  async resetCard(groupId: string, qqId: string): Promise<MemberImpressionCard | undefined> {
    if (!validId(qqId)) return undefined;
    const gid = extractGroupId(groupId);
    const card = await this.loadCard(gid, qqId);
    if (!card) return undefined;
    card.affinity = 0;
    card.familiarityTier = computeFamiliarityTier(card.messageCount, card.interactionCount, 0);
    card.pendingObservations = [];
    card.confirmedProfile = {traits: []};
    card.recentHooks = [];
    card.recentColdBatches = [];
    try {
      await this.persistCard(gid, card);
    } catch (error) {
      this.cardCache.delete(this.keyFor(gid, qqId));
      throw error;
    }
    return structuredClone(card);
  }

  async deleteCard(groupId: string, qqId: string): Promise<boolean> {
    if (!validId(qqId)) return false;
    const gid = extractGroupId(groupId);
    const existing = await this.loadCard(gid, qqId);
    const cacheKey = this.keyFor(gid, qqId);
    this.cardCache.set(cacheKey, null);
    const task = this.writes.then(() => rm(this.cardFile(gid, qqId), {force: true}));
    this.writes = task.catch(error => {
      logFailure('warn', 'group_member_card_delete_failed', 'delete_member_card', error);
    });
    await task;
    return Boolean(existing);
  }

  flush(): Promise<void> {
    return this.writes.then(() => undefined, () => undefined);
  }
}
