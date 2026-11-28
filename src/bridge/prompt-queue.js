// A submission ends when deliver returns. DSH reports turn completion separately.
export function createPromptQueue(deliver) {
    const entries = new Map();
    async function run(key, entry) {
        entry.running = true;
        let item;
        while ((item = entry.waiting.shift())) {
            try {
                item.resolve(await deliver(key, item.text, item.options));
            }
            catch (error) {
                item.reject(error);
            }
        }
        // A reset can install a new queue while the old submission is in flight.
        if (entries.get(key) === entry)
            entries.delete(key);
    }
    function reset(key, reason) {
        const entry = entries.get(key);
        if (!entry)
            return;
        entries.delete(key);
        for (const item of entry.waiting.splice(0))
            item.reject(new Error(reason));
    }
    return {
        enqueue(key, text, options) {
            let entry = entries.get(key);
            if (!entry) {
                entry = { running: false, waiting: [] };
                entries.set(key, entry);
            }
            return new Promise((resolve, reject) => {
                entry.waiting.push({ text, options, resolve, reject });
                if (!entry.running)
                    void run(key, entry);
            });
        },
        status(key) {
            const entry = entries.get(key);
            if (!entry)
                return 'idle';
            return entry.running ? 'running' : 'queued';
        },
        reset,
        resetAll(reason) {
            for (const key of entries.keys())
                reset(key, reason);
        },
    };
}
