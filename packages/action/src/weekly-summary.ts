import { spendLine } from "./settings.ts";

import type { Spend, SpendEntry } from "./gateway.ts";
import type { WeeklyOutcome, WeeklyCoverage } from "./weekly.ts";
interface SpendRow { model: string; calls: number; input: number; output: number; usd: number; estimated: boolean | undefined }
import { blobUrl, modelText } from "./github.ts";

const where = (repo: string, sha: string, f: { file: string; line: number|null|undefined; }) => `[\`${f.file}\` line ${f.line}](${blobUrl(repo, sha, f.file, f.line)})`;

export const summaryTitle = (area: string, date: string) => `Weekly review: ${area} (${date})`;
const weeklyFilingRule = "Weekly findings are filed only after a second, different model checks them.";
export const missingCheckerNote = `${weeklyFilingRule} No different model is configured for one or more findings.`;

/** Spend grouped by inference profile, connection and model. */
export function profileSpendTable(spend: Pick<Spend, "calls">) {
  const groups = new Map<string, SpendRow & SpendEntry>();
  for (const call of spend.calls) {
    const key = JSON.stringify([call.profile, call.connection, call.model]);
    const row = groups.get(key) ?? { ...call, calls: 0, input: 0, output: 0, usd: 0, estimated: false };
    row.calls++;
    row.input += call.input!;
    row.output += call.output!;
    row.usd += call.usd;
    row.estimated ||= call.estimated;
    groups.set(key, row);
  }
  return [
    "| Profile | Connection | Model | Calls | Tokens in | Tokens out | USD |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: |",
    ...[...groups.values()].sort((a, b) => b.usd - a.usd).map((r) =>
      `| ${r.profile} | ${r.connection} | ${r.model} | ${r.calls} | ${r.input} | ${r.output} | ${r.usd.toFixed(4)}${r.estimated ? " (part estimated)" : ""} |`),
  ];
}

export function inferenceSelections(spend: Pick<Spend, "calls">) {
  const selections = [...new Set(spend.calls.map((c) => `${c.role}: ${c.profile} (${c.connection}, ${c.model})`))];
  return `Inference selections: ${selections.join(", ") || "no calls"}.`;
}

