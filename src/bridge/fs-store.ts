import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function parseJson(text: string): unknown {
  return JSON.parse(text.replace(/^\uFEFF/, ''));
}

export function readJsonSafe(file: string, fallback: unknown, required = false): unknown {
  try {
    return parseJson(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (required) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`配置文件读取/解析失败：${file}（${message}）`);
    }
    return fallback;
  }
}

export function readConfigObject(file: string): Record<string, unknown> {
  const parsed: unknown = readJsonSafe(file, null, true);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const kind = parsed === null ? 'null' : Array.isArray(parsed) ? '数组' : typeof parsed;
    throw new Error(`config.json 顶层不是对象（实际是 ${kind}），已拒绝改写以免覆盖整份配置：${file}`);
  }
  return parsed as Record<string, unknown>;
}

export function renameWithRetry(from: string, to: string, attempts = 4) {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw error;
      // Windows can briefly deny replacement while another process has the file open.
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (attempt + 1)); } catch {}
    }
  }
  throw lastError;
}

export function atomicWriteText(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, text, { encoding: 'utf8', mode: 0o600 });
    renameWithRetry(temp, file);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch {}
    throw error;
  }
}

export function atomicWriteJson(file: string, value: unknown) {
  atomicWriteText(file, JSON.stringify(value, null, 2) + '\n');
}

type LoadIssue = { kind: 'read' | 'parse'; error: unknown };

export function createJsonStore<T>({
  file, defaultValue, normalize,
}: {
  file: string;
  defaultValue: () => T;
  normalize: (value: unknown) => T;
}) {
  let writable = true;

  function degrade(kind: LoadIssue['kind'], error: unknown) {
    writable = false;
    return { value: defaultValue(), issue: { kind, error } };
  }

  return {
    load(): { value: T; issue?: LoadIssue } {
      let text;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { value: defaultValue() };
        return degrade('read', error);
      }
      if (!text.trim()) return { value: defaultValue() };
      try {
        return { value: normalize(parseJson(text)) };
      } catch (error) {
        return degrade('parse', error);
      }
    },
    save(value: T) {
      if (!writable) return false;
      atomicWriteJson(file, value);
      return true;
    },
  };
}
