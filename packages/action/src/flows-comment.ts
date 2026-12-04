import type { FlowReport } from "./flows.ts";
import type { Citation } from "./flows-diagnosis.ts";
type DisplayFlow = Pick<FlowReport, "status"> & Partial<Omit<FlowReport, "status">>;
import { blobUrl, defang, modelText } from "./github.ts";
import { describeSetup } from "./flows-spec.ts";

export const COMMENT_MARKER = "<!-- codehawk:test-run -->";

export const STATUS_TEXT: Record<string, string> = { passed: "Pass", failed: "Fail", blocked: "Could not complete", not_run: "Could not complete" };
const OUTCOME_TEXT: Record<string, string> = { passed: "Pass", application_failure: "Application failure", environment_blocker: "Environment blocker", not_run: STATUS_TEXT.not_run! };
const countLabel = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** One table cell of text that came from a model or a page: one line, no HTML comment, no pipe, cut short. */
export function cell(text: unknown, limit = 160) {
  const clean = modelText(text).replace(/\s+/g, " ").replace(/\|/g, "/").replace(/[<>]/g, "").replace(/([[\]!])/g, "\\$1").replace(/;/g, ",").trim();
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

const codeCell = (text: string, limit: number|undefined) => cell(text, limit).replaceAll("\\[REDACTED\\]", "[REDACTED]");

function where(result: DisplayFlow) {
  if (result.status === "passed") return "";
  const step = result.step ? `Step ${result.step}: ${cell(result.stepText, 90)}` : "";
  // A browser error page (the app stopped answering) says nothing about where in the app the flow was.
  const page = result.url && !/^(?:chrome-error|about):/i.test(result.url) ? `on \`${codeCell(result.url, 80).replace(/`/g, "")}\`` : "";
  const reason = result.reason ? cell(result.reason, 200) : "";
  return [step, page, reason].filter(Boolean).join("<br>");
}

const link = (label: string, url: string | undefined) => (url ? `[${label}](${url})` : "");

function facts(result: DisplayFlow) {
  const lines = [`<details><summary>${cell(result.name, 90)} observed facts</summary>`, "", "Browser steps:"];
  if (result.history?.length) {
    for (const entry of result.history) lines.push(`- Step ${entry.step}: ${cell(entry.summary, 200)} -> ${cell(entry.outcome, 200)}`);
  } else lines.push("- No browser steps were completed.");
  lines.push("", "Console errors:");
  if (result.evidence?.consoleErrors?.length) {
    for (const entry of result.evidence.consoleErrors) {
      const position = entry.url ? ` at \`${codeCell(entry.url, 300).replace(/`/g, "")}${entry.line ? `:${entry.line}${entry.column ? `:${entry.column}` : ""}` : ""}\`` : "";
      lines.push(`- ${cell(entry.text, 500)}${position}`);
    }
  } else lines.push("- None captured.");
  lines.push("", "Network failures:");
  if (result.evidence?.networkFailures?.length) {
    for (const entry of result.evidence.networkFailures) {
      const outcome = entry.kind === "response" ? `HTTP ${entry.status}` : cell(entry.error, 300);
      lines.push(`- ${cell(entry.method, 30)} \`${codeCell(entry.url, 300).replace(/`/g, "")}\` -> ${outcome}`);
    }
  } else lines.push("- None captured.");
  lines.push("", "Application stdout and stderr:");
  if (result.evidence?.applicationLogs?.length) {
    for (const entry of result.evidence.applicationLogs) lines.push(`- ${entry.stream}: ${cell(entry.text, 500)}`);
  } else lines.push("- Not provided.");
  const stopped = where(result);
  if (stopped) lines.push("", `Stopped: ${stopped}`);
  lines.push("", `Final screenshot: ${link("screenshot", result.screenshotUrl) || "not captured"}.`,
    `Video: ${link("video", result.videoUrl) || "not captured"}.`, "", "</details>");
  return lines;
}

function citationSource(repo: string | undefined, sha: string | undefined, citation: Partial<Citation> | null | undefined) {
  const validRepo = typeof repo === "string" && /^[\w.-]+\/[\w.-]+$/.test(repo);
  const validSha = typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha);
  const validCitation = typeof citation?.path === "string" && Number.isSafeInteger(citation.startLine) && citation.startLine! > 0 &&
    Number.isSafeInteger(citation.endLine) && citation.endLine! >= citation.startLine!;
  if (!validCitation) return "source unavailable";
  const rawLabel = `${citation!.path}:L${citation!.startLine}${citation!.endLine! > citation!.startLine! ? `-L${citation!.endLine}` : ""}`;
  const label = cell(rawLabel, 400);
  if (!validRepo || !validSha) return `\`${codeCell(rawLabel, 400)}\``;
  const url = `${blobUrl(repo!, sha!, citation!.path!, citation!.startLine)}${citation!.endLine! > citation!.startLine! ? `-L${citation!.endLine}` : ""}`;
  return `[${label}](${url})`;
}

