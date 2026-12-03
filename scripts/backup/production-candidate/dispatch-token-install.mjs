import { requireSafe as check } from "./http.mjs";

// No token in the receipt; injected consumers must never log their inputs.
export async function installRecoveredDispatchToken(material, adapters) {
  let attempted = false;
  const proof = {
    installed: false,
    recovered: false,
    workflowDispatched: false,
  };
  try {
    await adapters.assertClosed();
    check(
      await adapters.destinationEmpty(),
      "dispatch_existing_consumer_requires_review",
    );
    await adapters.sealPending(material);
    const local = await adapters.verify(material);
    check(local?.verified === true, "dispatch_local_verification_required");
    const remote = await adapters.escrowAndRecover(material, local);
    check(remote?.verified === true, "dispatch_remote_recovery_required");
    proof.recovered = true;
    await adapters.assertClosed();
    // An uncertain write must be removed even if install() never returns.
    attempted = true;
    await adapters.install(material, local);
    await adapters.assertInstalled(local);
    await adapters.assertClosed();
    await adapters.record(local, remote);
    proof.installed = true;
    return { ...proof, status: "dispatch_token_installed_capture_disabled" };
  } catch (error) {
    if (attempted) {
      try {
        await adapters.rollbackNewConsumer();
        await adapters.assertClosed();
        proof.newConsumerRemoved = true;
      } catch {
        proof.newConsumerRemoved = false;
      }
    }
    throw Object.assign(Error("dispatch_install_pending_inspection"), {
      safeCode: "dispatch_install_pending_inspection",
      phaseCode: /^[a-z0-9_]{1,100}$/.test(error?.safeCode ?? "")
        ? error.safeCode
        : "details_suppressed",
      proof,
    });
  }
}