/** The one summary issue of a run. Everything a reader needs to judge the run without opening the logs. */
export function summaryBody({ repo, area, sha, date, coverage, batchCount, passes, capped = false, missingChecker = false, confirmed, unconfirmed, dropped, unchecked, filing, spend, dryRun, details = true }: { repo: string; area: string; sha: string; date: string; coverage: WeeklyCoverage; batchCount: number; capped?: boolean; missingChecker?: boolean; spend: Spend; dryRun?: boolean | undefined; details?: boolean } & Pick<WeeklyOutcome, "passes" | "confirmed" | "unconfirmed" | "dropped" | "unchecked" | "filing">) {
  const { total, reviewedNow, earlier, pending, unreadable, excluded, resumedFrom } = coverage;
  const label = { both: "Find", security: "Security", bug: "Bug" };
  const passRows = [...new Set(passes.map((p) => p.kind))].map((kind) => {
    const results = passes.filter((p) => p.kind === kind);
    const model = [...new Set(results.map((p) => p.model).filter(Boolean))].join(", ");
    const done = results.filter((p) => !p.error).length;
    const found = results.flatMap((p) => p.findings);
    const kinds = kind === "both" ? ` (${["security", "bug"].map((k) => `${found.filter((f) => f.finding.kind === k).length} ${k}`).join(", ")})` : "";
    const error = results.find((p) => p.error)?.error;
    const status = batchCount === 1 && error ? `failed: ${error}` :
      `${found.length} found${kinds}, ${done} of ${batchCount} batches${error ? ` (first failure: ${error})` : ""}`;
    return `| ${label[kind]} pass${model ? ` (${model})` : ""} | ${status} |`;
  });
  const overview = [
    `Weekly review of the \`${area}\` area on ${date}, at [${sha.slice(0, 7)}](https://github.com/${repo}/commit/${sha}).`,
    "",
    ...(missingChecker ? [
      "### A second model checks each finding",
      "",
      missingCheckerNote,
      "",
      "Add a model different from the finder models to `.github/codehawk.json` on your default branch.",
      "",
      "```json",
      '{ "jobs": { "weekly_confirm": { "model": "a-different-model" } } }',
      "```",
      "",
      "If the checker uses a different provider, set its `provider` and forward its secret from the weekly caller workflow.",
      "",
    ] : [weeklyFilingRule, ""]),
    "| Step | Count |",
    "| --- | --- |",
    ...(passRows.length ? passRows : ["| Find pass | nothing to review |"]),
    `| Dropped before checking | ${dropped.length} |`,
    `| Not confirmed | ${unconfirmed.length} |`,
    ...(unchecked.length ? [`| Not checked | ${unchecked.length} |`] : []),
    `| Confirmed | ${confirmed.length} |`,
    ...(filing ? [`| Filed as new issues | ${filing.filed.length} |`, `| Already on an issue | ${filing.seenAgain.length} |`] : []),
    `| Files reviewed this run | ${reviewedNow} of ${total} |`,
    `| Reviewed earlier, unchanged since | ${earlier} |`,
    `| Still to review | ${pending.length} |`,
    `| Left out as data | ${excluded} |`,
    "",
  ];
  if (resumedFrom) overview.push(`This run continued from the review at ${resumedFrom.slice(0, 7)}: files left over then and files changed since came first.`, "");
  if (pending.length) overview.push(`**Coverage incomplete.** ${pending.length} files are still to review. The next review of this area starts with them.`, "");
  if (capped) overview.push("The run's spend cap stopped further review calls.", "");
  if (dryRun) overview.push("This was a dry run, so nothing was filed.", "");
  const lines: string[] = [];
  if (filing?.filed.length) {
    lines.push("### Filed", "", ...filing.filed.map((f) => `- #${f.number} ${f.title}`), "");
  }
  if (filing?.seenAgain.length) {
    lines.push("### Already on an issue", "", ...filing.seenAgain.map((f) => `- #${f.number} (${f.state}) ${f.title}`), "");
  }
  if (dryRun && confirmed.length) {
    lines.push("### Confirmed", "", ...confirmed.map((c) => `- ${c.finding.title} (${c.finding.severity}), ${where(repo, sha, c.finding)}`), "");
  }
  if (unconfirmed.length) {
    lines.push(
      "### Not confirmed",
      "",
      ...unconfirmed.map((u) => `- ${u.finding.title}, ${where(repo, sha, u.finding)}. Found by ${u.foundBy}, checked by ${u.checkedBy}: ${u.reason}`),
      "",
    );
  }
  if (dropped.length) {
    lines.push("### Dropped before checking", "", ...dropped.map((d) => `- ${d.finding.title} (\`${d.finding.file}\` line ${d.finding.line}): ${d.reason}`), "");
  }
  if (unchecked.length) {
    lines.push("### Not checked", "", ...unchecked.map((u) => `- ${u.finding.title}, ${where(repo, sha, u.finding)}: ${u.reason}`), "");
  }
  if (pending.length) {
    lines.push(
      "<details><summary>Files still to review</summary>",
      "",
      ...pending.slice(0, 100).map((f) => `- \`${f}\`${unreadable.has(f) ? " (could not read from Git)" : ""}`),
      ...(pending.length > 100 ? ["", `The run log lists all ${pending.length} files.`] : []),
      "",
      "</details>",
      "",
    );
  }
  return modelText([
    ...overview,
    ...(details ? lines : ["See the workflow run summary and logs for the full review details.", ""]),
    "### Spend",
    "",
    ...profileSpendTable(spend),
    "",
    `${spendLine(spend)}.`,
    "",
    inferenceSelections(spend),
  ].join("\n"));
}
