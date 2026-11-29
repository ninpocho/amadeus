export function normalizeHistoryConfig(raw?: unknown): {
  enabled: boolean;
  limit: number;
  maxAgeMinutes: number;
  wake: boolean;
  includePrivate: boolean;
};
