import fs from 'node:fs';
import path from 'node:path';
export class TokenRedactor {
    #known = new Set();
    #conversations = new Map();
    #sensitivePattern;
    #secretPattern;
    constructor(sensitivePattern, secretPattern) {
        this.#sensitivePattern = new RegExp(sensitivePattern.source, sensitivePattern.flags.includes('g')
            ? sensitivePattern.flags : sensitivePattern.flags + 'g');
        this.#secretPattern = new RegExp(secretPattern.source, 'g');
    }
    remember(key, value) {
        const token = String(value ?? '');
        const previous = this.#conversations.get(key);
        if (!token || previous?.[0] === token)
            return;
        if (previous?.[1])
            this.#known.delete(previous[1]);
        this.#conversations.set(key, [token, previous?.[0]]);
        this.#known.add(token);
        if (this.#known.size <= 512)
            return;
        // The limit can evict older tokens, while every current token stays protected.
        const current = new Set(this.currentTokens());
        for (const old of this.#known) {
            if (this.#known.size <= 512)
                break;
            if (!current.has(old))
                this.#known.delete(old);
        }
    }
    forget(key, retainForRedaction = false) {
        const tokens = this.#conversations.get(key);
        if (!tokens)
            return;
        for (const token of tokens) {
            if (token && !retainForRedaction)
                this.#known.delete(token);
        }
        this.#conversations.delete(key);
    }
    clear() {
        this.#conversations.clear();
        this.#known.clear();
    }
    currentTokens() {
        return Array.from(this.#conversations.values(), ([current]) => current);
    }
    knownTokens() {
        return this.#known.values();
    }
    containsKnownToken(text) {
        for (const token of this.#known) {
            if (text.includes(token))
                return true;
        }
        return false;
    }
    #redactKnownTokens(text) {
        for (const token of this.#known) {
            if (text.includes(token))
                text = text.split(token).join('***');
        }
        return text;
    }
    redactSensitiveText(text) {
        const raw = String(text ?? '').replace(this.#secretPattern, '********').replace(this.#sensitivePattern, '********');
        return this.#redactKnownTokens(raw);
    }
    redactKnownTokensOnly(text) {
        return this.#redactKnownTokens(String(text ?? '')).replace(this.#secretPattern, '***');
    }
}
export function createCappedLogger(file, maxLines, warn = (message) => console.warn(message)) {
    let lines = -1;
    let retryRotationAt = 0;
    let reportWriteAt = 0;
    function report(operation, error) {
        const code = error?.code ?? 'UNKNOWN';
        try {
            warn(`[bridge] ${operation} ${path.basename(file)} failed (${code})`);
        }
        catch { }
    }
    return function append(text) {
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            if (lines < 0) {
                try {
                    lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
                }
                catch {
                    lines = 0;
                }
            }
            fs.appendFileSync(file, text, 'utf8');
            lines += 1;
            if (lines > maxLines && Date.now() >= retryRotationAt) {
                try {
                    fs.renameSync(file, `${file}.1`);
                    lines = 0;
                }
                catch (error) {
                    retryRotationAt = Date.now() + 60_000;
                    report('rotate', error);
                }
            }
        }
        catch (error) {
            if (Date.now() >= reportWriteAt) {
                reportWriteAt = Date.now() + 60_000;
                report('append', error);
            }
        }
    };
}
export function localClock(atMs = Date.now()) {
    const time = new Date(atMs);
    return [time.getHours(), time.getMinutes(), time.getSeconds()].map(value => String(value).padStart(2, '0')).join(':');
}
const MAX_LINE_LENGTH = 1000;
export function createBridgeLogger({ bridgeFile, activityFile, redactor, stdout = (line) => console.log(line), }) {
    const appendBridge = createCappedLogger(bridgeFile, 2000);
    const appendActivityLine = createCappedLogger(activityFile, 500);
    const throttle = new Map();
    function log(...args) {
        let line;
        try {
            const body = args.map(arg => redactor.redactSensitiveText(typeof arg === 'string' ? arg : JSON.stringify(arg)))
                .join(' ').replace(/[\r\n]+/g, ' ');
            line = `${localClock()} [bridge] ${body.length > MAX_LINE_LENGTH ? `${body.slice(0, MAX_LINE_LENGTH)}…[截断]` : body}`;
        }
        catch {
            line = `${localClock()} [bridge] (日志参数无法序列化)`;
        }
        // A closed stdout pipe must not prevent diagnostics from reaching the file.
        try {
            stdout(line);
        }
        catch { }
        appendBridge(`${line}\n`);
    }
    function appendActivity(line) {
        const safe = redactor.redactSensitiveText(String(line).replace(/[\r\n]+/g, ' '));
        appendActivityLine(`[${localClock()}] ${safe}\n`);
    }
    function logThrottled(tag, ms, message) {
        const now = Date.now();
        if (now - (throttle.get(tag) ?? 0) < ms)
            return false;
        throttle.set(tag, now);
        log(message);
        return true;
    }
    return { log, appendActivity, logThrottled };
}
