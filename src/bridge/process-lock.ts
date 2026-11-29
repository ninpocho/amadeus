import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

type PortStatus = 'occupied' | 'free' | 'unknown';

export function consolePortInUse(port: number): PortStatus {
  if (port === 0) return 'free';
  if (!Number.isInteger(port) || port < 0 || port > 65535) return 'unknown';
  try {
    const sockets = execFileSync('netstat', ['-ano', '-p', 'TCP'], {
      encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const listening = new RegExp(`^\\s*TCP\\s+\\S+:${port}\\s+\\S+\\s+LISTENING\\s+\\d+`, 'im');
    return listening.test(sockets) ? 'occupied' : 'free';
  } catch {
    return 'unknown';
  }
}

type LockResult =
  | { ok: true; recovered?: true }
  | { ok: false; kind: 'occupied'; pid?: number; portStatus?: PortStatus; recoveryFile?: string }
  | { ok: false; kind: 'io'; error: unknown };

export function createProcessLock({
  file, port, probePort = consolePortInUse, checkPid = (pid: number) => process.kill(pid, 0),
}: {
  file: string;
  port: number;
  probePort?: (port: number) => PortStatus;
  checkPid?: (pid: number) => void;
}) {
  let owned = false;
  const recoveryFile = `${file}.recovering`;

  function tryCreate(target: string) {
    try {
      fs.writeFileSync(target, String(process.pid), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') return false;
      throw error;
    }
  }

  function createOwnedLock(): boolean {
    owned = tryCreate(file);
    return owned;
  }

  function acquire(): LockResult {
    if (owned) return { ok: true };
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (createOwnedLock()) return { ok: true };
      let pid;
      try {
        pid = Number(fs.readFileSync(file, 'utf8').trim());
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
        return createOwnedLock() ? { ok: true } : { ok: false, kind: 'occupied' };
      }
      // Exclusive creation can expose an empty file briefly while the PID is written.
      if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return { ok: false, kind: 'occupied' };
      try {
        checkPid(pid);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ESRCH') return recover(pid);
      }
      // A live or inaccessible PID can be the bridge before it starts listening.
      return { ok: false, kind: 'occupied', pid, portStatus: probePort(port) };
    } catch (error) {
      return { ok: false, kind: 'io', error };
    }
  }

  function recover(pid: number): LockResult {
    // Serialize stale lock removal. Another contender may have replaced the lock
    // between the original read and creation of this recovery file.
    if (!tryCreate(recoveryFile)) return { ok: false, kind: 'occupied', recoveryFile };
    try {
      let currentPid;
      try {
        currentPid = Number(fs.readFileSync(file, 'utf8').trim());
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      }
      if (currentPid === pid) fs.unlinkSync(file);
      else if (currentPid !== undefined) return { ok: false, kind: 'occupied' };
      if (createOwnedLock()) return { ok: true, recovered: true };
      return { ok: false, kind: 'occupied' };
    } finally {
      fs.unlinkSync(recoveryFile);
    }
  }

  function release() {
    if (!owned) return;
    try {
      if (Number(fs.readFileSync(file, 'utf8').trim()) === process.pid) fs.unlinkSync(file);
      owned = false;
    } catch {}
  }

  return { acquire, release };
}
