// deno-lint-ignore-file require-await
import test from "node:test";
import assert from "node:assert/strict";
import { installAndProbeR2Metadata } from "../r2-metadata-install-controller.mjs";
const plan = { planId: "reviewed", release: "0.4.0" };
function setup(failure) {
  const calls = [];
  const call = async (name, role) => {
    calls.push([name, role]);
    if (failure === name || failure === name + ":" + role) {
      throw Object.assign(Error("private provider detail"), {
        safeCode: "synthetic_failure",
      });
    }
  };
  const io = {
    authorizationPlanId: "reviewed",
    productionApproval: "Aprovar producao v0.4.0",
    journal: async () => {},
    preflight: () => call("preflight"),
    reserveWindow: () => call("reserve"),
    verifyBaseline: (r) => call("baseline", r),
    publishDisabled: (r) => call("publish", r),
    installStagingIdentity: () => call("install-secret"),
    revalidateFinancial: () => call("financial"),
    openMetadataWindow: () => call("open"),
    waitReady: () => call("ready"),
    probe: async () => {
      await call("probe");
      return {
        status: "r2_metadata_probe_complete",
        closures: [{ closed: true }, { closed: true }],
      };
    },
    closeFlagsAndVerify: () => call("close"),
    recordConsumer: () => call("central"),
    restoreBaseline: (r) => call("restore", r),
    removeOnlyNewStagingConsumer: () => call("remove-new-secret"),
    rollbackConsumerRecord: () => call("central-rollback"),
    closeReservation: () => call("close-reservation"),
    verifyClosedState: () => call("verify-closed"),
  };
  return { io, calls };
}
test("installation rejects missing specific approval before all provider calls", async () => {
  const f = setup();
  f.io.productionApproval = "other";
  await assert.rejects(() => installAndProbeR2Metadata(plan, f.io));
  assert.equal(f.calls.length, 0);
});
test("successful installation closes the window before updating Central and retains capture disabled", async () => {
  const f = setup(), p = await installAndProbeR2Metadata(plan, f.io);
  assert.equal(p.status, "r2_metadata_installed_probed_and_closed");
  assert.equal(p.captureEnabled, false);
  assert.equal(p.scheduleEnabled, false);
  assert.equal(p.sharedReservationClosed, true);
  assert(
    f.calls.findIndex((c) => c[0] === "close") <
      f.calls.findIndex((c) => c[0] === "central"),
  );
  assert(!f.calls.some((c) => c[0] === "restore"));
});
for (
  const failure of [
    "preflight",
    "reserve",
    "publish:production",
    "install-secret",
    "financial",
    "ready",
    "probe",
    "central",
  ]
) {
  test(
    "failure closes and restores only attempted targets: " + failure,
    async () => {
      const f = setup(failure), p = await installAndProbeR2Metadata(plan, f.io);
      assert.equal(p.status, "pending_inspect_before_retry");
      assert(!JSON.stringify(p).includes("private provider detail"));
      const attempted = f.calls.filter((c) => c[0] === "publish").map((c) =>
        c[1]
      );
      assert.deepEqual(
        f.calls.filter((c) => c[0] === "restore").map((c) => c[1]),
        attempted.reverse(),
      );
      if (attempted.length) {
        assert(f.calls.some((c) => c[0] === "close"));
        assert(
          f.calls.findIndex((c) => c[0] === "remove-new-secret") <
            f.calls.findIndex((c) => c[0] === "restore"),
        );
      }
      if (failure === "central") {
        assert(f.calls.some((c) => c[0] === "central-rollback"));
      }
    },
  );
}
test("unconfirmed durable closure remains pending", async () => {
  const f = setup("close-reservation"),
    p = await installAndProbeR2Metadata(plan, f.io);
  assert.equal(p.status, "pending_inspect_before_retry");
  assert.equal(p.sharedReservationClosed, false);
});

for (
  const failure of [
    "publish:staging",
    "install-secret",
    "probe",
    "central",
    "service-cleanup",
  ]
) {
  test(
    "service port cleanup precedes rollback even after uncertain upload: " +
      failure,
    async () => {
      const f = setup(failure === "service-cleanup" ? "probe" : failure);
      f.io.removeOnlyNewStagingServiceBinding = async () => {
        f.calls.push(["remove-service"]);
        if (failure === "service-cleanup") throw Error("synthetic");
      };
      const p = await installAndProbeR2Metadata({
        ...plan,
        stagingMetadataService: true,
      }, f.io);
      assert.equal(p.newServiceBindingAbsent, failure !== "service-cleanup");
      assert(
        f.calls.findIndex((c) => c[0] === "remove-service") <
          f.calls.findIndex((c) => c[0] === "restore"),
      );
      assert.equal(p.rollback.length, 3);
      assert(p.rollback.every((r) => r.restored));
    },
  );
}
test("service plan without cleanup port refuses before any IO", async () => {
  const f = setup();
  await assert.rejects(() =>
    installAndProbeR2Metadata({ ...plan, stagingMetadataService: true }, f.io)
  );
  assert.equal(f.calls.length, 0);
});
