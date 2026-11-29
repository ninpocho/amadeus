import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
export function consolePortInUse(port) {
    if (port === 0)
        return 'free';
    if (!Number.isInteger(port) || port < 0 || port > 65535)
        return 'unknown';
    try {
        const sockets = execFileSync('netstat', ['-ano', '-p', 'TCP'], {
            encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
        });
        const listening = new RegExp(`^\\s*TCP\\s+\\S+:${port}\\s+\\S+\\s+LISTENING\\s+\\d+`, 'im');
        return listening.test(sockets) ? 'occupied' : 'free';
    }
    catch {
        return 'unknown';
    }
}
export function createProcessLock({ file, port, probePort = consolePortInUse, checkPid = (pid) => process.kill(pid, 0), }) {
    let owned = false;
    const recoveryFile = `${file}.recovering`;
    function tryCreate(target) {
        try {
            fs.writeFileSync(target, String(process.pid), { flag: 'wx', mode: 0o600 });
            return true;
        }
        catch (error) {
            if (error?.code === 'EEXIST')
                return false;
            throw error;
        }
    }
    function createOwnedLock() {
        owned = tryCreate(file);
        return owned;
    }
    function acquire() {
        if (owned)
            return { ok: true };
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            if (createOwnedLock())
                return { ok: true };
            let pid;
            try {
                pid = Number(fs.readFileSync(file, 'utf8').trim());
            }
            catch (error) {
                if (error?.code !== 'ENOENT')
                    throw error;
                return createOwnedLock() ? { ok: true } : { ok: false, kind: 'occupied' };
            }
            // Exclusive creation can expose an empty file briefly while the PID is written.
            if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff)
                return { ok: false, kind: 'occupied' };
            try {
                checkPid(pid);
            }
            catch (error) {
                if (error?.code === 'ESRCH')
                    return recover(pid);
            }
            // A live or inaccessible PID can be the bridge before it starts listening.
            return { ok: false, kind: 'occupied', pid, portStatus: probePort(port) };
        }
        catch (error) {
            return { ok: false, kind: 'io', error };
        }
    }
    function recover(pid) {
        // Serialize stale lock removal. Another contender may have replaced the lock
        // between the original read and creation of this recovery file.
        if (!tryCreate(recoveryFile))
            return { ok: false, kind: 'occupied', recoveryFile };
        try {
            let currentPid;
            try {
                currentPid = Number(fs.readFileSync(file, 'utf8').trim());
            }
            catch (error) {
                if (error?.code !== 'ENOENT')
                    throw error;
            }
            if (currentPid === pid)
                fs.unlinkSync(file);
            else if (currentPid !== undefined)
                return { ok: false, kind: 'occupied' };
            if (createOwnedLock())
                return { ok: true, recovered: true };
            return { ok: false, kind: 'occupied' };
        }
        finally {
            fs.unlinkSync(recoveryFile);
        }
    }
    function release() {
        if (!owned)
            return;
        try {
            if (Number(fs.readFileSync(file, 'utf8').trim()) === process.pid)
                fs.unlinkSync(file);
            owned = false;
        }
        catch { }
    }
    return { acquire, release };
}
