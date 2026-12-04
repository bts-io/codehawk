import type { ZodSafeParseResult } from "zod";

/** Ordered validation messages with repeated messages kept only once. */
export function problemsFrom(result: ZodSafeParseResult<unknown>): string[] {
  return result.success ? [] : [...new Set(result.error.issues.map((issue) => issue.message))];
}
