import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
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
    const parsed = readJsonSafe(file, null, true);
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
            try {
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (attempt + 1));
            }
            catch { }
        }
    }
    throw lastError;
}
export function atomicWriteText(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
        fs.writeFileSync(temp, text, { encoding: 'utf8', mode: 0o600 });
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
