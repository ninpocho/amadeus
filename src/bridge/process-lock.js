import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
export function consolePortInUse(port) {
    try {
        const sockets = execFileSync('netstat', ['-ano', '-p', 'TCP'], {
            encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
        });
        return new RegExp(`^\\s*TCP\\s+\\S+:${port}\\s+\\S+\\s+LISTENING\\s+\\d+`, 'im').test(sockets);
    }
    catch {
        return true;
    }
}
export function createProcessLock({ file, port, probePort = consolePortInUse, checkPid = (pid) => process.kill(pid, 0), }) {
    let owned = false;
    function tryCreate() {
        try {
            fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
            owned = true;
            return true;
        }
        catch (error) {
            if (error?.code === 'EEXIST')
                return false;
            throw error;
        }
    }
    function acquire() {
        if (owned)
            return { ok: true };
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            if (tryCreate())
                return { ok: true };
            const pid = Number(fs.readFileSync(file, 'utf8').trim());
            if (Number.isInteger(pid) && pid > 0) {
                try {
                    checkPid(pid);
                    if (probePort(port))
                        return { ok: false, kind: 'occupied', pid };
                }
                catch (error) {
                    const code = error?.code;
                    if (code !== 'ESRCH' && (code !== 'EPERM' || probePort(port)))
                        return { ok: false, kind: 'occupied', pid };
                }
            }
            try {
                fs.unlinkSync(file);
            }
            catch { }
            if (tryCreate())
                return { ok: true, recovered: true };
            return { ok: false, kind: 'occupied' };
        }
        catch (error) {
            return { ok: false, kind: 'io', error };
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
