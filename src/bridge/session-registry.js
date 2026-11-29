export function createSessionRegistry(state) {
    const reverse = new Map(Object.entries(state.sessions).map(([key, id]) => [id, key]));
    const creating = new Map();
    const revisions = new Map();
    let workspace = 0;
    return {
        keyOf(id) { return reverse.get(id); },
        generation(key) { return workspace + '/' + (revisions.get(key) ?? 0); },
        invalidate(key) {
            revisions.set(key, (revisions.get(key) ?? 0) + 1);
            creating.delete(key);
        },
        invalidateAll() {
            workspace++;
            revisions.clear();
            creating.clear();
        },
        bind(key, id, policy) {
            if (state.groupPersonaSessions && state.sessions[key] !== id)
                delete state.groupPersonaSessions[key];
            state.sessions[key] = id;
            state.sessionPolicies[key] = policy;
            reverse.set(id, key);
        },
        detach(key) {
            const id = state.sessions[key];
            delete state.sessions[key];
            delete state.sessionPolicies[key];
            if (state.groupPersonaSessions)
                delete state.groupPersonaSessions[key];
            if (id)
                reverse.delete(id);
            return id;
        },
        async createOnce(key, create) {
            const pending = creating.get(key);
            if (pending)
                return pending;
            const promise = create();
            creating.set(key, promise);
            try {
                return await promise;
            }
            finally {
                if (creating.get(key) === promise)
                    creating.delete(key);
            }
        },
    };
}
