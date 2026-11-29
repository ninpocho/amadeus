import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
function readWindowsSockets() {
    return execFileSync('netstat', ['-ano', '-p', 'TCP'], {
        encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
}
export function consolePortInUse(port, readSockets = readWindowsSockets) {
    if (port === 0)
        return { status: 'free' };
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
        return { status: 'unknown', code: 'ERR_INVALID_PORT' };
    }
    try {
        const listening = new RegExp(`^\\s*TCP\\s+\\S+:${port}\\s+\\S+\\s+LISTENING\\s+\\d+`, 'im');
        return { status: listening.test(readSockets()) ? 'occupied' : 'free' };
    }
    catch (error) {
        const { code, status } = error ?? {};
        return {
            status: 'unknown',
            code: typeof code === 'string' ? code : typeof status === 'number' ? status : 'NETSTAT_FAILED',
        };
    }
}
function readLockPid(file) {
    try {
        const pid = Number(fs.readFileSync(file, 'utf8').trim());
        return Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff ? pid : undefined;
    }
    catch (error) {
        if (error?.code === 'ENOENT')
            return null;
        throw error;
    }
}
function removeClaim(claim) {
    fs.rmSync(path.join(claim, 'pid'), { force: true });
    try {
        fs.rmdirSync(claim);
    }
    catch (error) {
        if (error?.code !== 'ENOENT')
            throw error;
    }
}
export function createProcessLock({ file, port, probePort = consolePortInUse, checkPid = (pid) => process.kill(pid, 0), }) {
    let owned = false;
    const recoveryFile = `${file}.recovering`;
    const claimPrefix = `${path.basename(recoveryFile)}.`;
    const lockDir = path.dirname(file);
    function pidIsDead(pid) {
        try {
            checkPid(pid);
            return false;
        }
        catch (error) {
            return error?.code === 'ESRCH';
        }
    }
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
            fs.mkdirSync(lockDir, { recursive: true });
            if (createOwnedLock())
                return { ok: true };
            const pid = readLockPid(file);
            if (pid === null) {
                return createOwnedLock() ? { ok: true } : { ok: false, kind: 'occupied' };
            }
            // Exclusive creation can expose an empty file briefly while the PID is written.
            if (pid === undefined)
                return { ok: false, kind: 'occupied' };
            if (pidIsDead(pid))
                return recover(pid);
            // A live or inaccessible PID can be the bridge before it starts listening.
            return { ok: false, kind: 'occupied', pid, portProbe: probePort(port) };
        }
        catch (error) {
            return { ok: false, kind: 'io', error };
        }
    }
    function publishLock(ownerFile, target) {
        try {
            // Publish the fully written PID exclusively, including if the process dies mid-write.
            fs.linkSync(ownerFile, target);
            return true;
        }
        catch (error) {
            if (error?.code === 'EEXIST')
                return false;
            throw error;
        }
    }
    function withRecoveryClaim(stalePid, claim, ownerFile) {
        let published = publishLock(ownerFile, recoveryFile);
        if (!published) {
            const recoveryPid = readLockPid(recoveryFile);
            if (recoveryPid === null) {
                published = publishLock(ownerFile, recoveryFile);
            }
            else if (recoveryPid !== undefined && pidIsDead(recoveryPid)) {
                // Every contender registers before scanning. Two contenders cannot both
                // miss each other's claim while either is deleting the fixed marker.
                for (const entry of fs.readdirSync(lockDir, { withFileTypes: true })) {
                    if (!entry.isDirectory() || !entry.name.startsWith(claimPrefix) || entry.name === path.basename(claim))
                        continue;
                    const claimant = Number(/^(\d+)-[A-Za-z0-9]+$/.exec(entry.name.slice(claimPrefix.length))?.[1]);
                    if (!Number.isInteger(claimant) || claimant <= 0 || claimant > 0x7fffffff)
                        continue;
                    if (!pidIsDead(claimant))
                        return null;
                    removeClaim(path.join(lockDir, entry.name));
                }
                if (readLockPid(recoveryFile) === recoveryPid && pidIsDead(recoveryPid)) {
                    fs.unlinkSync(recoveryFile);
                }
                published = publishLock(ownerFile, recoveryFile);
            }
            if (!published) {
                return { ok: false, kind: 'occupied', recovery: { file: recoveryFile, pid: readLockPid(recoveryFile) ?? undefined } };
            }
        }
        try {
            const currentPid = readLockPid(file);
            if (currentPid === stalePid && pidIsDead(stalePid))
                fs.unlinkSync(file);
            else if (currentPid !== null)
                return { ok: false, kind: 'occupied' };
            owned = publishLock(ownerFile, file);
            if (owned)
                return { ok: true, recovered: true };
            return { ok: false, kind: 'occupied' };
        }
        finally {
            fs.unlinkSync(recoveryFile);
        }
    }
    function recover(pid) {
        for (let attempt = 0; attempt < 5; attempt += 1) {
            const claim = fs.mkdtempSync(path.join(lockDir, `${claimPrefix}${process.pid}-`));
            const ownerFile = path.join(claim, 'pid');
            try {
                fs.writeFileSync(ownerFile, String(process.pid), { mode: 0o600 });
                const result = withRecoveryClaim(pid, claim, ownerFile);
                if (result)
                    return result;
            }
            finally {
                removeClaim(claim);
            }
            // Competing recoverers withdraw their claims before retrying at staggered intervals.
            if (attempt < 4)
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 + Math.random() * 20);
        }
        return { ok: false, kind: 'occupied', recovery: { file: recoveryFile, pid: readLockPid(recoveryFile) ?? undefined } };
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
