export const changedFiles = [{
  filename: "src/checkout-total.mjs",
  status: "modified",
  patch: [
    "@@ -1,3 +1,4 @@",
    " export function checkoutTotal(subtotal: number, discount: number) {",
    "-  return subtotal - discount;",
    "+  const total = subtotal + discount;",
    "+  return total;",
    " }",
  ].join("\n"),
}];

function checkoutTotal(subtotal: number, discount: number) {
  const total = subtotal + discount;
  return total;
}

export function runSeededCheckoutFlow() {
  const expectedCents = 7500;
  const actualCents = checkoutTotal(10_000, 2500);
  return {
    expectedCents,
    actualCents,
    result: {
      name: "Seeded checkout shows its discounted total",
      user: "owner",
      status: "failed",
      outcome: "application_failure",
      step: 2,
      stepText: "Check the total is $75.00",
      url: "http://app.test/checkout",
      reason: "the page shows $125.00",
      history: [
        { step: 1, summary: "open seeded checkout", outcome: "ok" },
        { step: 2, summary: "check $75.00 shows", outcome: "failed" },
      ],
      evidence: {
        consoleErrors: [{
          text: `Checkout total mismatch: expected ${expectedCents}, received ${actualCents}`,
          url: "http://app.test/checkout",
          line: 1,
          column: 1,
        }],
        networkFailures: [],
        applicationLogs: [{ stream: "stderr", text: `checkout total ${actualCents}\n` }],
      },
    },
  };
}