function diagnosisLine(result: DisplayFlow, repo: string | undefined, sha: string | undefined) {
  const outcome = result.outcome ?? (result.status === "failed" ? "application_failure" : result.status === "blocked" ? "environment_blocker" : "passed");
  if (outcome === "environment_blocker") return "- Environment blocker: diagnosis was not run and this is not a product finding.";
  if (outcome !== "application_failure" || result.diagnosis?.status !== "supported") {
    return "- Inconclusive: the captured runtime evidence does not support a link to changed code.";
  }
  const sources = result.diagnosis.citations.map((citation) => `${citationSource(repo, sha, citation)}: ${cell(citation.basis, 400)}`);
  return `- Application failure: ${cell(result.diagnosis.summary, 600)}${sources.length ? ` ${sources.join(" ")}` : ""}`;
}

/** The one comment a test run keeps on the pull request, found again by its marker and replaced on every run. */
export function flowsComment({ results, spent, cap, repo, sha, runUrl, expiresAt, planned, planNote, target }: { results: DisplayFlow[]; spent: number; cap: number | null; repo?: string; sha?: string; runUrl?: string; expiresAt?: Date | null; planned?: boolean; planNote?: string; target?: { origin: string; environment: string } }) {
  const outcomes = results.length > 0 && results.every((result: object) => Object.hasOwn(result, "outcome"));
  const counts = outcomes
    ? Object.fromEntries(Object.keys(OUTCOME_TEXT).map((key) => [key, results.filter((result) => result.outcome === key).length]))
    : Object.fromEntries(Object.keys(STATUS_TEXT).map((key) => [key, results.filter((result: { status: string; }) => result.status === key).length]));
  const stoppedCounts = outcomes
    ? `${countLabel(counts.application_failure!, "application failure")}, ${countLabel(counts.environment_blocker!, "environment blocker")}`
    : `${counts.failed} failed, ${counts.blocked} could not complete`;
  const commit = String(sha ?? "").slice(0, 12);
  const notRun = counts.not_run ? `, ${counts.not_run} not run` : "";
  const lines = [
    COMMENT_MARKER,
    "### Code Hawk test run",
    ...(target ? [`Target: preview ${codeCell(target.origin, 200).replace(/`/g, "")}`] : []),
    "",
    `${countLabel(results.length, "flow")} on \`${commit}\`: ${counts.passed} passed, ${stoppedCounts}${notRun}.`,
    planned ? "The flows were chosen for this change from the flows file." : "The flows come from the flows file.",
    ...(target ? [`Tested the preview deployment \`${codeCell(target.origin, 200).replace(/`/g, "")}\` in \`${cell(target.environment, 80).replace(/`/g, "")}\`. Application logs were not provided, so diagnosis used browser evidence only.`] : []),
  ];
  if (planNote) lines.push("", cell(planNote, 300));
  lines.push("", "#### Observed facts", "", "| Flow | User | Result | Where it stopped | Recording |", "| --- | --- | --- | --- | --- |");
  for (const r of results) {
    const media = [link("video", r.videoUrl), link("screenshot", r.screenshotUrl)].filter(Boolean).join(" · ");
    const setup = r.setup?.length ? `<br>Set up: ${cell(describeSetup(r.setup), 160)}` : "";
    lines.push(`| ${cell(r.name, 90)}${setup} | ${cell(r.user, 30)} | ${outcomes ? OUTCOME_TEXT[r.outcome!] : STATUS_TEXT[r.status]} | ${where(r)} | ${media} |`);
  }
  lines.push("");
  const stopped = results.filter((entry) => entry.status !== "passed" && entry.status !== "not_run");
  for (const result of stopped) lines.push(...facts(result), "");
  if (stopped.length) {
    lines.push("#### Diagnosis", "");
    for (const result of stopped) lines.push(diagnosisLine(result, repo, sha));
    lines.push("");
  }
  const why = results.filter((r) => r.why).map((r) => `- ${cell(r.name, 90)}: ${cell(r.why, 200)}`);
  if (why.length) lines.push("<details><summary>Why these flows</summary>", "", ...why, "", "</details>", "");
  lines.push(`Model spend $${spent.toFixed(4)}${cap === null ? " (uncapped)" : ` of the $${cap} cap`}.${expiresAt ? ` Links expire ${expiresAt.toISOString().slice(0, 10)}.` : ""}${runUrl ? ` [Run log](${runUrl}).` : ""}`);
  return defang(lines.join("\n"));
}
