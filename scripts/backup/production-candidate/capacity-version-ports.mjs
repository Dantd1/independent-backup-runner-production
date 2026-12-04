import { requireSafe as check } from "./http.mjs";
import { planExporterMetadataVersion } from "./exporter-version-transport.mjs";

// Coordinator/GitHub/ledger ports keep their existing responsibilities. Only
// exporter open/restore is replaced. Neither adapter can dispatch a capture.
export function bindCapacityVersionPorts(
  base,
  { exporters, leaseUntil, profile, now = Date.now, onReceipt = () => {} },
) {
  check(
    profile?.mode === "explicit-exporter-versions-v1" &&
      exporters?.length === 2 &&
      new Set(exporters.map((e) => e.worker)).size === 2 &&
      exporters.every((e) =>
        ["xfinder-backup-export-production", "xfinder-backup-export-staging"]
          .includes(e.worker) &&
        typeof e.api?.snapshot === "function" &&
        typeof e.transport?.apply === "function" &&
        typeof e.transport?.restore === "function" &&
        Array.isArray(e.approvedModules) && e.approvedModules.length > 0
      ) &&
      [
        "openCoordinatorMetadataWindow",
        "closeCoordinatorMetadataAndVerify",
        "rollbackCoordinatorCandidate",
      ]
        .every((n) => typeof base[n] === "function"),
    "capacity_version_binding_required",
  );
  const prepared = new Map(), attempted = new Set(), restored = new Set();
  const receipts = [];
  const record = (r) => {
    receipts.push(r);
    onReceipt(structuredClone(receipts));
  };
  async function restoreAll() {
    let failed = false;
    for (const e of [...exporters].reverse()) {
      if (!attempted.has(e.worker) || restored.has(e.worker)) continue;
      try {
        const r = await e.transport.restore(e.worker);
        record(r);
        restored.add(e.worker);
      } catch {
        failed = true;
        record({
          status: "exporter_restore_requires_inspection",
          worker: e.worker,
        });
      }
    }
    check(!failed, "capacity_version_exporter_closure_unconfirmed");
  }
  return {
    ...base,
    metadataTransport: "explicit-exporter-versions-v1",
    versionWindowProfile: profile,
    async preflight(plan) {
      await base.preflight(plan);
      for (const e of exporters) {
        const snapshot = await e.api.snapshot(e.worker);
        prepared.set(
          e.worker,
          planExporterMetadataVersion({
            ...snapshot,
            approvedModules: e.approvedModules,
          }, true),
        );
      }
    },
    async openMetadataWindow(plan) {
      check(
        leaseUntil() - now() >= profile.time.minimumLeaseBeforeOpenMs,
        "capacity_version_insufficient_open_time",
      );
      for (const e of exporters) {
        const r = await e.transport.apply(prepared.get(e.worker));
        record(r);
        // Upload-only failures must not invent an owned deployed version.
        if (r.uploadedVersionId) attempted.add(e.worker);
        if (r.rollbackVerified) restored.add(e.worker);
        if (r.status !== "exporter_explicit_version_deployed") {
          throw Object.assign(Error("capacity_version_exporter_open_failed"), {
            safeCode: "capacity_version_exporter_open_failed",
            remoteStatus: r.http,
            providerCodes: r.providerCodes,
          });
        }
      }
      return await base.openCoordinatorMetadataWindow(plan);
    },
    async closeMetadataAndVerify() {
      let failure;
      try {
        await restoreAll();
      } catch (e) {
        failure = e;
      }
      // Always close coordinator gates, even when one exporter needs inspection.
      try {
        await base.closeCoordinatorMetadataAndVerify();
      } catch (e) {
        failure ??= e;
      }
      if (failure) throw failure;
    },
    async rollbackCandidate() {
      let failure;
      try {
        await restoreAll();
      } catch (e) {
        failure = e;
      }
      try {
        await base.rollbackCoordinatorCandidate();
      } catch (e) {
        failure ??= e;
      }
      if (failure) throw failure;
    },
  };
}
