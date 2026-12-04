import { test } from "vitest";
import assert from "node:assert/strict";
import { diagnoseFlow } from "../packages/action/src/flows-diagnosis.ts";
import { changedFiles, runSeededCheckoutFlow } from "./fixtures/flow-diagnosis/runtime-regression.ts";

test("a runtime-only seeded regression links the observed failure to supported changed code", async () => {
  const fixture = runSeededCheckoutFlow();
  assert.equal(fixture.expectedCents, 7500);
  assert.equal(fixture.actualCents, 12500);
  assert.equal(fixture.result.status, "failed");
  const answer = {
    status: "supported",
    summary: "The changed checkout total adds the seeded discount, matching the observed $125.00 total.",
    citations: [{
      path: "src/checkout-total.mjs",
      startLine: 2,
      endLine: 3,
      basis: "The runtime result is 10000 + 2500 cents.",
    }],
  };
  const gateway = {
    forRole: (role: string) => {
      assert.equal(role, "flows_diagnosis");
      return { completeJson: async ({ validate }: import("../packages/action/src/gateway.ts").CompleteOptions) => {
        assert.deepEqual(validate!(answer), []);
        return { value: answer };
      } };
    },
  };
  const diagnosis = await diagnoseFlow({
    gateway: gateway as unknown as import("../packages/action/src/gateway.ts").GatewayClient,
    result: fixture.result,
    files: changedFiles,
    repo: "fixture/shop",
    sha: "d".repeat(40),
  });
  assert.deepEqual(diagnosis, answer);
});
