import { mkdir } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { once } from 'node:events';
import { SnowLumaWebSocketClient } from '@snowluma/sdk';
import { DshClient } from './dsh-client.js';
import { createTurnCollector, type Frame, type Interaction } from './dsh-events.js';
import { isRecord, hasCode } from './record.js';
import { discoverDshBaseUrl, isLoopbackBaseUrl, probeDshBaseUrl } from './dsh-port.js';
import { loadConfig, presetFor, validId } from './config.js';
import { openSessions } from './sessions.js';
import { groupReplies } from './send.js';
import { sendOneBotOnce, textSegments } from './bridge/onebot-client.js';
import { createPromptQueue } from './bridge/prompt-queue.js';
import { mentionsBot } from './qq-at.js';
import { buildQuestionAnswers } from './question-answers.js';
import { mdToPlain, splitForQQ } from './md-to-plain.js';

const log = (message: string) => console.error(new Date().toISOString(), message);

function plain(message: unknown): string {
  if (typeof message === 'string') return message.replace(/\[CQ:[^\]]+\]/g, '').trim();
  if (!Array.isArray(message)) return '';
  return message.map((part: unknown) => isRecord(part) && part.type === 'text' &&
    isRecord(part.data) && typeof part.data.text === 'string' ? part.data.text : '').join('').trim();
}

