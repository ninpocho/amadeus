/**
 * 一次读取的上下文快照（纯函数，不碰网络/文件）。
 *
 * 目标：把 unread / recent / social / activeMembers 合成一次返回；
 * 默认只给最近 N 条、每条截断；需要细节时由 refs 指回 message_detail。
 *
 * 不负责权限、token、群分层；这些由 bridge 在调用前处理。
 */
type DataRecord = Record<string, unknown>;

type SnapshotSection = 'unread' | 'recent' | 'social' | 'activeMembers';

type SnapshotOptions = {
  key?: string;
  st?: unknown;
  include?: unknown;
  caps?: unknown;
  afterSeq?: unknown;
  now?: number;
  groupName?: string;
};

type SnapshotMessage = {
  seq: number | null;
  messageId: string;
  at: number;
  sender: string;
  text: string;
  textTruncated: boolean;
  isSelf: boolean;
  isOwner: boolean;
  ownerLabel?: string;
  flags: string[];
};

type MessageWindow = { items: SnapshotMessage[]; total: number; truncated: boolean };

type Snapshot = {
  ok: true;
  version: number;
  snapshotId: string;
  key: string;
  groupName: string;
  fetchedAt: number;
  caps: SnapshotCaps;
  counts: { unread: number; unreadAfterSeq: number; recent: number; activeMembers: number };
  refs: { type: 'message'; seq: number | null; detailTool: 'qq_get_message_detail'; reason: 'textTruncated' }[];
  unread?: MessageWindow & { nextAfterSeq: number };
  recent?: MessageWindow;
  social?: {
    lastWakeReason: string;
    lastAiReplyAt: number;
    lastActionAt: number;
    unreadCount: number;
    recents: number;
    closure: { at: number; reason: string; summary: string; nextOpening: string } | null;
  };
  activeMembers?: { name: string; count: number }[];
};

type SnapshotCaps = Record<'unread' | 'recent' | 'activeMembers' | 'textChars', number>;

const SECTIONS: readonly SnapshotSection[] = ['unread', 'recent', 'social', 'activeMembers'];

function isRecord(value: unknown): value is DataRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function records(value: unknown): DataRecord[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function messageSequence(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

export const SNAPSHOT_VERSION = 1;

export const DEFAULT_SNAPSHOT_CAPS = Object.freeze({
  unread: 12,
  recent: 10,
  activeMembers: 8,
  textChars: 200,
});

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function textOf(message: DataRecord): string {
  return String(message.plain ?? message.text ?? message.tail ?? '').replace(/\s+/g, ' ').trim();
}

function messageItem(message: DataRecord, caps: SnapshotCaps): SnapshotMessage {
  const text = textOf(message);
  const isOwner = message.isOwner === true;
  const ownerLabel = isOwner && typeof message.ownerLabel === 'string' ? message.ownerLabel : '';
  return {
    seq: messageSequence(message.seq),
    messageId: message.messageId ? String(message.messageId) : '',
    at: Number(message.time) || Number(message.at) || 0,
    sender: String(message.sender ?? message.user_id ?? ''),
    text: text.slice(0, caps.textChars),
    textTruncated: text.length > caps.textChars,
    isSelf: message.isSelf === true,
    isOwner,
    ...(ownerLabel ? { ownerLabel } : {}),
    flags: [
      message.quoteTargetIsSelf ? 'quoteSelf' : '',
      Array.isArray(message.media) && message.media.length ? 'media' : '',
      message.hasMedia ? 'media' : '',
    ].filter(Boolean),
  };
}

export function buildContextSnapshot({
  key = '', st, include, caps, afterSeq = 0, now = Date.now(), groupName = '',
}: SnapshotOptions = {}): Snapshot {
  const state = isRecord(st) ? st : {};
  const limits = isRecord(caps) ? caps : {};
  const c: SnapshotCaps = {
    unread: clampInt(limits.unread, DEFAULT_SNAPSHOT_CAPS.unread, 1, 100),
    recent: clampInt(limits.recent, DEFAULT_SNAPSHOT_CAPS.recent, 1, 100),
    activeMembers: clampInt(limits.activeMembers, DEFAULT_SNAPSHOT_CAPS.activeMembers, 1, 50),
    textChars: clampInt(limits.textChars, DEFAULT_SNAPSHOT_CAPS.textChars, 40, 2000),
  };
  const wanted = new Set(Array.isArray(include) && include.length
    ? SECTIONS.filter(section => include.includes(section))
    : SECTIONS);
  const cursor = Number(afterSeq) || 0;
  const unreadAll = records(state.unread).filter(message => !message.isSelf);
  const unreadFiltered = cursor > 0 ? unreadAll.filter(message => Number(message.seq) > cursor) : unreadAll;
  const unreadSlice = unreadFiltered.slice(-c.unread);
  const unread = {
    items: unreadSlice.map(message => messageItem(message, c)),
    total: unreadFiltered.length,
    truncated: unreadFiltered.length > unreadSlice.length,
    nextAfterSeq: messageSequence(unreadSlice.at(-1)?.seq) ?? cursor,
  };
  const recentAll = records(state.recentMessages);
  const recentSlice = recentAll.slice(-c.recent);
  const recent = {
    items: recentSlice.map(message => messageItem(message, c)),
    total: recentAll.length,
    truncated: recentAll.length > recentSlice.length,
  };
  const counts = new Map<string, number>();
  for (const message of recentAll.slice(-100)) {
    if (message.isSelf) continue;
    const name = String(message.sender ?? message.user_id ?? '').trim();
    if (!name) continue;
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  const activeMembers = [...counts.entries()]
    .sort((first, second) => second[1] - first[1])
    .slice(0, c.activeMembers)
    .map(([name, count]) => ({ name, count }));
  const snapshotId = `snap_${now}_${Math.random().toString(36).slice(2, 8)}`;
  const closure = isRecord(state.closure) ? state.closure : null;
  const social = {
    lastWakeReason: String(state.lastWakeReason || ''),
    lastAiReplyAt: Number(state.lastAiReplyAt) || 0,
    lastActionAt: Number(state.lastActionAt) || 0,
    unreadCount: unreadAll.length,
    recents: recentAll.length,
    closure: closure ? {
      at: Number(closure.at) || 0,
      reason: String(closure.reason || ''),
      summary: String(closure.summary || '').slice(0, 200),
      nextOpening: String(closure.nextOpening || '').slice(0, 120),
    } : null,
  };
  const refs: Snapshot['refs'] = [];
  for (const item of unread.items) {
    if (item.textTruncated) refs.push({ type: 'message', seq: item.seq, detailTool: 'qq_get_message_detail', reason: 'textTruncated' });
  }
  for (const item of recent.items) {
    if (item.textTruncated && !refs.some(ref => ref.seq === item.seq)) {
      refs.push({ type: 'message', seq: item.seq, detailTool: 'qq_get_message_detail', reason: 'textTruncated' });
    }
  }
  const out: Snapshot = {
    ok: true,
    version: SNAPSHOT_VERSION,
    snapshotId,
    key,
    groupName,
    fetchedAt: now,
    caps: c,
    counts: {
      unread: unreadAll.length,
      unreadAfterSeq: unreadFiltered.length,
      recent: recentAll.length,
      activeMembers: activeMembers.length,
    },
    refs,
  };
  if (wanted.has('unread')) out.unread = unread;
  if (wanted.has('recent')) out.recent = recent;
  if (wanted.has('social')) out.social = social;
  if (wanted.has('activeMembers')) out.activeMembers = activeMembers;
  return out;
}
