import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createAudiencePolicies } from '../src/core/audience-policy.js';
import type { ChatMessage } from '../src/core/contracts.js';
import { makeConversationRef } from '../src/core/conversation.js';
import { detectImageMediaType, encodeDshImage } from '../src/media/image.js';
import {
  canReadLink,
  canReadLinkResolved,
  isDomainAllowed,
  isPublicHttpUrl,
  resolvePublicHttpUrl,
} from '../src/media/link-guard.js';
import { ENRICHMENT_HEADER, enrichMessage } from '../src/media/pipeline.js';
import { attachHandoffContent, summarizeHandoff } from '../src/persona/handoff.js';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);

describe('image magic-bytes detection and DSH encoding', () => {
  it('identifies PNG, JPEG, GIF, WebP and rejects mismatched/unknown formats', () => {
    assert.equal(detectImageMediaType(PNG_BYTES), 'image/png');
    assert.equal(detectImageMediaType(JPEG_BYTES), 'image/jpeg');
    assert.equal(detectImageMediaType(GIF_BYTES), 'image/gif');
    assert.equal(detectImageMediaType(WEBP_BYTES), 'image/webp');
    assert.equal(detectImageMediaType(new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c, 0x3e])), undefined);

    const encoded = encodeDshImage(PNG_BYTES, 'pic.png');
    assert.deepEqual(encoded, {
      type: 'image',
      mediaType: 'image/png',
      data: Buffer.from(PNG_BYTES).toString('base64'),
      name: 'pic.png',
    });
    assert.equal(encoded?.data.startsWith('data:'), false);
  });
});

describe('SSRF & domain allowlist guard', () => {
  it('blocks loopback, private IPs, metadata endpoints, and non-http protocols', () => {
    assert.equal(isPublicHttpUrl(new URL('http://127.0.0.1:3100/reply')), false);
    assert.equal(isPublicHttpUrl(new URL('http://localhost:5099/')), false);
    assert.equal(isPublicHttpUrl(new URL('http://169.254.169.254/latest/meta-data')), false);
    assert.equal(isPublicHttpUrl(new URL('http://192.168.1.10/')), false);
    assert.equal(isPublicHttpUrl(new URL('http://[::1]:8080/')), false);
    assert.equal(isPublicHttpUrl(new URL('http://[::ffff:127.0.0.1]/')), false);
    assert.equal(isPublicHttpUrl(new URL('http://[0:0:0:0:0:ffff:7f00:1]/')), false);
    assert.equal(isPublicHttpUrl(new URL('http://[64:ff9b::127.0.0.1]/')), false);
    assert.equal(isPublicHttpUrl(new URL('http://[64:ff9b:1::1]/')), false);
    assert.equal(isPublicHttpUrl(new URL('http://[2002:7f00:1::1]/')), false);
    assert.equal(isPublicHttpUrl(new URL('http://[::127.0.0.1]/')), false);
    assert.equal(isPublicHttpUrl(new URL('http://[ff02::1]/')), false);
    assert.equal(isPublicHttpUrl(new URL('http://[2001::1]/')), false);
    assert.equal(isPublicHttpUrl(new URL('http://[2606:2800:220:1:248:1893:25c8:1946]/')), true);
    assert.equal(isPublicHttpUrl(new URL('http://metadata/latest/meta-data')), false);
    assert.equal(isPublicHttpUrl(new URL('http://intranet:8080/')), false);
    assert.equal(isPublicHttpUrl(new URL('http://service.internal/')), false);
    assert.equal(isPublicHttpUrl(new URL('file:///C:/Users/secret.txt')), false);
    assert.equal(isPublicHttpUrl(new URL('https://user:pass@example.com/')), false);
    assert.equal(isPublicHttpUrl(new URL('https://github.com/phlzy/Amadeus')), true);
  });

  it('blocks DNS rebinding to private or mixed IP addresses', async () => {
    const publicLookup = async () => [{address: '93.184.216.34', family: 4}];
    const rebindLoopback = async () => [{address: '127.0.0.1', family: 4}];
    const rebindMixed = async () => [{address: '93.184.216.34', family: 4}, {address: '::1', family: 6}];

    const ok = await resolvePublicHttpUrl(new URL('https://example.com/post'), {lookup: publicLookup});
    assert.deepEqual(ok?.addresses, ['93.184.216.34']);
    assert.equal(await resolvePublicHttpUrl(new URL('https://rebind.example/'), {lookup: rebindLoopback}), undefined);
    assert.equal(await canReadLinkResolved('https://rebind.example/', 'owner', [], {lookup: rebindMixed}), undefined);
  });

  it('enforces group allowlist while allowing owner public links', () => {
    assert.equal(isDomainAllowed('docs.github.com', ['github.com']), true);
    assert.equal(isDomainAllowed('evilgithub.com', ['github.com']), false);
    assert.equal(isDomainAllowed('a.b.org', ['*.b.org']), true);
    assert.equal(isDomainAllowed('b.org', ['*.b.org']), false);

    assert.ok(canReadLink('https://example.com/article', 'owner', []));
    assert.equal(canReadLink('http://127.0.0.1:8080/admin', 'owner', []), undefined);
    assert.equal(canReadLink('https://example.com/article', 'group', ['github.com']), undefined);
    assert.ok(canReadLink('https://github.com/phlzy/Amadeus', 'group', ['github.com']));
  });
});