async function start() {
  const cfg = await loadConfig();
  let address = process.env.DSH_WEB_URL || cfg.dsh.baseUrl;
  const token = process.env.DSH_LAUNCH_TOKEN || (address && new URL(address).searchParams.get('token')) || cfg.dsh.authToken;
  if (!process.env.DSH_WEB_URL && (!address || (isLoopbackBaseUrl(address) && !await probeDshBaseUrl(new URL(address).origin)))) {
    address = await discoverDshBaseUrl() || address;
  }
  if (!isLoopbackBaseUrl(address)) throw new Error('请设置本机 DSH_WEB_URL');
  const base = new URL(address).origin;
  if (!token) throw new Error('DSH_TOKEN_REQUIRED');
  const api = new DshClient(base, token);
  const bot = new SnowLumaWebSocketClient({ url: cfg.snow.wsUrl, accessToken: cfg.snow.wsToken, reconnect: true });
  async function send(key: string, text: string) {
    if (!presetFor(key, cfg)) throw new Error('发送目标已禁用');
    for (const part of splitForQQ(text)) {
      const result = await sendOneBotOnce(cfg.snow, key, textSegments(part));
      if (result.status !== 'sent') throw new Error('未取得 QQ 发送回执');
    }
  }
  const replies = groupReplies(send, cfg);
  replies.server.listen(cfg.port, '127.0.0.1');
  await once(replies.server, 'listening');
  const { entries, save } = await openSessions(cfg);
  await mkdir(cfg.cwd, { recursive: true });
  const ownerKey = 'private:' + cfg.owner;
  let turns = createTurnCollector();
  let pending: Interaction | null = null;
  let connected = false;
  let ownerSession: string | null = null;

  async function checkBinding(key: string, id: string) {
    api.follow(id);
    await api.confirmSession(id);
    if (key === ownerKey) ownerSession = id;
  }

  async function sessionFor(key: string) {
    const preset = presetFor(key, cfg);
    if (!preset) throw new Error('来源无权限');
    const previous = entries[key];
    if (previous) {
      try {
        await checkBinding(key, previous.id);
        return previous.id;
      } catch (error) {
        if (!hasCode(error, 'session/not-found')) throw error;
        api.forget(previous.id);
        if (key === ownerKey) { ownerSession = null; pending = null; }
      }
    }
    const sessionId = await api.createSession(cfg.cwd, preset);
    if (Object.values(entries).some(entry => entry.id === sessionId)) {
      throw new Error('DSH 会话标识无效');
    }
    entries[key] = { id: sessionId, preset };
    try { await save(); } catch (error) { delete entries[key]; throw error; }
    await checkBinding(key, sessionId);
    return sessionId;
  }

  const queue = createPromptQueue(async (key, text) => {
    for (let attempt = 0; !connected && attempt < 60; attempt++) await sleep(500);
    if (!connected) throw new Error('DSH 离线');
    const sessionId = await sessionFor(key);
    const ticket = key === ownerKey ? null : replies.issue(key);
    const prompt = ticket ? '请用 qq_send_message 回复，凭据为 ' + ticket + '\n群消息：' + text : text;
    try {
      const commandText = await api.prompt(sessionId, prompt);
      if (!ticket && commandText) await send(key, mdToPlain(commandText));
    } catch (error) {
      if (ticket) replies.revoke(ticket);
      throw error;
    }
  });

  async function incoming(kind: 'group' | 'private', event: unknown) {
    if (!isRecord(event)) return;
    const sender = String(event.user_id ?? '');
    if (!validId(sender) || sender === String(event.self_id) || cfg.blockedUsers.has(sender)) return;
    const key = kind + ':' + (kind === 'group' ? event.group_id : sender);
    if (!presetFor(key, cfg)) return;
    if (kind === 'group' && !mentionsBot(event.message, event.self_id)) return;
    const text = plain(event.message);
    if (!text && kind !== 'group') return;
    if (kind === 'private' && pending) {
      const frame = pending;
      let value: unknown;
      if (frame.type === 'question/requested') value = { answers: buildQuestionAnswers(frame.questions, text) };
      else if (/^(通过|同意|允许|批准|yes|y|approve|ok)$/i.test(text)) value = 'allowed-once';
      else if (/^(拒绝|不同意|不允许|驳回|no|n|reject|deny)$/i.test(text)) value = 'rejected';
      else { await send(key, '请回复“通过”或“拒绝”。'); return; }
      pending = null;
      await api.respond(frame.clientId, frame.eventId, value);
      return;
    }
    try { await queue.enqueue(key, text || '（群友 @ 了你）'); }
    catch { log('投递失败，请检查 DSH 连接、预设及会话权限'); await send(key,'本次消息投递失败，请检查桥接与 DSH。'); }
  }

  async function handle(frame: Frame) {
    if (!ownerSession || frame.sessionId !== ownerSession) return;
    if (frame.type === 'question/requested' || frame.type === 'approval/requested') {
      const question = frame.type === 'question/requested'
        ? frame.questions.map(item => [item.question,...(item.options || []).map(option => option.label)].join(' ')).join('\n')
        : '工具 ' + frame.toolName + ' 请求审批。' + (frame.reason || '') + '\n回复“通过”或“拒绝”。';
      pending = frame;
      await send(ownerKey, question);
    } else if (frame.type === 'session/event') {
      const ended = turns.push(frame.event);
      if (ended?.reason === 'completed' && ended.text.trim()) await send(ownerKey, mdToPlain(ended.text));
      if (ended?.reason === 'error') await send(ownerKey, 'DSH 处理本轮消息时出错。');
    } else if (frame.type === 'session/snapshot') {
      turns = createTurnCollector();
      for (const event of frame.records) turns.push(event);
    }
  }

  async function follow() {
    for (;;) {
      try {
        for (const {id} of Object.values(entries)) api.follow(id);
        if (entries[ownerKey]) {
          try { await checkBinding(ownerKey, entries[ownerKey].id); }
          catch { ownerSession = null; log('主人会话将在下条消息重新校验'); }
        }
        for await (const payload of api.events(() => { connected = true; })) {
          try { await handle(payload); } catch { log('DSH 交互或 QQ 发送失败'); }
        }
      } catch { log('DSH 连接中断，正在重连'); }
      connected = false;
      pending = null;
      await sleep(2000);
    }
  }

  bot.onPrivateMessage((event: unknown) => { void incoming('private',event).catch(() => log('私聊处理失败')); });
  bot.onGroupMessage((event: unknown) => { void incoming('group',event).catch(() => log('群消息处理失败')); });
  bot.on('error', () => log('SnowLuma 连接失败，请核对 WS 地址与令牌'));
  bot.on('open', () => log('SnowLuma 已连接'));
  void follow();
  void bot.connect().catch(() => log('等待 SnowLuma 重新连接'));
}

start().catch(error => {
  if (error instanceof Error && error.message === 'DSH_TOKEN_REQUIRED') log('请设置 DSH_LAUNCH_TOKEN 或 dsh.authToken');
  else log(hasCode(error, 'EADDRINUSE') ? '桥接端口已占用，请检查旧实例' : '启动失败，请检查配置文件、状态目录和本机 DSH 地址');
  process.exit(1);
});
