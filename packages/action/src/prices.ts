export interface Price { input: number; output: number }
/** USD per million tokens for supported models. Check provider pricing before adding or changing an entry. */
export const PRICES: Record<string, Price> = {
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-sonnet-4-6": { input: 3, output: 15 },
  "claude-haiku-4-5": { input: 1, output: 5 },
  "gpt-5.6-sol": { input: 4, output: 20 },
  "gpt-5.6-luna": { input: 0.2, output: 1.2 },
  "gemini-3.7-flash": { input: 1.5, output: 7.5 },
  "gemini-3.5-flash-lite": { input: 0.3, output: 2.5 },
};

/** An unpriced model is charged at the dearest rate, so it over-counts and the cap stops it sooner. */
export const CEILING = { input: 10, output: 50 };

export function priceOf(model: string, price?: unknown): Price {
  if (price !== undefined) {
    if (!price || typeof price !== "object" || Array.isArray(price)
      || Object.keys(price).sort().join() !== "input,output"
      || ![(price as Record<string, unknown>).input, (price as Record<string, unknown>).output].every((rate) => typeof rate === "number" && Number.isFinite(rate) && rate > 0)) {
      throw new TypeError("An explicit price needs positive finite input and output rates");
    }
    return price as Price;
  }
  return Object.hasOwn(PRICES, model) ? PRICES[model]! : CEILING;
}

export function costUsd(model: string, inputTokens: number, outputTokens: number, price?: unknown) {
  const rates = priceOf(model, price);
  return (inputTokens * rates.input + outputTokens * rates.output) / 1_000_000;
}
