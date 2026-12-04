import { requireSafe as check } from "./http.mjs";
import { validateAutomaticCapacity } from "./automatic-dispatch.mjs";
import { monthlyBackupBudgetAt } from "./monthly-budget.mjs";
import { validateCapacityVersionWindow } from "./capacity-version-window.mjs";
import { waitForLedgerObservation } from "./shared-capacity-plan.mjs";
import { financialAdmissionChecks } from "./financial-inventory-basis.mjs";

// Protected operator ports only. No capture, dispatch, email or schedule port.
export async function validateCapacityWithoutCapture(
  plan,
  io,
  { now = Date.now, wait } = {},
) {
  check(
    plan?.version === 1 && plan.planId === io?.authorizationPlanId &&
      io.productionApproval === "Aprovar producao v0.4.0" &&
      plan.maxAggregateReservedMicroUSD === 10000 &&
      plan.operatorReserveMicroUSD === 5000 &&
      plan.sourceReserveUpperMicroUSD === 3078,
    "capacity_validation_specific_authorization_required",
  );
  if (plan.metadataTransport !== undefined) {
    check(
      plan.metadataTransport === "explicit-exporter-versions-v1" &&
        io.metadataTransport === plan.metadataTransport,
      "capacity_version_controller_binding_required",
    );
    const reviewed = validateCapacityVersionWindow(plan.versionWindowProfile);
    const bound = validateCapacityVersionWindow(io.versionWindowProfile);
    check(
      reviewed.changedGenericFiles === bound.changedGenericFiles,
      "capacity_version_controller_profile_mismatch",
    );
  }
  const methods = [
    "preflight",
    "reserveOperatorWindow",
    "installClosedCandidate",
    "waitClosedRuntime",
    "openMetadataWindow",
    "waitMetadataReady",
    "validateRenewal",
    "readCapacity",
    "closeMetadataAndVerify",
    "closeOperatorReservation",
    "rollbackCandidate",
    "verifyClosedState",
    "journal",
  ];
  check(
    methods.every((k) => typeof io[k] === "function"),
    "capacity_validation_ports_required",
  );
  const proof = {
    status: "pending_inspect_before_retry",
    phase: "preflight",
    monthlyBudgetUSD: monthlyBackupBudgetAt(now()).authorizedMicroUSD / 1000000,
    captureEnabled: false,
    dispatchEnabled: false,
    scheduleEnabled: false,
    applicationChanged: false,
  };
  let reserved = false, writesAttempted = false;
  try {
    await io.preflight(plan);
    await io.reserveOperatorWindow(plan);
    reserved = true;
    proof.phase = "install_closed_candidate";
    writesAttempted = true;
    await io.journal(proof);
    await io.installClosedCandidate(plan);
    await io.waitClosedRuntime(plan);
    proof.phase = "bounded_capacity_only_window";
    await io.journal(proof);
    const scope = await io.openMetadataWindow(plan);
    await io.waitMetadataReady(scope);
    proof.renewal = await io.validateRenewal({
      operationId: scope.operationId,
    });
    check(
      proof.renewal?.ready === true &&
        proof.renewal.capacityOnlyValidation === true &&
        proof.renewal.captureEnabled === false &&
        proof.renewal.dispatchEnabled === false &&
        proof.renewal.scheduleEnabled === false,
      "capacity_validation_renewal_not_complete",
    );
    const capacity = await io.readCapacity();
    if (capacity?.version === 2) {
      try {
        const aligned = await waitForLedgerObservation({
          snapshotAtUTC: capacity.quota?.financialAdmission?.observedAt,
        }, { now, wait });
        proof.financialClockWaitMs = aligned.waitedMs;
      } finally {
        proof.financialAdmissionChecks = financialAdmissionChecks(
          capacity.quota,
          now(),
        );
      }
    }
    validateAutomaticCapacity(capacity, now());
    check(
      capacity.version === 2,
      "capacity_validation_financial_inventory_required",
    );
    proof.admittedAtUTC = capacity.observedAt;
    proof.status = "capacity_admission_and_renewal_validated_without_capture";
  } catch (error) {
    proof.failedPhase = proof.phase;
    proof.code = /^[a-z0-9_]{1,100}$/.test(error?.safeCode ?? "")
      ? error.safeCode
      : "capacity_validation_details_suppressed";
    if (Number.isInteger(error?.remoteStatus)) {
      proof.remoteStatus = error.remoteStatus;
    }
    if (/^[a-z0-9_]{1,100}$/.test(error?.remoteCode ?? "")) {
      proof.remoteCode = error.remoteCode;
    }
    if (Array.isArray(error?.providerCodes)) {
      proof.providerCodes = error.providerCodes.filter(Number.isSafeInteger)
        .slice(0, 8);
    }
  } finally {
    if (writesAttempted) {
      try {
        await io.closeMetadataAndVerify();
        proof.metadataWindowClosed = true;
      } catch {
        proof.metadataWindowClosed = false;
        proof.status = "pending_inspect_before_retry";
      }
      if (
        proof.status !==
          "capacity_admission_and_renewal_validated_without_capture"
      ) {
        try {
          await io.rollbackCandidate();
          proof.rollbackVerified = true;
        } catch {
          proof.rollbackVerified = false;
        }
      }
    }
    if (reserved) {
      try {
        await io.closeOperatorReservation();
        proof.reservationClosed = true;
      } catch {
        proof.reservationClosed = false;
        proof.status = "pending_inspect_before_retry";
      }
    }
    try {
      await io.verifyClosedState();
      proof.closedAfter = true;
    } catch {
      proof.closedAfter = false;
      proof.status = "pending_inspect_before_retry";
    }
    proof.phase = proof.status ===
        "capacity_admission_and_renewal_validated_without_capture"
      ? "complete"
      : "inspect_before_retry";
    await io.journal(proof);
  }
  return proof;
}
