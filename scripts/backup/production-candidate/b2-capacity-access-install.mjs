import { requireSafe as check } from "./http.mjs";

// Called only inside the shared ledger lease. Master and new key stay in caller memory.
export async function installB2CapacityAccess(adapters) {
  let created, attempted = false;
  const proof = {
    installed: false,
    recovered: false,
    inventoryVerified: false,
  };
  try {
    await adapters.preflight();
    created = await adapters.issue();
    check(
      typeof created?.keyId === "string" && created.keyId.length > 0,
      "b2_capacity_created_identity_required",
    );
    await adapters.seal(created);
    await adapters.validateIssuer(created);
    const inventory = await adapters.inventory(created);
    check(
      inventory?.inventoryComplete === true &&
        inventory.fileBodiesRead === false,
      "b2_capacity_real_inventory_required",
    );
    proof.inventoryVerified = true;
    const recovered = await adapters.escrowAndRecover(created);
    check(
      recovered?.identityVerified === true,
      "b2_capacity_recovery_required",
    );
    proof.recovered = true;
    await adapters.assertClosed();
    attempted = true;
    await adapters.install(created);
    await adapters.readBack(created);
    await adapters.assertClosed();
    await adapters.record(created);
    proof.installed = true;
    return { ...proof, status: "b2_capacity_access_installed_disabled" };
  } catch (error) {
    if (attempted) {
      try {
        await adapters.removeNewConsumer();
        proof.newConsumerRemoved = true;
      } catch {
        proof.newConsumerRemoved = false;
      }
    }
    if (created?.keyId) {
      try {
        await adapters.revoke(created.keyId);
        proof.newKeyRevoked = true;
      } catch {
        proof.newKeyRevoked = false;
      }
    }
    throw Object.assign(Error("b2_capacity_access_pending_inspection"), {
      safeCode: "b2_capacity_access_pending_inspection",
      primaryCode: new Set([
          "b2_capacity_created_identity_required",
          "b2_capacity_issuer_scope_rejected",
          "b2_capacity_real_inventory_required",
          "b2_capacity_recovery_required",
          "b2_capacity_read_failed",
          "b2_capacity_bucket_set_changed",
          "b2_capacity_unfinished_upload_requires_review",
          "b2_capacity_reader_scope_rejected",
          "b2_capacity_settings_readback_failed",
          "b2_capacity_registry_receipt_pending",
          "credential_metadata_query_failed",
          "http_response_rejected",
          "shared_b2_destination_rejected",
        ]).has(error?.safeCode)
        ? error.safeCode
        : "details_suppressed",
      httpStatus: Number.isInteger(error?.httpDiagnostic?.status) &&
          error.httpDiagnostic.status >= 100 &&
          error.httpDiagnostic.status <= 599
        ? error.httpDiagnostic.status
        : undefined,
      proof,
    });
  }
}
