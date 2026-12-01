export function createPromptQueue(deliver: (key: string, text: string) => Promise<void>) {
  const tails = new Map<string, Promise<void>>();
  return {
    enqueue(key: string, text: string): Promise<void> {
      const previous = tails.get(key) ?? Promise.resolve();
      const next = previous.then(() => deliver(key, text));
      const settled = next.catch(() => {});
      tails.set(key, settled);
      void settled.then(() => { if (tails.get(key) === settled) tails.delete(key); });
      return next;
    },
  };
}
