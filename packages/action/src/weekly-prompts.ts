import { problemsFrom } from "@codehawk/shared";
import { ConfirmAnswerSchema } from "./schemas/answers.ts";
import type { Finding } from "./findings.ts";
export interface ConfirmAnswer { confirmed: boolean; reason?: unknown; severity?: unknown }
import { SEVERITIES } from "./findings.ts";

function sharedStart({ about, projectRulesFile }: { about: string; projectRulesFile: string }) {
  const given = projectRulesFile ? `the project's ${projectRulesFile}, the area's rule file` : "the area's rule file";
  return [
    ...(about ? [about.trim(), ""] : []),
    `You are given ${given}, and one batch of the area's files at one commit with original line numbers.
Focus on the contents shown in this batch. A large file may be shown in sections, each marked with its line range.`,
  ].join("\n");
}

const HOW_TO_REPORT = `## How to report

Work like a careful senior reviewer who has to defend every finding to the person who wrote the code.

- Trace each finding through the code you were shown before you report it. Name the function, the input and the path
  through it. If a check you were shown (a guard, a hook, a transaction, a refusal) already stops the case, drop it.
  If the case depends on what a file you were not shown does, drop it.
- Cite only files you were shown, at a line number as printed beside the line. The line is where the fault is, not the
  top of the file.
- failing_case is concrete: the exact request, input or sequence of steps, what happens, and what should happen
  instead. "Could", "might" or "may lead to" without a sequence that shows it is not a finding.
- evidence quotes the few lines (at most 12) from the cited file that show the fault, copied exactly, line numbers
  left out.
- related_files lists up to three other files you were shown that the case runs through (callers, the guard that is
  missing a case). It may be empty.
KIND_RULE- Severity is one of ${SEVERITIES.join(", ")}:
  blocker: SEVERITY_BLOCKER
  small: a real fault with a fix under about 15 minutes.
  theoretical: needs an exact timing, a double failure, or a state a real user cannot reach.
- Never quote a secret, token, key or password, even from a test file or an example. Name the variable instead.
- The project's rules file is a summary. Where the area rule or a file in the area says more precisely what is
  allowed, that wins, and code that follows it is not a fault.
- A design choice the rule file states on purpose is not a fault. Style, naming, missing comments and missing tests are
  not findings.
- Plain language, no em or en dashes, no semicolons.
- MAX_FINDINGS findings at most, the most serious first. An empty list is a fine result: padding the list is worse than
  a clean week.

Answer with only this JSON, no prose and no code fence:
{"findings":[{"title":"one plain sentence naming the fault","severity":"blocker|small|theoretical","kind":"KIND",
"file":"path/from/the/repo/root.ts","line":40,"failing_case":"...","evidence":"...","related_files":["..."]}]}`;

export type FindKind = "security" | "bug" | "both";

const BLOCKER = {
  security: "a data leak across tenants or accounts, an auth bypass, a secret exposed, or a wrong result a real user would hit.",
  bug: "data loss, a wrong figure or result a real user would see, or a crash or dead end on a path users hit.",
  both: `a data leak across tenants or accounts, an auth bypass, a secret exposed, data loss, a wrong figure or
  result a real user would see, or a crash or dead end on a path users hit.`,
};

const OPENING = {
  security: (project: string) => `You review one area of ${project} for security faults.`,
  bug: (project: string) => `You hunt for bugs in one area of ${project}.`,
  both: (project: string) => `You review one area of ${project} for security faults and bugs.`,
};

/**
 * The find pass instructions for `kind`: security, bug, or both in one pass, used when both finders run on the same
 * model so a batch costs one call. `about` describes the project, `securityFocus` and `bugFocus` list what to look for.
 */
export function findSystem(kind: FindKind, { project = "this repository", about = "", projectRulesFile = "", securityFocus = [], bugFocus = [] }: { project?: string; about?: string; projectRulesFile?: string; securityFocus?: string[]; bugFocus?: string[] } = {}) {
  const focus = (items: string[]) => items.map((item) => `- ${item}`);
  const lookFor = kind === "both"
    ? ["## Security faults to look for", "", ...focus(securityFocus), "", "## Bugs to look for", "", ...focus(bugFocus)]
    : ["## What to look for", "", ...focus(kind === "security" ? securityFocus : bugFocus)];
  return [
    OPENING[kind](project),
    "",
    sharedStart({ about, projectRulesFile }),
    "",
    ...lookFor,
    "",
    HOW_TO_REPORT
      .replace("SEVERITY_BLOCKER", BLOCKER[kind])
      .replace("KIND_RULE", kind === "both" ? "- kind is security for a security fault and bug for any other fault.\n" : "")
      .replace("MAX_FINDINGS", kind === "both" ? "Fifteen" : "Ten")
      .replace("KIND", kind === "both" ? "security|bug" : kind),
  ].join("\n");
}

export const confirmSystem = (project = "this repository") => `You check one finding another reviewer made about ${project}, against the code at one commit. You are the
second pair of eyes: a finding you confirm becomes an issue someone has to work on, so confirm only what the code
shows.

You are given the finding, the area's rule file, the cited files and the local files they import directly, all with
line numbers. Files left out for size are listed by name.

- Read the cited line and follow the failing case through the code you were given, step by step.
- confirmed is true only when the failing case really happens as described with the code shown. It is false when a
  check in the code shown stops it, when the cited line does not do what the finding says, when the case needs a file
  you were not given to behave in a way you cannot see, or when the rule file states the behaviour on purpose.
- When it is real but less serious than claimed, confirm it and lower the severity. Never raise it. The levels, most
  serious first: blocker (data leak, auth bypass, data loss, a wrong result a real user would hit), small (a real fault
  with a small fix), theoretical (needs an exact timing, a double failure or a state a user cannot reach).
- reason is one plain sentence naming the line or check that decided it. No em or en dashes, no semicolons.

Answer with only this JSON, no prose and no code fence:
{"confirmed":true,"reason":"...","severity":"blocker|small|theoretical"}`;

/** The problems with a confirmer's answer, for completeJson's validate. */
export function confirmProblems(value: unknown) {
  return problemsFrom(ConfirmAnswerSchema.safeParse(value));
}

/** The severity after confirmation: the confirmer may lower it, never raise it. */
export function settledSeverity(found: string, confirmed: unknown) {
  const given = String(confirmed ?? "").toLowerCase();
  if (!SEVERITIES.includes(given)) return found;
  return SEVERITIES.indexOf(given) > SEVERITIES.indexOf(found) ? given : found;
}

export function confirmPrompt({ finding, ruleText, rulePath, area, sha, fileBlocks, missing }: { finding: Finding; ruleText: string; rulePath: string; area: string; sha: string; fileBlocks: string[]; missing: string[] }) {
  return [
    `Area: ${area}`,
    `Commit: ${sha}`,
    "",
    "## The finding",
    "",
    JSON.stringify(
      {
        title: finding.title,
        severity: finding.severity,
        kind: finding.kind,
        file: finding.file,
        line: finding.line,
        failing_case: finding.failing_case,
        evidence: finding.evidence,
      },
      null,
      2,
    ),
    "",
    `## ${rulePath}`,
    "",
    ruleText,
    "",
    ...(missing.length ? ["## Files not given (too large for the budget or not in the repository)", "", ...missing.map((f) => `- ${f}`), ""] : []),
    "## The cited files and the files they import, with line numbers",
    "",
    fileBlocks.join("\n\n"),
  ].join("\n");
}
