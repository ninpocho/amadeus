import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { writeAtomicFile } from '../atomic-file.js';
import { logFailure } from '../log.js';
import { cosineSimilarity, normalizeVector } from '../media/embedding.js';
import { hasCode } from '../record.js';

export type GroupMemoryKind = 'event' | 'slang' | 'fact';

const memoryRecordSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['event', 'slang', 'fact']).default('event'),
  summary: z.string().trim().min(1),
  tags: z.array(z.string().trim().min(1)).max(8).default([]),
  salience: z.number().min(0.05).max(1).default(0.5),
  embeddingB64: z.string().optional(),
  modelSpace: z.string().optional(),
  dim: z.number().int().positive().optional(),
  createdAt: z.number().finite(),
  updatedAt: z.number().finite(),
  hits: z.number().int().nonnegative().default(0),
});

const groupMemoriesFileSchema = z.object({
  version: z.literal(1),
  memories: z.array(memoryRecordSchema),
});

export type GroupMemoryRecord = z.infer<typeof memoryRecordSchema>;

export interface MemoryDraft {
  summary: string;
  kind?: GroupMemoryKind;
  tags?: readonly string[];
  salience?: number;
  vector?: readonly number[];
  modelSpace?: string;
}

export interface MemoryHit {
  record: GroupMemoryRecord;
  score: number;
  mode: 'vector' | 'lexical';
}

export interface MemorySearchResult {
  maxSimilarity: number;
  hits: MemoryHit[];
}

export interface MemoryStoreOptions {
  vectorDim?: number;
  maxMemoriesPerGroup?: number;
  now?: () => number;
}

export interface MemoryStore {
  search(
    groupId: string,
    queryText: string,
    queryVector: readonly number[] | undefined,
    modelSpace: string | undefined,
    options: {topK: number; minScore: number},
  ): Promise<MemorySearchResult>;
  upsertBatch(groupId: string, drafts: readonly MemoryDraft[]): Promise<number>;
  list(groupId: string): Promise<readonly GroupMemoryRecord[]>;
  deleteMemory?(groupId: string, memoryId: string): Promise<boolean>;
  clearGroup?(groupId: string): Promise<number>;
  flush(): Promise<void>;
}

/** Encode a dense vector into compact little-endian Float32 Base64 (4 bytes per dimension). */
export function encodeFloat32Base64(vector: readonly number[]): string {
  if (vector.length === 0) return '';
  const f32 = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i++) {
    f32[i] = vector[i] ?? 0;
  }
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength).toString('base64');
}

/** Decode a Float32 Base64 string back to a number array; returns empty array on corruption. */
export function decodeFloat32Base64(encoded: string | undefined): number[] {
  if (!encoded) return [];
  const buf = Buffer.from(encoded, 'base64');
  if (buf.byteLength === 0 || buf.byteLength % 4 !== 0) return [];
  const view = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  return Array.from(view);
}

/** Truncate (for Matryoshka embeddings) and L2-normalize to `targetDim`. */
export function prepareMemoryVector(vector: readonly number[] | undefined, targetDim: number): number[] {
  if (!vector || vector.length === 0) return [];
  const sliced = vector.length > targetDim ? vector.slice(0, targetDim) : vector;
  return normalizeVector(sliced);
}

export function buildModelSpace(model: string, dim: number): string {
  return `${model.trim() || 'default'}#${dim}`;
}

function charBigrams(text: string): Set<string> {
  const cleaned = text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const set = new Set<string>();
  if (cleaned.length <= 1) {
    if (cleaned) set.add(cleaned);
    return set;
  }
  for (let i = 0; i < cleaned.length - 1; i++) {
    set.add(cleaned.slice(i, i + 2));
  }
  return set;
}

