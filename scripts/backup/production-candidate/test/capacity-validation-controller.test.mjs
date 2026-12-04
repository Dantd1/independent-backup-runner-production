// Async doubles keep the protected operator boundary without external IO.
// deno-lint-ignore-file require-await
import test from "node:test";
import assert from "node:assert/strict";
import { validateCapacityWithoutCapture } from "../capacity-validation-controller.mjs";
const at = Date.parse("2026-12-03T23:00:00Z"),
  stamp = new Date(at).toISOString();
function capacity() {
  const protection = {
    plan: "Pro",
    spendCapEnabled: true,
    allProjectsIncluded: true,
    organizationRef: "a".repeat(20),
    coveredItems: ["egress", "edge_function_invocations"],
    approvalReference: "synthetic",
    observedAtUTC: stamp,
    validUntilUTC: "2026-12-21T00:00:00Z",
    periodEndUTC: "2026-12-21T00:00:00Z",
  };
  const metrics = [
    "r2ClassA",
    "r2ClassB",
    "kvReads",
    "kvLists",
    "workerRequests",
    "workerCpuMs",
  ];
  return {
    version: 2,
    observedAt: stamp,
    allParticipantsIncluded: true,
    allProvidersIncluded: true,
    otherCostUpperMicroUSD: 17000,
    quota: {
      basis: "financial-inventory-v1",
      providerBalancesObserved: false,
      availabilityGuaranteed: false,
      b2: {
        basis: "native-inventory-and-ledger",
        observedAt: stamp,
        inventoryComplete: true,
        fileBodiesRead: false,
        operationAllowancesNotProviderBalances: true,
        remaining: { classB: 1024, classC: 1024 },
        planned: { classB: 128, classC: 128 },
      },
      supabase: { basis: "reviewed-spend-cap", observedAt: stamp, protection },
      github: {
        observedAt: stamp,
        visibility: "public",
        runner: "ubuntu-24.04",
        artifacts: false,
        cache: false,
      },
      cloudflare: {
        observedAt: stamp,
        remaining: Object.fromEntries(metrics.map((k) => [k, 1000000])),
        planned: Object.fromEntries(metrics.map((k) => [k, 1024])),
      },
      storedBytes: 1e9,
      newCiphertextBytes: 64 * 1048576,
      retentionGrowthBytes: 1e9,
      plannedRestoreBytes: 0,
      plannedReadbackBytes: 64 * 1048576,
      downloadRemainingBytes: 64 * 1048576,
      captureReadBytes: 128 * 1048576,
      financialAdmission: {
        monthUTC: "2026-12",
        observedAt: stamp,
        priorReservationsPreserved: true,
        pricingMode: "spend-cap-protected",
        protectionValidUntilUTC: protection.validUntilUTC,
        projectedMonthUpperMicroUSD: 1400000,
        full31DayScenarioMicroUSD: 4276624,
      },
    },
  };
}
function fixture(failure) {
  const events = [];
  const call = async (n) => {
    events.push(n);
    if (n === failure) {
      throw Object.assign(Error(n), { safeCode: "synthetic_failure" });
    }
  };
  const io = {
    authorizationPlanId: "reviewed",
    productionApproval: "Aprovar producao v0.4.0",
  };
  for (
    const name of [
      "preflight",
      "reserveOperatorWindow",
      "installClosedCandidate",
      "waitClosedRuntime",
      "waitMetadataReady",
      "closeMetadataAndVerify",
      "closeOperatorReservation",
      "rollbackCandidate",
      "verifyClosedState",
      "journal",
    ]
  ) {
    io[name] = () => call(name);
  }
  io.openMetadataWindow = async () => {
    await call("openMetadataWindow");
    return { operationId: "capacity-auto-123" };
  };
  io.validateRenewal = async () => {
    await call("validateRenewal");
    return { ready: false };
  };
  io.readCapacity = async () => {
    await call("readCapacity");
    throw Error("unreachable");
  };
  const plan = {
    version: 1,
    planId: "reviewed",
    maxAggregateReservedMicroUSD: 10000,
    operatorReserveMicroUSD: 5000,
    sourceReserveUpperMicroUSD: 3078,
  };
  return { io, plan, events };
}
test("controller refuses unauthorised plan before any IO", async () => {
  const f = fixture();
  await assert.rejects(
    validateCapacityWithoutCapture({ ...f.plan, planId: "other" }, f.io),
  );
  assert.deepEqual(f.events, []);
});
for (
  const phase of [
    "installClosedCandidate",
    "openMetadataWindow",
    "validateRenewal",
  ]
) {
  test(`uncertain ${phase} always closes metadata, rolls back and retains reservation`, async () => {
    const f = fixture(phase),
      r = await validateCapacityWithoutCapture(f.plan, f.io);
    assert.equal(r.status, "pending_inspect_before_retry");
    assert.equal(r.metadataWindowClosed, true);
    assert.equal(r.reservationClosed, true);
    assert.equal(r.rollbackVerified, true);
    assert(
      f.events.indexOf("closeMetadataAndVerify") <
        f.events.indexOf("rollbackCandidate"),
    );
    assert(f.events.includes("verifyClosedState"));
  });
}
test("no successful renewal means no capacity read or silent success", async () => {
  const f = fixture(), r = await validateCapacityWithoutCapture(f.plan, f.io);
  assert.equal(r.status, "pending_inspect_before_retry");
  assert.equal(r.code, "capacity_validation_renewal_not_complete");
  assert(!f.events.includes("readCapacity"));
  assert.equal(r.closedAfter, true);
});

test("remote refusal retains only bounded HTTP and safe code diagnostics", async () => {
  const f = fixture();
  f.io.waitClosedRuntime = async () => {
    throw Object.assign(Error("not recorded"), {
      safeCode: "coordinator_remote_denied",
      remoteStatus: 409,
      remoteCode: "capacity_status_scope_rejected",
      responseBody: "not recorded",
    });
  };
  const r = await validateCapacityWithoutCapture(f.plan, f.io);
  assert.equal(r.remoteStatus, 409);
  assert.equal(r.remoteCode, "capacity_status_scope_rejected");
  assert.equal(r.responseBody, undefined);
  assert.equal(r.rollbackVerified, true);
  assert.equal(r.reservationClosed, true);
});

test("successful capacity-only admission closes window without capture or rollback", async () => {
  const f = fixture();
  f.io.validateRenewal = async () => ({
    ready: true,
    capacityOnlyValidation: true,
    captureEnabled: false,
    dispatchEnabled: false,
    scheduleEnabled: false,
  });
  f.io.readCapacity = async () => capacity();
  const r = await validateCapacityWithoutCapture(f.plan, f.io, {
    now: () => at,
  });
  assert.equal(
    r.status,
    "capacity_admission_and_renewal_validated_without_capture",
  );
  assert.equal(r.metadataWindowClosed, true);
  assert.equal(r.reservationClosed, true);
  assert.equal(r.closedAfter, true);
  assert.equal(r.monthlyBudgetUSD, 6);
  assert(!f.events.includes("rollbackCandidate"));
});
