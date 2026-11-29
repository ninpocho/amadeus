type State = {
  sessions: Record<string, string>;
  sessionPolicies: Record<string, string>;
  groupPersonaSessions?: Record<string, string>;
};

export function createSessionRegistry(state: State) {
  const reverse = new Map(Object.entries(state.sessions).map(([key, id]) => [id, key]));
  const creating = new Map<string, Promise<string>>();
  const revisions = new Map<string, number>();
  let workspace = 0;
  return {
    keyOf(id: string) { return reverse.get(id); },
    generation(key: string) { return workspace + '/' + (revisions.get(key) ?? 0); },
    invalidate(key: string) {
      revisions.set(key, (revisions.get(key) ?? 0) + 1);
      creating.delete(key);
    },
    invalidateAll() {
      workspace++;
      revisions.clear();
      creating.clear();
    },
    bind(key: string, id: string, policy: string) {
      if (state.groupPersonaSessions && state.sessions[key] !== id) delete state.groupPersonaSessions[key];
      state.sessions[key] = id;
      state.sessionPolicies[key] = policy;
      reverse.set(id, key);
    },
    detach(key: string) {
      const id = state.sessions[key];
      delete state.sessions[key];
      delete state.sessionPolicies[key];
      if (state.groupPersonaSessions) delete state.groupPersonaSessions[key];
      if (id) reverse.delete(id);
      return id;
    },
    async createOnce(key: string, create: () => Promise<string>) {
      const pending = creating.get(key);
      if (pending) return pending;
      const promise = create();
      creating.set(key, promise);
      try { return await promise; }
      finally { if (creating.get(key) === promise) creating.delete(key); }
    },
  };
}
