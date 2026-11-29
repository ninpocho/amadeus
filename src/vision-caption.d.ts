export function normalizeCaptionConfig(raw?: unknown): {
  enabled: boolean;
  baseUrl: string;
  model: string;
  apiKey: string;
  prompt: string;
  maxChars: number;
  timeoutMs: number;
  cacheSize: number;
  minIntervalMs: number;
  ffmpegPath: string;
  transcodeTimeoutMs: number;
};
