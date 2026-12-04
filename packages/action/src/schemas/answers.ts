import { FlowDiagnosisResponseSchema } from "./flows.ts";
import { z } from "zod";
import { SEVERITIES } from "../findings.ts";
import { modelText } from "../github.ts";

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const answerObject = (message: string) => z.custom<Record<string, unknown>>(object, message);

export const SummaryAnswerSchema = answerObject("the answer must be an object").pipe(z.looseObject({
  confidence: z.custom<number>((value) => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 5, "confidence must be a whole number from 1 to 5"),
  confidence_reason: z.custom<string>((value) => typeof value === "string" && !!value.trim(), "confidence_reason must be a non-empty string"),
  impact: z.enum(["high", "medium", "low"], { error: "impact must be high, medium or low" }),
  summary: z.string({ error: "summary must be a string" }),
  changes: z.custom<string[]>((value) => Array.isArray(value) && value.every((item) => typeof item === "string"), "changes must be a list of strings"),
  files: z.custom<{file: string; change: string}[]>((value) => Array.isArray(value) && value.every((item) => item && typeof item.file === "string" && typeof item.change === "string"), "files must be a list of {file, change}"),
}));

export const ReplyAnswerSchema = z.custom<{ answer: string }>((value) => typeof (value as { answer?: unknown } | null)?.answer === "string", "answer must be a non-empty string")
  .pipe(z.custom<{ answer: string }>((value) => !!modelText((value as { answer: string }).answer).trim(), "answer must be a non-empty string"));

export const ConfirmAnswerSchema = answerObject("the answer must be a JSON object").pipe(z.looseObject({
  confirmed: z.boolean({ error: "confirmed must be true or false" }),
  reason: z.custom((value) => !!String(value ?? "").trim(), "reason is missing"),
  severity: z.custom((value) => SEVERITIES.includes(String(value ?? "").toLowerCase()), `severity must be one of ${SEVERITIES.join(", ")}`),
}));

export const FIX_ANSWER_LIMITS = { summary: 300, diff: 100_000 };
export const FixAnswerSchema = answerObject("the answer must be a JSON object").pipe(z.looseObject({
  summary: z.string({ error: "summary must be a string" }).optional(),
  diff: z.string({ error: "diff must be a string" }).optional(),
  cannot_fix: z.string({ error: "cannot_fix must be a string" }).optional(),
})).pipe(z.custom<{ summary?: string; diff?: string; cannot_fix?: string }>().superRefine((value, context) => {
  const { summary = "", diff = "", cannot_fix: cannot = "" } = value;
  if (cannot.trim()) return;
  const problem = (message: string) => context.addIssue({ code: "custom", message });
  if (!summary.trim()) problem("summary is empty and cannot_fix is empty");
  if (!diff.trim()) problem("diff is empty and cannot_fix is empty");
  if (summary.length > FIX_ANSWER_LIMITS.summary) problem(`summary must be at most ${FIX_ANSWER_LIMITS.summary} characters`);
  if (diff.length > FIX_ANSWER_LIMITS.diff) problem(`diff must be at most ${FIX_ANSWER_LIMITS.diff} characters`);
}));

export function diagnosisAnswerSchema(allowedLines: Map<string, Set<number | null>>) {
  return FlowDiagnosisResponseSchema(allowedLines);
}

export function decisionEffectsSchema(memory: import("../review-memory.ts").ReviewMemory) {
  if (!memory.promptDecisions.length) return z.unknown();
  return z.custom((value) => Array.isArray((value as {decision_effects?: unknown} | null)?.decision_effects), "decision_effects must be a list when repository review decisions are supplied")
    .pipe(z.unknown().superRefine((value, context) => {
    const problem = (message: string) => context.addIssue({ code: "custom", message });
  const supplied = new Map(memory.promptDecisions.map((decision) => [decision.id, decision]));
  const seen = new Set();
  ((value as { decision_effects: { decision_id?: unknown; effect?: unknown }[] }).decision_effects).forEach((effect, index) => {
    const id = effect?.decision_id;
    const expected = supplied.get(id as string);
    if (!expected) problem(`decision effect ${index + 1}: ${String(id)} was not supplied`);
    if (!["suppressed", "raised"].includes(effect?.effect as string)) problem(`decision effect ${index + 1}: effect must be suppressed or raised`);
    if (expected && ((expected.disposition === "dismissed") !== (effect.effect === "suppressed"))) {
      problem(`decision effect ${index + 1}: ${effect.effect} does not match the ${expected.disposition} decision`);
    }
    if (seen.has(id)) problem(`decision effect ${index + 1}: ${String(id)} is repeated`);
    seen.add(id);
  });


  }));
}
