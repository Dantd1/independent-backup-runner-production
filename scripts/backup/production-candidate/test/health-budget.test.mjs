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
      retainUntil: new Date(Date.now() + 30 * 86400000).toISOString(),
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

test("invalid retention is rejected before any lease, budget reservation or runtime", async () => {
  const at = Date.now();
  for (
    const retainUntil of [
      undefined,
      "invalid",
      new Date(at - 1).toISOString(),
      new Date(at + 32 * 86400000).toISOString(),
    ]
  ) {
    let calls = 0;
    await assert.rejects(
      runRecurringProductionCapture(fixture(at), {
        now: () => at,
        env: { SHARED_BUDGET_MODE: "ledger" },
        operationId: "gha-123-1-capture",
        execution: { retainUntil, limits: {} },
        coordinator: {
          call: () => {
            calls++;
            throw Error("must_not_reserve");
          },
        },
        runtimeFactory: () => {
          calls++;
          throw Error("must_not_open_runtime");
        },
        publishHealth: () => {
          calls++;
          throw Error("must_not_publish");
        },
      }),
      /production_retention_window_rejected/,
    );
    assert.equal(calls, 0);
  }
});
