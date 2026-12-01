export type SessionRetirement = {
  key: string;
  sessionId?: string;
  reason: 'policy' | 'owner-reset' | 'workspace-reset' | 'character-switch';
};

type LifecycleEvents = {
  'session:retired': SessionRetirement;
  'workspace:reset': { reason: 'workspace-reset' | 'character-switch' };
};

export function createLifecycle() {
  const events: { [Name in keyof LifecycleEvents]: Set<(event: LifecycleEvents[Name]) => void> } = {
    'session:retired': new Set(),
    'workspace:reset': new Set(),
  };
  return {
    on<Name extends keyof LifecycleEvents>(name: Name, listener: (event: LifecycleEvents[Name]) => void): () => void {
      const listeners = events[name];
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    emit<Name extends keyof LifecycleEvents>(name: Name, event: LifecycleEvents[Name]): void {
      for (const listener of events[name]) listener(event);
    },
  };
}

type RemoteCleanup = { stopped: boolean; archived: boolean; errors: string[] };

export async function stopAndArchiveSession(
  sessionId: string,
  { stop, archive }: { stop(id: string): Promise<unknown>; archive(id: string): Promise<unknown> },
): Promise<RemoteCleanup> {
  const result: RemoteCleanup = { stopped: false, archived: false, errors: [] };
  try {
    await stop(sessionId);
    result.stopped = true;
  } catch (error) {
    result.errors.push('停止旧任务：' + (error instanceof Error ? error.message : String(error)));
  }
  try {
    await archive(sessionId);
    result.archived = true;
  } catch (error) {
    result.errors.push('归档：' + (error instanceof Error ? error.message : String(error)));
  }
  return result;
}
