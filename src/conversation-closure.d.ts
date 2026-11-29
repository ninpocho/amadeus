export function normalizeClosureConfig(raw?: unknown): {
  enabled: boolean;
  cooldownMs: number;
  requireNoOpenQuestion: boolean;
  maxSummaryChars: number;
  maxNextOpeningChars: number;
  promptInWake: boolean;
};
