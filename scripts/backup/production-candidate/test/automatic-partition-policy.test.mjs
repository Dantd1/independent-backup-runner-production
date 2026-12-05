import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "../fixture.mjs";
import { prepareAutomaticInput } from "../automatic-input.mjs";
import { runRecurringProductionCapture } from "../recurring-executor.mjs";
import { storagePartitionCap } from "../../account-partitions.mjs";

const at = Date.parse("2026-12-04T20:00:00Z");
function setup() {
  const config = fixture(at);
  const policy = {
    version: 1,
    buckets: [
      { name: config.anchors.production.b2Name, storageCapBytes: 3000000000 },
      { name: config.anchors.staging.b2Name, storageCapBytes: 5000000000 },
    ],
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
  delete capacity.quota.accountPartitions;
  config.quota.accountPartitions = policy;
  config.quota.b2.observedAt = new Date(at - 86400000).toISOString();
  const input = {
    config,
    execution: {
      recipient: "age1synthetic-partition-regression",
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
  return { input, capacity, policy };
}

test("automatic refresh keeps approved partitions while replacing stale observations", () => {
  const { input, capacity, policy } = setup();
  const before = structuredClone(input), observed = structuredClone(capacity);
  const result = prepareAutomaticInput(input, capacity, at);
  assert.deepEqual(result.config.quota.accountPartitions, policy);
  assert.equal(
    storagePartitionCap(
      result.config.quota.accountPartitions,
      input.config.anchors.production.b2Name,
    ),
    3000000000,
  );
  assert.equal(result.config.quota.b2.observedAt, capacity.quota.b2.observedAt);
  assert.notEqual(
    result.config.quota.b2.observedAt,
    before.config.quota.b2.observedAt,
  );
  assert.deepEqual(input, before);
  assert.deepEqual(capacity, observed);
  result.config.quota.accountPartitions.buckets[0].storageCapBytes = 1;
  assert.deepEqual(input.config.quota.accountPartitions, policy);
});

test("refreshed automatic input reaches recurring runtime with partition guard intact", async () => {
  const { input, capacity, policy } = setup();
  const refreshed = prepareAutomaticInput(input, capacity, at);
  const calls = [];
  let reachedRuntime = false;
  await assert.rejects(
    runRecurringProductionCapture(refreshed.config, {
      execution: refreshed.execution,
      operationId: "gha-123-1-capture",
      dispatchId: "11111111-1111-4111-8111-111111111111",
      env: { SHARED_BUDGET_MODE: "ledger" },
      now: () => at,
      coordinator: {
        call(route) {
          calls.push(route);
          if (route === "/claim") {
            return {
              execute: true,
              expiresAt: at + 25 * 60000,
              budget: { projectedUpperMicroUSD: 1000 },
            };
          }
          if (route === "/assert") return { live: true };
          if (route === "/fail") return { exportersClosed: true };
          throw Error("unexpected_synthetic_route");
        },
      },
      runtimeFactory(config) {
        reachedRuntime = true;
        assert.deepEqual(config.quota.accountPartitions, policy);
        throw Object.assign(Error("synthetic_runtime_boundary"), {
          safeCode: "synthetic_runtime_boundary",
        });
      },
    }),
    (e) => e.safeCode === "synthetic_runtime_boundary",
  );
  assert.equal(reachedRuntime, true);
  assert.deepEqual(calls, ["/claim", "/assert", "/fail"]);
});

for (
  const [name, edit] of [
    ["missing", (p) => delete p.config.quota.accountPartitions],
    [
      "zero outside reserve",
      (p) => p.config.quota.accountPartitions.otherStorageReservedBytes = 0,
    ],
    [
      "over nine GB",
      (p) =>
        p.config.quota.accountPartitions.buckets[0].storageCapBytes =
          4000000000,
    ],
    [
      "wrong staging bucket",
      (p) => p.config.quota.accountPartitions.buckets[1].name = "other-account",
    ],
  ]
) {
  test(`automatic partition ${name} fails before recurring claim`, () => {
    const { input, capacity } = setup();
    edit(input);
    assert.throws(() => prepareAutomaticInput(input, capacity, at));
  });
}

test("automatic input refuses conflicting capacity partitions rather than widening caps", () => {
  const { input, capacity, policy } = setup();
  capacity.quota.accountPartitions = structuredClone(policy);
  capacity.quota.accountPartitions.buckets[0].storageCapBytes -= 1;
  assert.throws(
    () => prepareAutomaticInput(input, capacity, at),
    (e) => e.safeCode === "automatic_partition_policy_drift",
  );
});

test("equivalent observed partitions may reorder buckets but cannot change their bounds", () => {
  const { input, capacity, policy } = setup();
  capacity.quota.accountPartitions = structuredClone(policy);
  capacity.quota.accountPartitions.buckets.reverse();
  const result = prepareAutomaticInput(input, capacity, at);
  assert.deepEqual(result.config.quota.accountPartitions, policy);
});
