import { z } from "zod";
import { problemsFrom } from "@codehawk/shared";
import type { Finding, FindingResult } from "../findings.ts";

export const SEVERITIES = ["blocker", "small", "theoretical"];
export const KINDS = ["security", "bug"];

/**
 * A repo path as it sits in the tree: no backticks or quotes, no runner checkout prefix, no `./` or leading slash, and
 * no line suffix. The line, when the path carried one (`a.ts:40`, `a.ts#L40`, `a.ts:40-45`), is returned beside it.
 */
export function normalisePath(raw: unknown) {
  let path = String(raw ?? "")
    .replace(/[`"']/g, "")
    .trim()
    .replace(/\\/g, "/");
  path = path.replace(/^\/home\/runner\/work\/[^/]+\/[^/]+\//, "");
  path = path.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
  let line = null;
  const suffix = /(?::(\d+)(?:[-:]\d+)?|#L(\d+)(?:-L?\d+)?)$/.exec(path);
  if (suffix) {
    line = Number(suffix[1] ?? suffix[2]);
    path = path.slice(0, suffix.index);
  }
  return { path, line };
}

const oneLine = (text: unknown) => String(text ?? "").replace(/\s+/g, " ").trim();
const REPOSITORY = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

export const FindingSchema = z.preprocess((raw, context) => {

  const problems = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) { context.addIssue({ code: "custom", message: "a finding must be an object" }); return z.NEVER; }
  const title = oneLine((raw as Record<string, unknown>).title);
  const severity = oneLine((raw as Record<string, unknown>).severity).toLowerCase();
  const kind = oneLine((raw as Record<string, unknown>).kind).toLowerCase();
  const { path: file, line: suffixLine } = normalisePath((raw as Record<string, unknown>).file);
  const given = (raw as Record<string, unknown>).line === undefined || (raw as Record<string, unknown>).line === null || (raw as Record<string, unknown>).line === "" ? null : Number((raw as Record<string, unknown>).line);
  const line = given ?? suffixLine;
  const failingCase = String((raw as Record<string, unknown>).failing_case ?? "").trim();
  const evidence = String((raw as Record<string, unknown>).evidence ?? "").trim();
  let relatedEvidence = null;
  if (!title) problems.push("title is missing");
  if (!SEVERITIES.includes(severity)) problems.push(`severity must be one of ${SEVERITIES.join(", ")}`);
  if (!KINDS.includes(kind)) problems.push(`kind must be one of ${KINDS.join(", ")}`);
  if (!file) problems.push("file is missing");
  else if (file.split("/").includes("..")) problems.push("file must be a path inside the repository");
  if (!Number.isInteger(line) || line! < 1) problems.push("line must be a whole number from 1");
  if (!failingCase) problems.push("failing_case is missing");
  if (!evidence) problems.push("evidence is missing");
  if ((raw as Record<string, unknown>).related_evidence !== undefined) {
    const related: Record<string, unknown> = (raw as Record<string, unknown>).related_evidence && typeof (raw as Record<string, unknown>).related_evidence === "object" && !Array.isArray((raw as Record<string, unknown>).related_evidence)
      ? (raw as Record<string, unknown>).related_evidence as Record<string, unknown> : {};
    const repository = oneLine(related.repository);
    const { path } = normalisePath(related.file);
    const relatedLine = Number(related.line);
    if (!REPOSITORY.test(repository)) problems.push("related_evidence.repository must be owner/repository");
    if (!path || path.split("/").includes("..")) problems.push("related_evidence.file must be a path inside the related repository");
    if (!Number.isInteger(relatedLine) || relatedLine < 1) problems.push("related_evidence.line must be a whole number from 1");
    if (REPOSITORY.test(repository) && path && !path.split("/").includes("..") && Number.isInteger(relatedLine) && relatedLine > 0) {
      relatedEvidence = { repository, file: path, line: relatedLine };
    }
  }
  if (problems.length) { for (const message of problems) context.addIssue({ code: "custom", message }); return z.NEVER; }
  const rule = typeof (raw as Record<string, unknown>).rule === "string" ? normalisePath((raw as Record<string, unknown>).rule).path : "";
  const fix = (raw as Record<string, unknown>).suggestion;
  const suggestion = fix && typeof fix === "object" && !Array.isArray(fix) && typeof (fix as Record<string, unknown>).start_line === "number" &&
    typeof (fix as Record<string, unknown>).end_line === "number" && typeof (fix as Record<string, unknown>).code === "string"
    ? { start_line: (fix as Record<string, unknown>).start_line, end_line: (fix as Record<string, unknown>).end_line, code: (fix as Record<string, unknown>).code } : null;
  return { title: title.slice(0, 250), severity: severity as Finding["severity"], kind: kind as Finding["kind"], file, line: line!,  failing_case: failingCase, evidence, ...(rule ? { rule } : {}),
    ...(relatedEvidence ? { related_evidence: relatedEvidence } : {}),
    ...(suggestion ? { suggestion: suggestion as NonNullable<Finding["suggestion"]> } : {}) };

}, z.custom<Finding>());

export function parseFindingResponse(input: unknown) {
  let value: unknown = input;
  if (typeof input === "string") {
    try {
      value = JSON.parse(input);
    } catch {
      return { findings: [], rejected: [{ index: -1, problems: ["the answer is not valid JSON"] }] };
    }
  }
  const list = Array.isArray(value) ? value : (value as Record<string, unknown> | null)?.findings;
  if (!Array.isArray(list)) return { findings: [], rejected: [{ index: -1, problems: ["no findings array"] }] };
  const findings: Finding[] = [];
  const rejected: { index: number; title: string|null; problems: string[]; }[] = [];
  list.forEach((raw, index) => {
    const parsed = FindingSchema.safeParse(raw);
    const result: FindingResult = parsed.success ? { finding: parsed.data } : { problems: problemsFrom(parsed) };
    if (result.finding) findings.push(result.finding);
    else rejected.push({ index, title: oneLine(raw?.title) || null, problems: result.problems });
  });
  return { findings, rejected };
}

export const FindingsResponseSchema = z.unknown().transform((value, context) => {
  const result = parseFindingResponse(value);
  for (const rejected of result.rejected) context.addIssue({ code: "custom", message: rejected.index < 0 ? rejected.problems.join(", ") : `finding ${rejected.index + 1}: ${rejected.problems.join(", ")}` });
  return result.findings;
});
