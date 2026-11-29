import fs from 'node:fs';
import path from 'node:path';
import { GEN1_ROLE_LINE_RE, selectRoleText } from './card.js';
import { buildPersonaIdentity, personaNameFromCard } from './identity.js';
import { composePersonaPrompt, personaSceneFromKey } from './composition.js';
export const ROLE_INJECT_MAX_CHARS_DEFAULT = 6000;
export function applyRoleInjectLimit(value) {
    const limit = Number(value);
    if (!Number.isFinite(limit))
        return ROLE_INJECT_MAX_CHARS_DEFAULT;
    return Math.min(20000, Math.max(1000, Math.round(limit)));
}
export function personaIdentityInputs(owner, nickname) {
    return { owner: owner.trim() || '主人', fallbackName: nickname.trim() || '这个角色' };
}
export function sanitizeRoleName(name) {
    return String(name ?? '').replace(/[^\w\u4e00-\u9fff-]/g, '');
}
export function createPersonaPrompt({ rolesDir, roleStateFile, readRoleState, activePersonaFile, readScene, getIdentity, getMaxChars, }) {
    let roleHintCache = { key: '', raw: '' };
    // 原始人格卡（按 mtime 缓存，不截断）。
    function roleRawContent() {
        try {
            // 角色人格系统：当前角色包里的人格卡优先，不与 roles/*.md 混读。
            const characterPersona = activePersonaFile();
            if (characterPersona) {
                const stat = fs.statSync(characterPersona);
                const cacheKey = `character:${characterPersona}:${stat.mtimeMs}:${stat.size}`;
                if (roleHintCache.key === cacheKey)
                    return roleHintCache.raw;
                const raw = fs.readFileSync(characterPersona, 'utf8');
                roleHintCache = { key: cacheKey, raw };
                return raw;
            }
            const rs = readRoleState();
            if (!rs.role)
                return '';
            // current-role.json 可以手动编辑，解析后的路径必须在 roles 目录内。
            const safeName = sanitizeRoleName(rs.role);
            if (!safeName || safeName.includes('..'))
                return '';
            const roleFile = path.join(rolesDir, safeName + '.md');
            const resolved = path.resolve(roleFile);
            if (!resolved.startsWith(path.resolve(rolesDir) + path.sep))
                return '';
            if (!fs.existsSync(resolved))
                return '';
            const stateStat = fs.statSync(roleStateFile);
            const roleStat = fs.statSync(roleFile);
            // 名称区分角色切换，大小检测同一时间戳下长度变化的编辑。
            const cacheKey = `${safeName}:${stateStat.mtimeMs}:${stateStat.size}:${roleStat.mtimeMs}:${roleStat.size}`;
            if (roleHintCache.key === cacheKey)
                return roleHintCache.raw;
            const raw = fs.readFileSync(roleFile, 'utf8');
            roleHintCache = { key: cacheKey, raw };
            return raw;
        }
        catch {
            return '';
        }
    }
    function render(mode, key) {
        const core = roleRawContent();
        const sceneId = personaSceneFromKey(key);
        const scene = sceneId ? readScene(sceneId) : '';
        const { owner, fallbackName } = getIdentity();
        const name = personaNameFromCard(core, fallbackName);
        const identity = buildPersonaIdentity({ name, owner });
        return composePersonaPrompt({ core, scene, identity, mode, maxChars: getMaxChars(), sceneId });
    }
    return {
        renderForConversation(key) {
            return personaSceneFromKey(key) === 'qq-group'
                ? formatGroupPersonaHint(render('v2', key))
                : render('v1', key);
        },
        forPurpose: () => selectRoleText(roleRawContent(), 'v2'),
    };
}
export function isCjkLikeChar(ch) {
    if (!ch)
        return false;
    const code = ch.codePointAt(0);
    if (code === undefined)
        return false;
    return ((code >= 0x4E00 && code <= 0x9FFF) ||
        (code >= 0x3400 && code <= 0x4DBF) ||
        (code >= 0xF900 && code <= 0xFAFF) ||
        (code >= 0x3000 && code <= 0x303F));
}
// 仅用于二代角色卡“回复示例”节：把示例里用于分条的中文空格改写成中文逗号。
// 空格两侧只要有一侧是中文/中文标点，且另一侧不是 / \ ( ) [ ] { } " ' < > | 等符号，就转成逗号。
// 这样能保留示例内容，同时避免把英文/URL/斜杠周围的空间改坏。
function convertExampleSpacesToComma(line) {
    const chars = Array.from(String(line ?? ''));
    const NO_REPLACE = new Set(['/', '\\', '(', ')', '[', ']', '{', '}', '"', "'", '<', '>', '|', '&', '=', ':', ';', ',', '.', '。', '，', '、']);
    let out = '';
    for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        if (ch === ' ' || ch === '\t') {
            const prev = chars[i - 1];
            const next = chars[i + 1];
            const prevCjk = !!prev && isCjkLikeChar(prev);
            const nextCjk = !!next && isCjkLikeChar(next);
            const prevBlocked = !!prev && NO_REPLACE.has(prev);
            const nextBlocked = !!next && NO_REPLACE.has(next);
            if ((prevCjk || nextCjk) && !prevBlocked && !nextBlocked) {
                out += '，';
                continue;
            }
        }
        out += ch;
    }
    return out;
}
export function formatGroupPersonaHint(raw) {
    // 群聊 system prompt 和工具视图共用旧卡片的兼容规则。
    if (!raw)
        return '';
    const lines = raw.split('\n');
    const kept = [];
    let inExampleSection = false;
    for (const line of lines) {
        if (/^##\s*.*回复示例/.test(line)) {
            inExampleSection = true;
            // 保留标题，但把“空格代表分条”的一代语义改写成二代语义
            kept.push(line.replace(/（空格代表前后分两条消息回答）/, '（示例中已用逗号表示停顿；想分多条请用数组）'));
            continue;
        }
        if (inExampleSection && /^(?:##\s|【场景人格)/.test(line)) {
            inExampleSection = false;
        }
        if (inExampleSection) {
            kept.push(convertExampleSpacesToComma(line));
        }
        else if (!GEN1_ROLE_LINE_RE.test(line)) {
            kept.push(line);
        }
    }
    return kept.join('\n');
}
