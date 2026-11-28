export const textRoutes = new Map([
    ['/api/send/group', 'sendGroup'], ['/api/send/private', 'sendPrivate'], ['/api/send/reply', 'reply'],
    ['/api/socialV2/send-burst', 'sendBurst'], ['/api/socialV2/send-message', 'sendMessage']
]);
export function parseTextRequest(tool, body) {
    const social = tool === 'sendBurst' || tool === 'sendMessage';
    const id = String((tool === 'sendPrivate' ? body.userId : body.groupId) ?? '').trim();
    const key = social ? String(body.key ?? '').trim() : (tool === 'sendPrivate' ? 'private:' : 'group:') + id;
    let input = social ? body.messages ?? body.message : body.message;
    if (typeof input === 'string') {
        const value = input.trim();
        if (value.startsWith('"') || (social && value.startsWith('['))) {
            try {
                const parsed = JSON.parse(value);
                if (typeof parsed === 'string' || (social && Array.isArray(parsed)))
                    input = parsed;
            }
            catch { /* Plain text may start with a bracket or quote. */ }
        }
    }
    const messages = (social && Array.isArray(input) ? input : [input])
        .map(value => String(value ?? '').trim()).filter(Boolean);
    return { key, social, messages, reply: String(body.replyToMessageId ?? '').trim(),
        at: tool === 'sendBurst' ? '' : String(body.atUserId ?? '').trim() };
}