describe('media enrichment pipeline', () => {
  const signal = AbortSignal.timeout(5000);

  it('attaches multimodal image block and skips un-allowlisted group link enrichment without duplicating URL', async () => {
    const message: ChatMessage = {
      conversation: makeConversationRef('group', '20001'),
      conversationId: 'group:20001',
      audience: 'group',
      parts: [
        {type: 'text', text: '看看 https://unknown.example/page'},
        {type: 'link', url: 'https://unknown.example/page'},
        {type: 'image', source: {data: PNG_BYTES, mediaType: 'image/jpeg'}, name: 'spoofed.jpg'},
      ],
      text: '看看 https://unknown.example/page',
    };

    const result = await enrichMessage(message, {
      media: {imageMode: 'multimodal', maxImageBytes: 1024 * 1024, linkAllowlist: ['github.com']},
      providers: {
        linkReader: {
          async readLink() { throw new Error('should not be called for non-allowlisted group link'); },
        },
      },
    }, signal);

    assert.deepEqual(result, [
      {type: 'text', text: '看看 https://unknown.example/page'},
      {type: 'image', mediaType: 'image/png', data: Buffer.from(PNG_BYTES).toString('base64'), name: 'spoofed.jpg'},
    ]);
  });

  it('uses fallback/audio/link/file providers when configured and degrades gracefully when omitted', async () => {
    const message: ChatMessage = {
      conversation: makeConversationRef('private', '10001'),
      conversationId: 'private:10001',
      audience: 'owner',
      parts: [
        {type: 'text', text: '帮我处理这些'},
        {type: 'link', url: 'https://example.com/post'},
        {type: 'image', source: {data: PNG_BYTES}, name: 'a.png'},
        {type: 'audio', source: {file: 'voice.amr'}},
        {type: 'file', source: {file: 'notes.txt'}, name: 'notes.txt', size: 512},
      ],
      text: '帮我处理这些',
    };

    const withProviders = await enrichMessage(message, {
      media: {imageMode: 'fallback', maxImageBytes: 1024 * 1024, linkAllowlist: []},
      lookupHost: async () => [{address: '93.184.216.34', family: 4}],
      providers: {
        imageFallback: {async describeImage() { return '一只猫'; }},
        audioTranscriber: {async transcribeAudio() { return '明天十点开会'; }},
        linkReader: {async readLink() { return '文章标题：测试'; }},
        fileReader: {async readFile() { return '文件内容行1'; }},
      },
    }, signal);

    assert.equal(withProviders.length, 1);
    assert.equal(withProviders[0]?.type, 'text');
    if (withProviders[0]?.type === 'text') {
      assert.ok(withProviders[0].text.startsWith('帮我处理这些' + ENRICHMENT_HEADER));
      assert.ok(withProviders[0].text.includes('[链接内容 https://example.com/post]\n文章标题：测试'));
      assert.ok(withProviders[0].text.includes('[图片内容描述] 一只猫'));
      assert.ok(withProviders[0].text.includes('[语音转写] 明天十点开会'));
      assert.ok(withProviders[0].text.includes('[文件内容 notes.txt]\n文件内容行1'));
    }

    const withoutProviders = await enrichMessage(message, {
      media: {imageMode: 'fallback', maxImageBytes: 1024 * 1024, linkAllowlist: []},
    }, signal);
    assert.equal(withoutProviders.length, 2);
    assert.deepEqual(withoutProviders[1], {type: 'text', text: 'https://example.com/post'});
    if (withoutProviders[0]?.type === 'text') {
      assert.ok(withoutProviders[0].text.includes('[收到一张图片，当前未启用本地识图]'));
      assert.ok(withoutProviders[0].text.includes('[收到一条语音消息，当前暂未启用语音识别]'));
      assert.ok(withoutProviders[0].text.includes('[收到文件: notes.txt (512 B)，当前暂未启用文件读取]'));
    }

    const blockedByDns = await enrichMessage({
      conversation: makeConversationRef('private', '10001'),
      conversationId: 'private:10001',
      audience: 'owner',
      parts: [{type: 'link', url: 'https://rebind.example/secret'}],
      text: 'https://rebind.example/secret',
    }, {
      media: {imageMode: 'off', maxImageBytes: 1024 * 1024, linkAllowlist: []},
      lookupHost: async () => [{address: '127.0.0.1', family: 4}],
      providers: {
        linkReader: {
          async readLink() { throw new Error('should not invoke linkReader when DNS resolves to private IP'); },
        },
      },
    }, signal);
    assert.deepEqual(blockedByDns, [{type: 'text', text: 'https://rebind.example/secret'}]);
  });
});

