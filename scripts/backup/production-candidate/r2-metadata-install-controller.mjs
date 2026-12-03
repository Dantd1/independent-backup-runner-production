import { requireMetadata as check } from "./r2-metadata-protocol.mjs";

// The protected operator supplies the reviewed provider adapters. No scheduler,
// capture endpoint or credential issuance port is available to this controller.
export async function installAndProbeR2Metadata(plan, io) {
  check(
    plan?.planId === io?.authorizationPlanId &&
      plan?.release === "0.4.0" &&
      io.productionApproval === "Aprovar producao v0.4.0",
    "r2_install_specific_authorization_required",
  );
  check(
    !plan.stagingMetadataService ||
      typeof io.removeOnlyNewStagingServiceBinding === "function",
    "r2_install_service_cleanup_required",
  );
  const proof = {
    status: "pending_inspect_before_retry",
    phase: "preflight",
    attempted: [],
    monthlyBudgetUSD: 5,
    windowMaxMicroUSD: 10000,
    captureEnabled: false,
    scheduleEnabled: false,
    applicationChanged: false,
    newCredentialsIssued: 0,
  };
  let reserved = false, writesAttempted = false, centralAttempted = false;
  try {
    await io.preflight();
    await io.reserveWindow();
    reserved = true;
    for (const role of ["coordinator", "production", "staging"]) {
      proof.phase = "publish_disabled_" + role;
      await io.verifyBaseline(role);
      proof.attempted.push(role);
      writesAttempted = true;
      await io.journal(proof); // An uncertain write must still enter rollback.
      await io.publishDisabled(role);
    }
    proof.phase = "install_existing_staging_identity";
    await io.journal(proof);
    await io.installStagingIdentity();
    proof.phase = "revalidate_financial_gate";
    await io.revalidateFinancial();
    proof.phase = "bounded_metadata_window";
    await io.journal(proof);
    const resources = await io.openMetadataWindow();
    await io.waitReady(resources);
    proof.probe = await io.probe(resources);
    check(
      proof.probe?.status === "r2_metadata_probe_complete" &&
        proof.probe.closures?.length === 2 && proof.probe.closures.every((c) =>
          c.closed
        ),
      "r2_install_probe_not_complete",
    );
    proof.phase = "close_and_verify";
    await io.closeFlagsAndVerify();
    proof.metadataWindowClosed = true;
    proof.phase = "record_existing_credential_consumer";
    centralAttempted = true;
    await io.journal(proof);
    proof.central = await io.recordConsumer();
    proof.status = "r2_metadata_installed_probed_and_closed";
  } catch (error) {
    proof.failedPhase = proof.phase;
    proof.code = /^[a-z0-9_]{1,100}$/.test(error?.safeCode ?? "")
      ? error.safeCode
      : "r2_install_failed_details_suppressed";
    if (
      Number.isInteger(error?.remoteStatus) && error.remoteStatus >= 100 &&
      error.remoteStatus <= 599
    ) proof.http = error.remoteStatus;
    if (["json", "html", "other"].includes(error?.responseKind)) {
      proof.responseKind = error.responseKind;
    }
    if (error?.responseLimitBytes === 1024) proof.responseLimitBytes = 1024;
    if (Array.isArray(error?.providerCodes)) {
      proof.providerCodes = error.providerCodes.filter(Number.isSafeInteger)
        .slice(0, 5);
    }
  } finally {
    if (writesAttempted && !proof.metadataWindowClosed) {
      try {
        await io.closeFlagsAndVerify();
        proof.metadataWindowClosed = true;
      } catch {
        proof.metadataWindowClosed = false;
      }
    }
    if (
      proof.status !== "r2_metadata_installed_probed_and_closed" &&
      writesAttempted
    ) {
      // Secrets API rejects edits after rollback (10215); remove the added
      // binding while the closed latest version is still deployed.
      try {
        await io.removeOnlyNewStagingConsumer();
        proof.newConsumerAbsent = true;
      } catch {
        proof.newConsumerAbsent = false;
      }
      if (plan.stagingMetadataService && proof.attempted.includes("staging")) {
        try {
          await io.removeOnlyNewStagingServiceBinding();
          proof.newServiceBindingAbsent = true;
        } catch {
          proof.newServiceBindingAbsent = false;
        }
      }
      proof.rollback = [];
      for (const role of [...proof.attempted].reverse()) {
        let restored = false;
        try {
          await io.restoreBaseline(role);
          restored = true;
        } catch { /* Keep trying other reviewed targets. */ }
        proof.rollback.push({ role, restored });
      }
      if (centralAttempted) {
        try {
          await io.rollbackConsumerRecord();
          proof.consumerMetadataReconciled = true;
        } catch {
          proof.consumerMetadataReconciled = false;
        }
      }
    }
    if (reserved) {
      try {
        await io.closeReservation();
        proof.sharedReservationClosed = true;
      } catch {
        proof.sharedReservationClosed = false;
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
    proof.phase = proof.status === "r2_metadata_installed_probed_and_closed"
      ? "complete"
      : "inspect_before_retry";
    await io.journal(proof);
  }
  return proof;
}
