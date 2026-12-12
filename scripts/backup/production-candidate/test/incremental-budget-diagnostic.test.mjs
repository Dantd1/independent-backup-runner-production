import { test } from "node:test";
import assert from "node:assert/strict";
import { batchBudget } from "../batches.mjs";
import { captureIncrementalArchive } from "../incremental.mjs";
import {
  incrementalBudgetDiagnostic,
  sanitizeIncrementalBudgetDiagnostic,
} from "../incremental-budget-diagnostic.mjs";
import { networkFixture } from "./network-fixture.mjs";
import { incrementalFixture } from "./incremental-fixture.mjs";
test("real 66-pack catalog cannot fit old class allowance, including restore reserve and receipt margin", () => {
  const plan = {
      packs: Array.from(
        { length: 66 },
        (_, i) => ({ name: "synthetic/" + i, cipherUpperBytes: 1024 }),
      ),
    },
    refs = plan.packs.map((x) => ({ name: x.name, size: 1024 }));
  const limits = {
    downloadRemainingBytes: 872 * 1048576,
    uploadRemainingBytes: 64 * 1048576,
    storedBytes: 4500000000,
    retentionGrowthBytes: 0,
    remainingClassB: 124,
    remainingClassC: 124,
    reserveRestore: true,
    manifestPlainLimit: 4096,
  };
  const before = batchBudget(plan, refs, limits);
  assert.equal(before.classB, 201);
  assert.deepEqual(before.reasons, ["batch_daily_class_budget"]);
  assert.equal(
    batchBudget(plan, refs, { ...limits, remainingClassB: 508 }).allowed,
    true,
  );
});
for (const classB of [128, 512]) {
  test(
    "metadata planning precedes native dump and selects zero file bodies: " +
      classB,
    async () => {
      const f = await networkFixture(),
        i = incrementalFixture(f, { storage: 1000, r2: 0, kv: 0 }),
        config = i.config();
      config.quota.b2.planned = { classB, classC: 128 };
      config.quota.b2.remaining = { classB: 1024, classC: 1024 };
      let dumps = 0, inspects = 0;
      const native = {
        ...i.native,
        dump: async () => {
          dumps++;
          throw Object.assign(Error("SYNTHETIC_NATIVE_REACHED"), {
            safeCode: "synthetic_native_reached",
          });
        },
      };
      try {
        await assert.rejects(
          captureIncrementalArchive(config, {
            native,
            request: i.request,
            destination: {
              inspect: async () => {
                inspects++;
                return null;
              },
            },
            recipient: "synthetic",
            keyVersion: "synthetic-v1",
            now: f.now,
            retainUntil: f.now + 30 * 86400000,
            maxDumpBytes: 64 * 1048576,
            maxUploadBytes: 64 * 1048576,
            sourceLimits: {
              maxRequests: 1024,
              maxBytes: 64 * 1048576,
              maxObjectBytes: 16 * 1048576,
              maxKvCacheBytes: 8 * 1048576,
            },
            reserveRestore: true,
            preDumpBudgetProbe: true,
          }),
          (e) => {
            if (classB === 128) {
              assert.equal(e.safeCode, "incremental_execution_budget_rejected");
              assert.equal(e.incrementalBudgetDiagnostic.provisional, true);
              assert.equal(
                e.incrementalBudgetDiagnostic.criteria.classB,
                false,
              );
              assert.equal(e.incrementalBudgetDiagnostic.criteria.upload, true);
              assert.equal(
                e.incrementalBudgetDiagnostic.criteria.retention,
                true,
              );
            } else {assert.equal(
                e.safeCode,
                "synthetic_native_reached",
                JSON.stringify(e),
              );}
            return true;
          },
        );
        assert.equal(dumps, classB === 128 ? 0 : 1);
        assert.equal(i.objectReads, 0);
        assert(inspects <= 64 && inspects > 60);
      } finally {
        await f.close();
      }
    },
  );
}
test("diagnostic separates upload/retention/read/transaction refusals and never serializes unknown source fields", () => {
  const f = {
    newPacks: 1,
    reusedPacks: 2,
    newCipherUpper: 500,
    downloadUpper: 700,
    restoreBytes: 100,
    classB: 20,
    classC: 3,
    reasons: [
      "batch_daily_class_budget",
      "batch_download_window_required",
      "batch_storage_budget",
    ],
  };
  const l = {
    remainingClassB: 10,
    remainingClassC: 2,
    downloadRemainingBytes: 600,
    uploadRemainingBytes: 400,
    storedBytes: 8999999900,
    retentionGrowthBytes: 0,
  };
  const d = incrementalBudgetDiagnostic(f, l);
  assert.deepEqual(d.criteria, {
    classB: false,
    classC: false,
    download: false,
    upload: false,
    retention: false,
  });
  const clean = sanitizeIncrementalBudgetDiagnostic({
    ...d,
    secret: "SENSITIVE",
    filename: "SENSITIVE",
  });
  assert(!JSON.stringify(clean).includes("SENSITIVE"));
  assert.equal(
    sanitizeIncrementalBudgetDiagnostic({ ...d, uploadUpperBytes: -1 }),
    undefined,
  );
  assert.equal(
    sanitizeIncrementalBudgetDiagnostic({ ...d, reasons: ["UNKNOWN-PRIVATE"] }),
    undefined,
  );
});
