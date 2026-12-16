import test from "node:test";
import assert from "node:assert/strict";
import { runScheduledCapacityValidation } from "../scheduled-capacity-validation.mjs";
import { validationEnv } from "./capacity-validation-env.mjs";
const now = Date.parse("2026-12-16T21:52:00Z");
function fixture() {
  const env = { CAPACITY_VALIDATION_SCHEDULED_ENABLED: "true" };
  const id = "capacity-auto-" + now;
  validationEnv(env, now, id);
  const calls = [], logs = [];
  const stub = {
    async validateCapacityRenewal(input) {
      calls.push(input);
      return {
        status: "automatic_capacity_renewed",
        ready: true,
        operationId: id,
        capacityOnlyValidation: true,
        captureEnabled: false,
        dispatchEnabled: false,
        scheduleEnabled: false,
      };
    },
    async renewAutomaticCapacity() {
      throw Error("forbidden");
    },
    async prepareAutomatic() {
      throw Error("forbidden");
    },
  };
  return {
    env,
    id,
    stub,
    calls,
    logs,
    options: { now: () => now, log: (r) => logs.push(r) },
  };
}
test("scheduled validation calls only the bounded validator and logs no provider bodies", async () => {
  const f = fixture(),
    result = await runScheduledCapacityValidation(f.env, f.stub, f.options);
  assert.equal(result.ready, true);
  assert.equal(result.captureEnabled, false);
  assert.deepEqual(f.calls, [{ operationId: f.id }]);
  assert.deepEqual(f.logs, [result]);
});
for (
  const [name, change] of Object.entries({
    noOptIn: (f) => delete f.env.CAPACITY_VALIDATION_SCHEDULED_ENABLED,
    captureOpen: (f) => f.env.CAPTURE_ENABLED = "true",
    dispatchOpen: (f) => f.env.AUTOMATIC_DISPATCH_ENABLED = "true",
    renewalOpen: (f) => f.env.AUTOMATIC_CAPACITY_RENEWAL_ENABLED = "true",
    disabledWindow: (f) => f.env.CAPACITY_VALIDATION_ENABLED = "false",
    expired: (f) =>
      f.env.CAPACITY_VALIDATION_UNTIL_UTC = new Date(now - 1).toISOString(),
  })
) {
  test("scheduled validation stays inert for " + name, async () => {
    const f = fixture();
    change(f);
    assert.equal(
      await runScheduledCapacityValidation(f.env, f.stub, f.options),
      undefined,
    );
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.logs, []);
  });
}
test("failed or malformed validation cannot be reported as ready or trigger capture", async () => {
  const f = fixture();
  f.stub.validateCapacityRenewal = async () => ({
    ready: true,
    secret: "excluded",
  });
  const r = await runScheduledCapacityValidation(f.env, f.stub, f.options);
  assert.equal(r.ready, false);
  assert(!JSON.stringify(r).includes("excluded"));
});
test("thrown validation error is sanitized and never dispatched again by this tick", async () => {
  const f = fixture();
  let calls = 0;
  f.stub.validateCapacityRenewal = async () => {
    calls++;
    throw Error("private provider prose");
  };
  const r = await runScheduledCapacityValidation(f.env, f.stub, f.options);
  assert.equal(calls, 1);
  assert.equal(r.ready, false);
  assert(!JSON.stringify(r).includes("private"));
});
