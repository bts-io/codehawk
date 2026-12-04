import { test } from "vitest";
import assert from "node:assert/strict";
import { cell, COMMENT_MARKER, flowsComment } from "./flows-comment.ts";

const results = [
  { name: "Overview", user: "owner", status: "passed", videoUrl: "https://s3/v1", screenshotUrl: "https://s3/s1", why: "covers @team change" },
  { name: "Churn | page", user: "viewer", status: "failed", step: 2, stepText: "check the chart", url: "http://localhost:3000/app/insights/churn", reason: "Error <!-- x --> ping @alice", videoUrl: "https://s3/v2" },
  { name: "Draft", user: "marketer", status: "blocked", step: null, url: "", reason: "the spend cap was reached" },
];

test("the comment carries its marker, one row per flow in plain result words, and the links", () => {
  const body = flowsComment({ results, spent: 0.1234, cap: 1, sha: "abcdef1234567890", runUrl: "https://gh/run", expiresAt: new Date("2026-11-23T00:00:00Z"), planned: true });
  assert.ok(body.startsWith(COMMENT_MARKER));
  assert.match(body, /3 flows on `abcdef123456`: 1 passed, 1 failed, 1 could not complete/);
  assert.match(body, /\| Overview \| owner \| Pass \| {2}\| \[video\]\(https:\/\/s3\/v1\) · \[screenshot\]\(https:\/\/s3\/s1\) \|/);
  assert.match(body, /\| Fail \| Step 2: check the chart<br>on `http:\/\/localhost:3000\/app\/insights\/churn`<br>Error/);
  assert.match(body, /Could not complete \| the spend cap was reached/);
  assert.match(body, /\$0\.1234 of the \$1 cap\. Links expire 2026-11-23\. \[Run log\]\(https:\/\/gh\/run\)/);
  assert.match(body, /chosen for this change/);
});

test("model and page text cannot break the table, hide markup or mention anyone", () => {
  const body = flowsComment({ results, spent: 0, cap: 1, sha: "", planned: false });
  assert.equal(body.split(COMMENT_MARKER).length, 2);
  assert.match(body, /Churn \/ page/);
  assert.doesNotMatch(body, /@alice|@team/);
  assert.match(body, /@​alice/);
  assert.equal(cell("a\nb   c"), "a b c");
  assert.equal(cell("x".repeat(300), 10).length, 10);
});

test("the flow counts use singular and plural outcome labels", () => {
  const body = flowsComment({
    results: [
      { status: "failed", outcome: "application_failure" },
      { status: "blocked", outcome: "environment_blocker" },
      { status: "blocked", outcome: "environment_blocker" },
      { status: "not_run", outcome: "not_run" },
    ],
    spent: 0,
    cap: null,
    sha: "abcdef1234567890",
  });
  assert.match(body, /4 flows on `abcdef123456`: 0 passed, 1 application failure, 2 environment blockers, 1 not run\./);
});