/** Dice similarity over character 2-grams for cross-model or no-embedding fallback. */
export function bigramSimilarity(a: string, b: string): number {
  const setA = charBigrams(a);
  const setB = charBigrams(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let overlap = 0;
  for (const gram of setA) {
    if (setB.has(gram)) overlap++;
  }
  return (2 * overlap) / (setA.size + setB.size);
}

function extractGroupId(conversationIdOrGroup: string): string {
  return conversationIdOrGroup.startsWith('group:')
    ? conversationIdOrGroup.slice('group:'.length)
    : conversationIdOrGroup;
}

function retentionValue(record: GroupMemoryRecord, nowMs: number): number {
  const ageDays = Math.max(0, (nowMs - record.updatedAt) / 86_400_000);
  const recency = Math.exp(-ageDays / 21);
  const hitBoost = Math.min(0.5, Math.log1p(record.hits) * 0.15);
  return record.salience * 0.55 + recency * 0.45 + hitBoost;
}

/**
 * Per-group JSON + Float32-Base64 repository for L2 group episodic & slang memories.
 * Keeps groups physically isolated on disk (`<stateDir>/chatting/groups/<groupId>/memories.json`).
 */
export class JsonGroupMemoryStore implements MemoryStore {
  private readonly cache = new Map<string, GroupMemoryRecord[]>();
  private readonly inflightLoads = new Map<string, Promise<GroupMemoryRecord[]>>();
  private readonly vectorDim: number;
  private readonly maxMemories: number;
  private readonly now: () => number;
  private writes = Promise.resolve();

  constructor(
    private readonly stateDir: string,
    options: MemoryStoreOptions = {},
  ) {
    this.vectorDim = options.vectorDim ?? 512;
    this.maxMemories = options.maxMemoriesPerGroup ?? 1_000;
    this.now = options.now ?? (() => Date.now());
  }

  private fileFor(groupId: string): string {
    return path.join(this.stateDir, 'chatting', 'groups', extractGroupId(groupId), 'memories.json');
  }

  private async load(groupId: string): Promise<GroupMemoryRecord[]> {
    const gid = extractGroupId(groupId);
    const existing = this.cache.get(gid);
    if (existing) return existing;
    const inflight = this.inflightLoads.get(gid);
    if (inflight) return inflight;

    const promise = (async () => {
      let records: GroupMemoryRecord[] = [];
      try {
        const raw = await readFile(this.fileFor(gid), 'utf8');
        const parsed = groupMemoriesFileSchema.parse(JSON.parse(raw.replace(/^\uFEFF/, '')));
        records = parsed.memories;
      } catch (error) {
        if (!hasCode(error, 'ENOENT')) {
          logFailure('warn', 'group_memory_read_failed', 'load_group_memories', error, 'invalid_config');
        }
      }
      this.cache.set(gid, records);
      return records;
    })().finally(() => {
      this.inflightLoads.delete(gid);
    });
    this.inflightLoads.set(gid, promise);
    return promise;
  }

  private persist(groupId: string, records: readonly GroupMemoryRecord[]): Promise<void> {
    const gid = extractGroupId(groupId);
    const snapshot = structuredClone(records);
    const task = this.writes.then(() =>
      writeAtomicFile(this.fileFor(gid), JSON.stringify({version: 1, memories: snapshot}, null, 2) + '\n'),
    );
    this.writes = task.catch(error => {
      logFailure('warn', 'group_memory_write_failed', 'save_group_memories', error);
    });
    return task;
  }

  async list(groupId: string): Promise<readonly GroupMemoryRecord[]> {
    return [...await this.load(groupId)];
  }

  async search(
    groupId: string,
    queryText: string,
    queryVector: readonly number[] | undefined,
    modelSpace: string | undefined,
    options: {topK: number; minScore: number},
  ): Promise<MemorySearchResult> {
    const records = await this.load(groupId);
    if (records.length === 0) return {maxSimilarity: 0, hits: []};

    const preparedQuery = prepareMemoryVector(queryVector, this.vectorDim);
    const querySpace = preparedQuery.length > 0 && modelSpace
      ? buildModelSpace(modelSpace, preparedQuery.length)
      : undefined;

    const scored: MemoryHit[] = [];
    let maxSimilarity = 0;

    for (const record of records) {
      let score = 0;
      let mode: 'vector' | 'lexical' = 'lexical';
      if (querySpace && record.modelSpace === querySpace && record.embeddingB64) {
        const storedVec = decodeFloat32Base64(record.embeddingB64);
        if (storedVec.length === preparedQuery.length) {
          score = Math.max(0, cosineSimilarity(preparedQuery, storedVec));
          mode = 'vector';
        }
      }
      if (mode === 'lexical') {
        score = bigramSimilarity(queryText, `${record.summary} ${record.tags.join(' ')}`) * 0.85;
      }
      if (score > maxSimilarity) maxSimilarity = score;
      if (score >= options.minScore) {
        scored.push({record, score, mode});
      }
    }

    scored.sort((a, b) => b.score - a.score || b.record.updatedAt - a.record.updatedAt);
    const hits = scored.slice(0, Math.max(1, options.topK));
    if (hits.length > 0) {
      const currentNow = this.now();
      for (const hit of hits) {
        hit.record.hits += 1;
        hit.record.updatedAt = Math.max(hit.record.updatedAt, currentNow);
      }
      void this.persist(groupId, records).catch(() => {});
    }
    return {maxSimilarity, hits};
  }

  async upsertBatch(groupId: string, drafts: readonly MemoryDraft[]): Promise<number> {
    if (drafts.length === 0) return 0;
    const records = await this.load(groupId);
    const currentNow = this.now();
    let changed = 0;

    for (const draft of drafts) {
      const summary = draft.summary.replace(/\s+/gu, ' ').trim();
      if (!summary) continue;
      const vec = prepareMemoryVector(draft.vector, this.vectorDim);
      const modelSpace = vec.length > 0 && draft.modelSpace
        ? buildModelSpace(draft.modelSpace, vec.length)
        : undefined;
      const normalizedSummary = summary.toLowerCase();

      let duplicate: GroupMemoryRecord | undefined;
      for (const existing of records) {
        if (existing.summary.toLowerCase() === normalizedSummary) {
          duplicate = existing;
          break;
        }
        if (modelSpace && existing.modelSpace === modelSpace && existing.embeddingB64) {
          const existingVec = decodeFloat32Base64(existing.embeddingB64);
          if (existingVec.length === vec.length && cosineSimilarity(vec, existingVec) >= 0.90) {
            duplicate = existing;
            break;
          }
        }
      }

      if (duplicate) {
        duplicate.updatedAt = currentNow;
        duplicate.salience = Math.max(duplicate.salience, draft.salience ?? 0.5);
        duplicate.hits += 1;
        if (draft.tags?.length) {
          duplicate.tags = [...new Set([...duplicate.tags, ...draft.tags.map(t => t.trim()).filter(Boolean)])].slice(0, 8);
        }
        changed++;
        continue;
      }

      records.push({
        id: randomUUID(),
        kind: draft.kind ?? 'event',
        summary: summary.slice(0, 220),
        tags: [...new Set((draft.tags ?? []).map(t => t.trim()).filter(Boolean))].slice(0, 8),
        salience: Math.max(0.05, Math.min(1, draft.salience ?? 0.5)),
        ...(vec.length > 0 ? {embeddingB64: encodeFloat32Base64(vec), dim: vec.length, modelSpace} : {}),
        createdAt: currentNow,
        updatedAt: currentNow,
        hits: 0,
      });
      changed++;
    }

    if (records.length > this.maxMemories) {
      records.sort((a, b) => retentionValue(b, currentNow) - retentionValue(a, currentNow));
      records.length = this.maxMemories;
    }

    if (changed > 0) {
      try {
        await this.persist(groupId, records);
      } catch (error) {
        this.cache.delete(extractGroupId(groupId));
        throw error;
      }
    }
    return changed;
  }

  async deleteMemory(groupId: string, memoryId: string): Promise<boolean> {
    const gid = extractGroupId(groupId);
    const records = await this.load(gid);
    const idx = records.findIndex(r => r.id === memoryId);
    if (idx < 0) return false;
    records.splice(idx, 1);
    try {
      await this.persist(gid, records);
    } catch (error) {
      this.cache.delete(gid);
      throw error;
    }
    return true;
  }

  async clearGroup(groupId: string): Promise<number> {
    const gid = extractGroupId(groupId);
    const records = await this.load(gid);
    const count = records.length;
    if (count === 0) return 0;
    records.length = 0;
    try {
      await this.persist(gid, records);
    } catch (error) {
      this.cache.delete(gid);
      throw error;
    }
    return count;
  }

  flush(): Promise<void> {
    return this.writes.then(() => undefined, () => undefined);
  }
}