describe('AudiencePolicy & pure-text handoff', () => {
  it('strips URLs, images, and enrichment blocks from persona handoff summary', () => {
    const ticket = 'ama_' + '0'.repeat(48);
    const snapshot = {
      type: 'session/snapshot' as const,
      sessionId: 'sess-1',
      records: [
        {
          type: 'user/message',
          data: {
            source: {kind: 'user'},
            content: [
              {
                type: 'text',
                text: `请用 qq_send_message 回复，凭据为 ${ticket}\n群消息：帮我看下这个 https://github.com/phlzy/Amadeus` +
                  `${ENRICHMENT_HEADER}[链接内容 https://github.com/phlzy/Amadeus]\n这是网页抓下来的正文`,
              },
              {type: 'image', mediaType: 'image/png', data: 'AAAA'},
            ],
          },
        },
        {
          type: 'user/message',
          data: {
            source: {kind: 'user'},
            content: [{type: 'text', text: `请用 qq_send_message 回复，凭据为 ${ticket}\n群消息：https://only-link.example`}],
          },
        },
      ],
    };

    const summary = summarizeHandoff(snapshot, true, []);
    assert.equal(summary, JSON.stringify(['用户：帮我看下这个']));
    assert.equal(summary.includes('https://'), false);
    assert.equal(summary.includes('网页抓下来'), false);
  });

  it('prepends group reply instruction with silence option cleanly even when message has only an image', () => {
    const ticket = 'ama_' + 'a'.repeat(48);
    const policies = createAudiencePolicies({issue: () => ticket, revoke: () => true});
    const wrapped = policies.group.wrapPrompt(
      [{type: 'image', mediaType: 'image/png', data: 'AAAA'}],
      '["用户：你好"]',
      ticket,
    );

    assert.equal(wrapped[0]?.type, 'text');
    assert.equal(wrapped[1]?.type, 'image');
    if (wrapped[0]?.type === 'text') {
      assert.ok(wrapped[0].text.includes(`qq_send_message（凭据为 ${ticket}）`));
      assert.ok(wrapped[0].text.includes('直接回复普通文字群友看不见'));
      assert.ok(wrapped[0].text.includes('保持沉默'));
      assert.ok(wrapped[0].text.includes('\n群消息：（发送了非文本内容）'));
      assert.ok(wrapped[0].text.includes('【上一会话摘要】'));
    }

    // Handoff strips the new silence-aware instruction prefix and speaker-prefixed slash commands cleanly
    const promptPrefix = wrapped[0]?.type === 'text' ? wrapped[0].text.split('（发送了非文本内容）')[0]! : '';
    const handoff = summarizeHandoff({
      type: 'session/snapshot',
      sessionId: 'sess-new',
      records: [
        {
          type: 'user/message',
          data: {
            source: {kind: 'user'},
            content: [{type: 'text', text: promptPrefix + '[阿明] /help'}],
          },
        },
        {
          type: 'user/message',
          data: {
            source: {kind: 'user'},
            content: [{type: 'text', text: promptPrefix + '[阿明] /status\n[小红] 明天聊啥'}],
          },
        },
        {
          type: 'user/message',
          data: {
            source: {kind: 'user'},
            content: [{type: 'text', text: promptPrefix + '[阿明（回复 我）] 在吗'}],
          },
        },
      ],
    }, true, []);
    assert.equal(handoff, JSON.stringify(['用户：[小红] 明天聊啥', '用户：[阿明（回复 我）] 在吗']));

    const ownerWithImageOnly = attachHandoffContent([{type: 'image', mediaType: 'image/png', data: 'AAAA'}], '["用户：上次"]');
    assert.equal(ownerWithImageOnly.length, 2);
    assert.equal(ownerWithImageOnly[0]?.type, 'image');
    assert.equal(ownerWithImageOnly[1]?.type, 'text');
  });
});
