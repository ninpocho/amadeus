import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createProcessLock } from './process-lock.js';
function parseJson(text) {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
}
export function readJsonSafe(file, fallback, required = false) {
    try {
        return parseJson(fs.readFileSync(file, 'utf8'));
    }
    catch (error) {
        if (required) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(`配置文件读取/解析失败：${file}（${message}）`);
        }
        return fallback;
    }
}
export function readConfigObject(file) {
    return readConfigSnapshot(file).config;
}
function readConfigSnapshot(file, create = false) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    }
    catch (error) {
        const code = error?.code;
        if (create && code === 'ENOENT')
            return { config: {} };
        throw new Error(`配置文件读取/解析失败：${file}（${code ?? '读取失败'}）`, { cause: error });
    }
    let parsed;
    try {
        parsed = parseJson(text);
    }
    catch (error) {
        throw new Error(`配置文件读取/解析失败：${file}（JSON 格式错误）`, { cause: error });
    }
    return { text, config: configObject(parsed, file) };
}
function configObject(parsed, file) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        const kind = parsed === null ? 'null' : Array.isArray(parsed) ? '数组' : typeof parsed;
        throw new Error(`config.json 顶层不是对象（实际是 ${kind}），已拒绝改写以免覆盖整份配置：${file}`);
    }
    return parsed;
}
export function renameWithRetry(from, to, attempts = 4) {
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
        try {
            fs.renameSync(from, to);
            return;
        }
        catch (error) {
            lastError = error;
            const code = error?.code;
            if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')
                throw error;
            // Windows can briefly deny replacement while another process has the file open.
            if (attempt + 1 < attempts)
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (attempt + 1));
        }
    }
    throw lastError;
}
export function atomicWriteText(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
        try {
            fs.writeFileSync(fd, text, 'utf8');
        }
        finally {
            fs.closeSync(fd);
        }
        renameWithRetry(temp, file);
    }
    catch (error) {
        try {
            fs.unlinkSync(temp);
        }
        catch { }
        throw error;
    }
}
export function atomicWriteJson(file, value) {
    atomicWriteText(file, JSON.stringify(value, null, 2) + '\n');
}
/** Run a synchronous read/modify/replace under the shared QQ configuration lock. */
export function updateConfig(file, apply, { create = false } = {}) {
    const lock = createProcessLock({ file: `${file}.lock` });
    const delay = new Int32Array(new SharedArrayBuffer(4));
    for (let attempt = 0;; attempt += 1) {
        const result = lock.acquire();
        if (result.ok)
            break;
        if (result.kind === 'io')
            throw result.error;
        if (attempt >= 19) {
            throw Object.assign(new Error('配置正在被其他进程写入或配置锁需要检查，请稍后重试'), { code: 'CONFIG_BUSY', statusCode: 409 });
        }
        Atomics.wait(delay, 0, 0, 15);
    }
    try {
        const { text, config } = readConfigSnapshot(file, create);
        const before = JSON.stringify(config);
        const result = apply(config);
        if (text === undefined || JSON.stringify(config) !== before) {
            const bom = text?.startsWith('\uFEFF') ? '\uFEFF' : '';
            atomicWriteText(file, bom + JSON.stringify(config, null, 2) + '\n');
        }
        return result;
    }
    finally {
        lock.release();
    }
}
export function createJsonStore({ file, defaultValue, normalize, }) {
    let writable = true;
    function degrade(kind, error) {
        writable = false;
        return { value: defaultValue(), issue: { kind, error } };
    }
    return {
        load() {
            let text;
            try {
                text = fs.readFileSync(file, 'utf8');
            }
            catch (error) {
                if (error?.code === 'ENOENT')
                    return { value: defaultValue() };
                return degrade('read', error);
            }
            if (!text.trim())
                return { value: defaultValue() };
            try {
                return { value: normalize(parseJson(text)) };
            }
            catch (error) {
                return degrade('parse', error);
            }
        },
        save(value) {
            if (!writable)
                return false;
            atomicWriteJson(file, value);
            return true;
        },
    };
}
