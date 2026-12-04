import test from "node:test";
import assert from "node:assert/strict";
import {
  capacityOperationEnabled,
  requireCapacityValidation,
  reviewFailedCapacityValidation,
} from "../capacity-validation-scope.mjs";
import { validationEnv } from "./capacity-validation-env.mjs";

function reviewFixture() {
  const now = Date.parse("2026-12-04T00:30:00Z");
  const prior = "capacity-auto-" + (now - 30 * 60000);
  const next = "capacity-auto-" + now, env = {};
  validationEnv(env, now, next);
  env.CAPACITY_VALIDATION_RECONCILE_FAILED_ID = prior;
  const data = new Map([
    ["automatic-renewal/active", prior],
    ["automatic-renewal/operation/" + prior, {
      phase: "failed",
      code: "capacity_metric_limit_required",
    }],
    ["capacity/operation/" + prior, {
      phase: "failed",
      code: "capacity_metric_limit_required",
      admit: true,
    }],
    ["capacity/blocked", {
      operationId: prior,
      code: "capacity_metric_limit_required",
    }],
    ["capacity-validation/count/" + prior, 1],
    ["monthly-backup-budget/2026-12", { reservedMicroUSD: 5000 }],
  ]);
  return {
    now,
    prior,
    next,
    env,
    data,
    tx: {
      get: (k) => data.get(k),
      put: (k, v) => data.set(k, v),
    },
  };
}
test("explicit prior failure review appends evidence without deleting failures, blocks or funds", async () => {
  const f = reviewFixture(), before = structuredClone([...f.data]);
  await reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now);
  for (const [k, v] of before) assert.deepEqual(f.data.get(k), v);
  assert.equal(
    f.data.get("capacity-validation/review/" + f.prior).nextOperationId,
    f.next,
  );
  await assert.rejects(
    reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now),
  );
});
for (
  const mode of [
    "no_binding",
    "live_admission",
    "running",
    "wrong_reason",
    "no_counter",
    "wrong_active",
    "unexpired",
    "ordinary_renewal",
  ]
) {
  test(`prior failure review rejects ${mode} without changing state`, async () => {
    const f = reviewFixture();
    if (mode === "no_binding") {
      delete f.env.CAPACITY_VALIDATION_RECONCILE_FAILED_ID;
    }
    if (mode === "live_admission") {
      f.data.set("capacity/active-operation", f.prior);
    }
    if (mode === "running") {
      f.data.get("automatic-renewal/operation/" + f.prior).phase = "running";
    }
    if (mode === "wrong_reason") {
      f.data.get("capacity/blocked").code = "different";
    }
    if (mode === "no_counter") {
      f.data.delete("capacity-validation/count/" + f.prior);
    }
    if (mode === "wrong_active") {
      f.data.set("automatic-renewal/active", "other");
    }
    if (mode === "unexpired") f.now -= 15 * 60000;
    if (mode === "ordinary_renewal") {
      f.env.CAPACITY_VALIDATION_ENABLED = "false";
    }
    const before = structuredClone([...f.data]);
    await assert.rejects(
      reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now),
    );
    assert.deepEqual([...f.data], before);
  });
}
const at = Date.parse("2026-12-03T22:00:00Z");
test("capacity-only scope accepts only the reviewed operation and its three source stages", () => {
  const env = {}, id = validationEnv(env, at);
  assert.equal(requireCapacityValidation(env, { operationId: id }, at), id);
  for (
    const suffix of [
      "",
      "-b2",
      "-github",
      "-cloudflare",
      "-cloudflare-resources",
    ]
  ) {
    assert.equal(Boolean(capacityOperationEnabled(env, id + suffix, at)), true);
  }
  for (
    const candidate of [
      "capacity-auto-1",
      id + "-storage",
      id + "-cloudflare-evil",
    ]
  ) {
    assert.equal(Boolean(capacityOperationEnabled(env, candidate, at)), false);
  }
  assert.throws(() =>
    requireCapacityValidation(env, { operationId: id, dispatch: true }, at)
  );
});
for (
  const [label, edit] of [
    [
      "expired",
      (e) => e.CAPACITY_VALIDATION_UNTIL_UTC = new Date(at).toISOString(),
    ],
    [
      "future",
      (e) => e.CAPACITY_VALIDATION_FROM_UTC = new Date(at + 1).toISOString(),
    ],
    [
      "unbounded",
      (e) =>
        e.CAPACITY_VALIDATION_UNTIL_UTC = new Date(at + 20 * 60000 + 1)
          .toISOString(),
    ],
    ["capture", (e) => e.CAPTURE_ENABLED = "true"],
    ["dispatch", (e) => e.AUTOMATIC_DISPATCH_ENABLED = "true"],
    ["automatic", (e) => e.AUTOMATIC_CAPACITY_RENEWAL_ENABLED = "true"],
    ["finance", (e) => e.FINANCIAL_CONTROL_ENABLED = "false"],
    ["disabled", (e) => e.CAPACITY_VALIDATION_ENABLED = "false"],
  ]
) {
  test(`capacity-only scope rejects ${label}`, () => {
    const env = {}, id = validationEnv(env, at);
    edit(env);
    assert.throws(() =>
      requireCapacityValidation(env, { operationId: id }, at)
    );
  });
}
