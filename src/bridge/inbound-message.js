import { extractForwardIds, forwardIdFromData } from '../forward.js';
import { truncateText } from '../md-to-plain.js';
import { atInfo } from '../qq-at.js';
async function renderMessage(segments, options) {
    const { resolveAtName, resolveReply, includeReply = true } = options;
    let quotedUserId = null;
    let foundReply = false;
    if (typeof segments === 'string')
        return { textContent: segments.trim(), plainContent: segments.trim(), quotedUserId };
    const out = [];
    const plain = [];
    for (const seg of segments ?? []) {
        const d = seg?.data ?? {};
        let piece;
        switch (seg?.type) {
            case 'text':
                piece = String(d.text ?? '');
                break;
            case 'at': {
                if (d.qq === 'all') {
                    piece = '@全体成员';
                }
                else {
                    let name = null;
                    try {
                        name = resolveAtName ? await resolveAtName(String(d.qq)) : null;
                    }
                    catch {
                        name = null;
                    }
                    piece = name ? `@${name}` : `@${d.qq}`;
                }
                break;
            }
            case 'face':
                piece = `[表情${d.id ?? ''}]`;
                break;
            case 'mface':
                piece = `[表情${d.summary ? `:${d.summary}` : ''}]`;
                break;
            case 'image':
                piece = '[图片]';
                break;
            case 'record':
                piece = '[语音]';
                break;
            case 'video':
                piece = '[视频]';
                break;
            case 'file':
                piece = `[文件${d.name ?? ''}]`;
                break;
            case 'reply': {
                // 引文只进入上下文，命令解析使用当前消息的正文。
                if (!includeReply)
                    continue;
                let replyText = '';
                if (resolveReply) {
                    try {
                        const info = await resolveReply(String(d.id));
                        if (!foundReply && d.id != null)
                            quotedUserId = info?.userId || null;
                        if (info?.sender || info?.text) {
                            const parts = [];
                            if (info.sender)
                                parts.push(info.sender);
                            if (info.text)
                                parts.push(info.text);
                            replyText = `[引用 ${parts.join('：')}]`;
                        }
                    }
                    catch { }
                }
                if (d.id != null)
                    foundReply = true;
                piece = replyText || '[引用消息]';
                break;
            }
            case 'json':
                piece = '[卡片消息]';
                break;
            // SnowLuma 1.14.9 使用 content，1.14.17 起也提供 text。
            case 'markdown':
                piece = String(d.text ?? d.content ?? '[Markdown]');
                break;
            case 'forward': {
                const fid = forwardIdFromData(d);
                piece = fid ? `[转发消息 id=${fid}]` : '[转发消息]';
                break;
            }
            default:
                piece = `[${seg?.type ?? '未知'}]`;
                break;
        }
        out.push(piece);
        if (seg?.type !== 'reply')
            plain.push(piece);
    }
    return { textContent: out.join('').trim(), plainContent: plain.join('').trim(), quotedUserId };
}
/** 将媒体摘要限制为单行短文本，供模型上下文中的表情标注使用。 */
export function sanitizeMediaSummary(value, max = 60) {
    const s = String(value ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();
    return s ? truncateText(s, max) : '';
}
/** 提取 OneBot 媒体定位信息。市场表情可来自 image 或 mface 段，CDN 查询需要保留表情 ID。 */
export function extractMediaFromSegments(segments) {
    const media = [];
    if (!Array.isArray(segments))
        return [];
    for (const seg of segments ?? []) {
        if (!seg || typeof seg !== 'object')
            continue;
        const d = seg.data ?? {};
        const emojiFields = {
            emojiId: String(d.emoji_id ?? d.emojiId ?? ''),
            emojiPackageId: String(d.emoji_package_id ?? d.emojiPackageId ?? ''),
            emojiKey: String(d.key ?? ''),
            uin: String(d.uin ?? d.uin_str ?? d.uinStr ?? ''),
            resId: String(d.res_id ?? d.resId ?? '')
        };
        if (seg.type === 'image') {
            media.push({
                kind: 'image',
                file: String(d.file ?? ''),
                url: String(d.url ?? ''),
                // OneBot 事件使用 sub_type，SDK 的内部元素使用 subType。
                subType: (d.sub_type ?? d.subType) != null ? String(d.sub_type ?? d.subType) : '',
                summary: sanitizeMediaSummary(d.summary),
                ...emojiFields
            });
        }
        else if (seg.type === 'mface') {
            media.push({
                kind: 'sticker',
                file: String(d.file ?? ''),
                url: String(d.url ?? ''),
                subType: '1',
                summary: sanitizeMediaSummary(d.summary),
                ...emojiFields
            });
        }
        else if (seg.type === 'face') {
            media.push({
                kind: 'face',
                faceId: String(d.id ?? ''),
                url: String(d.url ?? ''),
                summary: sanitizeMediaSummary(d.summary)
            });
        }
    }
    return media;
}
export async function segmentsToText(segments, options = {}) {
    return (await renderMessage(segments, options)).textContent;
}
export async function parseInboundMessage(event, selfUserId, options) {
    const segments = event.message ?? [];
    const { textContent, plainContent, quotedUserId } = await renderMessage(segments, options);
    const selfId = event.self_id ?? selfUserId;
    const resolved = quotedUserId != null && selfId != null;
    const isSelf = resolved && quotedUserId === String(selfId);
    const messageId = event.message_id ?? event.msg_id ?? null;
    const messageRef = String(messageId ?? event.message_seq ?? '');
    const refsToStore = [...new Set([messageRef, String(event.message_seq ?? '')].filter(Boolean))];
    return {
        senderId: event.user_id ?? null,
        senderName: event.sender?.card || event.sender?.nickname || String(event.user_id),
        textContent, plainContent, quoteTarget: { isSelf, isOther: resolved && !isSelf },
        at: atInfo(segments, [event.self_id, selfUserId]),
        mediaList: extractMediaFromSegments(segments), forwardIds: extractForwardIds(segments),
        messageId, messageRef, refsToStore,
    };
}