test("the diagnosis section appears only for application failures or environment blockers", () => {
  const passed = [{
    name: "Overview",
    user: "owner",
    status: "passed",
    outcome: "passed",
    videoUrl: "",
    screenshotUrl: "",
  }];
  const passedBody = flowsComment({ results: passed, spent: 0, cap: 1, sha: "a".repeat(40), planned: false });
  assert.doesNotMatch(passedBody, /#### Diagnosis/);

  const blocked = [{
    ...passed[0],
    name: "Sign in",
    status: "blocked",
    outcome: "environment_blocker",
    reason: "application did not become ready",
    diagnosis: { status: "not_run", summary: "Diagnosis was not run because the flow was blocked by the test environment.", citations: [] },
  }];
  const blockedBody = flowsComment({ results: blocked, spent: 0, cap: 1, sha: "a".repeat(40), planned: false });
  assert.match(blockedBody, /#### Diagnosis/);
  assert.match(blockedBody, /Environment blocker: diagnosis was not run and this is not a product finding\./);
});

test("a redaction marker stays literal inside a reported URL code span", () => {
  const body = flowsComment({
    results: [{
      name: "Customers",
      user: "owner",
      status: "failed",
      outcome: "application_failure",
      step: 1,
      stepText: "Check customers show",
      url: "http://localhost:3000/app/customers?token=[REDACTED]",
      reason: "customers did not show",
      diagnosis: { status: "inconclusive", summary: "No link was supported.", citations: [] },
    }],
    spent: 0,
    cap: 1,
    sha: "a".repeat(40),
    planned: false,
  });
  assert.match(body, /`http:\/\/localhost:3000\/app\/customers\?token=\[REDACTED\]`/);
  assert.doesNotMatch(body, /\\\[REDACTED\\\]/);
});

test("the comment keeps observed facts separate from supported, inconclusive, and blocker diagnoses", () => {
  const diagnosed = [
    {
      name: "Checkout total",
      user: "owner",
      status: "failed",
      outcome: "application_failure",
      step: 2,
      stepText: "Check the total is $75.00",
      url: "http://app.test/checkout",
      reason: "the page shows $125.00",
      history: [
        { step: 1, summary: "open checkout", outcome: "ok" },
        { step: 2, summary: "check $75.00 shows", outcome: "failed" },
      ],
      evidence: {
        consoleErrors: [{ text: "expected 7500, received 12500", url: "http://app.test/checkout", line: 8, column: 2 }],
        networkFailures: [{ kind: "response", method: "POST", url: "http://app.test/api/total", status: 500, error: "" }],
        applicationLogs: [{ stream: "stderr", text: "checkout total assertion failed" }],
      },
      videoUrl: "https://s3/video",
      screenshotUrl: "https://s3/screenshot",
      diagnosis: {
        status: "supported",
        summary: "The changed calculation adds the discount.",
        citations: [{ path: "src/checkout-total.mjs", startLine: 20, endLine: 21, basis: "The observed total is addition." }],
      },
    },
    {
      name: "Invoice preview",
      user: "owner",
      status: "failed",
      outcome: "application_failure",
      step: 1,
      stepText: "Open the preview",
      url: "http://app.test/invoice",
      reason: "preview is empty",
      history: [],
      evidence: { consoleErrors: [], networkFailures: [], applicationLogs: [] },
      diagnosis: { status: "inconclusive", summary: "The captured runtime evidence does not support a link to changed code.", citations: [] },
    },
    {
      name: "Sign in",
      user: "owner",
      status: "blocked",
      outcome: "environment_blocker",
      step: null,
      stepText: "",
      url: "",
      reason: "application did not become ready",
      history: [],
      evidence: { consoleErrors: [], networkFailures: [], applicationLogs: [] },
      diagnosis: { status: "not_run", summary: "Diagnosis was not run because the flow was blocked by the test environment.", citations: [] },
    },
  ];
  const body = flowsComment({
    results: diagnosed,
    spent: 0.25,
    cap: 1,
    repo: "owner/repo",
    sha: "a".repeat(40),
    planned: true,
  });
  const factsAt = body.indexOf("#### Observed facts");
  const diagnosisAt = body.indexOf("#### Diagnosis");
  assert.match(body, /2 application failures, 1 environment blocker\./);
  assert.ok(factsAt >= 0 && diagnosisAt > factsAt);
  const facts = body.slice(factsAt, diagnosisAt);
  const diagnosis = body.slice(diagnosisAt);
  for (const observed of ["open checkout", "check $75.00 shows", "expected 7500, received 12500", "POST", "500", "checkout total assertion failed", "video", "screenshot"]) {
    assert.match(facts, new RegExp(observed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  assert.doesNotMatch(facts, /changed calculation adds the discount/);
  assert.match(diagnosis, /Application failure/);
  assert.match(diagnosis, /src\/checkout-total\.mjs#L20-L21/);
  assert.match(diagnosis, /Inconclusive: the captured runtime evidence does not support a link to changed code\./);
  assert.match(diagnosis, /Environment blocker: diagnosis was not run and this is not a product finding\./);
});

test("a browser error page is not reported as the page where a flow stopped", () => {
  const body = flowsComment({
    results: [{
      name: "Overview",
      user: "owner",
      status: "failed",
      outcome: "application_failure",
      step: null,
      url: "chrome-error://chromewebdata/",
      reason: "The application container exited during this flow.",
      diagnosis: { status: "inconclusive", summary: "No link was supported.", citations: [] },
    }],
    spent: 0,
    cap: 1,
    sha: "a".repeat(40),
    planned: false,
  });
  assert.doesNotMatch(body, /chrome-error/);
  assert.match(body, /Stopped: The application container exited during this flow\./);
});
