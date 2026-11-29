import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "../fixture.mjs";
import { runRecurringProductionCapture } from "../recurring-executor.mjs";
import { uploadStorageReserveMicroUSD } from "../monthly-budget.mjs";

test("capture admission reserves health upload before the authority may deny the window", async () => {
  const config = fixture();
  let request;
  const uploadLimit = 640 * 1024 * 1024;
  const result = await runRecurringProductionCapture(config, {
    env: { SHARED_BUDGET_MODE: "ledger" },
    operationId: "gha-123-1-capture",
    execution: {
      limits: {
        maxDestinationBytes: 1024,
        maxUploadBytes: uploadLimit,
        sourceLimits: { maxRequests: 1 },
      },
    },
    coordinator: {
      call: (route, input) => {
        assert.equal(route, "/claim");
        request = input;
        return { execute: false, status: "blocked_before_ceiling" };
      },
    },
    publishHealth: () => {
      throw Error("must_not_publish_after_denial");
    },
    runtimeFactory: () => {
      throw Error("must_not_capture_after_denial");
    },
  });
  assert.equal(result.capturePerformed, false);
  assert.equal(request.maxUploadBytes, uploadLimit + 65536);
  assert(
    uploadStorageReserveMicroUSD(request.maxUploadBytes) >
      uploadStorageReserveMicroUSD(uploadLimit),
  );
});
