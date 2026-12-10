import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "../fixture.mjs";
import { prepareAutomaticInput } from "../automatic-input.mjs";
import { runRecurringProductionCapture } from "../recurring-executor.mjs";
import {
  createNativeDumpTelemetry,
  sanitizeNativeDumpTelemetry,
} from "../native-dump-telemetry.mjs";
for (const closureFails of [false, true]) {
  test(
    "recurring failure keeps sanitized diagnostic through closure path: " +
      closureFails,
    async () => {
      const at = Date.parse("2026-12-09T23:00:00Z"), config = fixture(at);
      config.quota.accountPartitions = {
        version: 1,
        buckets: [{
          name: config.anchors.production.b2Name,
          storageCapBytes: 3000000000,
        }, {
          name: config.anchors.staging.b2Name,
          storageCapBytes: 5000000000,
        }],
        otherStorageReservedBytes: 1000000000,
      };
      const capacity = {
        version: 1,
        observedAt: new Date(at).toISOString(),
        allParticipantsIncluded: true,
        allProvidersIncluded: true,
        otherCostUpperMicroUSD: 1000,
        quota: structuredClone(config.quota),
      };
      const input = {
        config,
        execution: {
          recipient: "age1synthetic-telemetry",
          keyVersion: "synthetic-v1",
          limits: {
            maxUploadBytes: 64 * 1048576,
            maxDumpBytes: 64 * 1048576,
            maxDestinationBytes: 872 * 1048576,
            maxDestinationRequests: 1000,
            sourceLimits: {
              maxBytes: 64 * 1048576,
              maxRequests: 1024,
              maxObjectBytes: 1048576,
            },
          },
        },
      };
      const refreshed = prepareAutomaticInput(input, capacity, at),
        t = createNativeDumpTelemetry({ deadlineMs: 600000 }),
        diagnostic = t.finish("native_dump_deadline"),
        calls = [];
      await assert.rejects(
        runRecurringProductionCapture(refreshed.config, {
          execution: refreshed.execution,
          operationId: "gha-123-1-capture",
          dispatchId: "11111111-1111-4111-8111-111111111111",
          env: { SHARED_BUDGET_MODE: "ledger" },
          now: () => at,
          coordinator: {
            call(route, body) {
              calls.push({ route, body });
              if (route === "/claim") {
                return {
                  execute: true,
                  expiresAt: at + 25 * 60000,
                  budget: { projectedUpperMicroUSD: 1000 },
                };
              }
              if (route === "/assert") return { live: true };
              if (route === "/fail") {
                if (closureFails) throw Error("private closure details");
                return { exportersClosed: true };
              }
              throw Error("unexpected_synthetic_route");
            },
          },
          runtimeFactory() {
            throw Object.assign(Error("private runtime details"), {
              safeCode: "native_dump_deadline",
              nativeDumpTelemetry: { ...diagnostic, rawSql: "SENSITIVE" },
            });
          },
        }),
        (e) =>
          e.safeCode ===
            (closureFails
              ? "recurring_closure_confirmation_pending"
              : "native_dump_deadline") &&
          e.nativeDumpTelemetry.reason === "native_dump_deadline" &&
          !JSON.stringify(sanitizeNativeDumpTelemetry(e.nativeDumpTelemetry))
            .includes("SENSITIVE"),
      );
      const failed = calls.find((x) => x.route === "/fail");
      assert.deepEqual(Object.keys(failed.body).sort(), [
        "operationId",
        "reason",
      ]);
      assert.equal(failed.body.reason, "native_dump_deadline");
      assert(
        !calls.some((x) =>
          ["/complete", "/automatic-dispatch"].includes(x.route)
        ),
      );
    },
  );
}
