import test from "node:test";
import assert from "node:assert/strict";
import {
  capacityOperationEnabled,
  requireCapacityValidation,
} from "../capacity-validation-scope.mjs";
import { validationEnv } from "./capacity-validation-env.mjs";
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
