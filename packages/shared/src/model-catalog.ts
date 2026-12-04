export const SETUP_PROVIDERS = ["openai", "anthropic", "google", "cloudflare"] as const;
export const MODEL_CATALOG = {
  openai: ["gpt-5.6-sol", "gpt-5.6-luna"],
  anthropic: ["claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5", "claude-opus-4-8", "claude-sonnet-4-6"],
  google: ["gemini-3.7-flash", "gemini-3.5-flash-lite"],
} as const;
export function modelsFor(provider: string, upstream?: string): readonly string[] {
  const key = provider === "cloudflare" ? upstream : provider;
  return key && Object.hasOwn(MODEL_CATALOG, key) ? MODEL_CATALOG[key as keyof typeof MODEL_CATALOG] : [];
}
