export function createLifecycle() {
    const events = {
        'session:retired': new Set(),
        'workspace:reset': new Set(),
    };
    return {
        on(name, listener) {
            const listeners = events[name];
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        emit(name, event) {
            for (const listener of events[name])
                listener(event);
        },
    };
}
export async function stopAndArchiveSession(sessionId, { stop, archive }) {
    const result = { stopped: false, archived: false, errors: [] };
    try {
        await stop(sessionId);
        result.stopped = true;
    }
    catch (error) {
        result.errors.push('停止旧任务：' + (error instanceof Error ? error.message : String(error)));
    }
    try {
        await archive(sessionId);
        result.archived = true;
    }
    catch (error) {
        result.errors.push('归档：' + (error instanceof Error ? error.message : String(error)));
    }
    return result;
}
