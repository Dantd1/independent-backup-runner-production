import {
  R2_METADATA_PURPOSE,
  requireMetadata as check,
} from "./r2-metadata-protocol.mjs";
import {
  createR2MetadataAuthorityClient,
  createR2MetadataExportClient,
} from "./r2-metadata-client.mjs";
import { R2_METADATA_ENDPOINTS } from "./r2-metadata-endpoints.mjs";

// Called only by the protected, separately authorized installation session.
// This module never publishes code, enables flags, reads file bodies or issues keys.
export async function runR2MetadataProbeSession(plan, {
  authorizationPlanId,
  resources,
  keys,
  fetcher = fetch,
  now = Date.now,
  exportClient = createR2MetadataExportClient,
  authorityClient = createR2MetadataAuthorityClient,
} = {}) {
  check(
    plan?.format === "r2-metadata-install-plan-v1" &&
      authorizationPlanId === plan.planId &&
      ["production", "staging"].every((role) =>
        plan.metadataEndpoints?.[role]?.origin ===
          R2_METADATA_ENDPOINTS[role].origin &&
        plan.metadataEndpoints?.[role]?.path ===
          R2_METADATA_ENDPOINTS[role].path
      ) &&
      ["production", "staging"].every((role) => {
        const resource = resources?.[role + "-sites"];
        return resource?.allowedOperationId === plan.operations[role] &&
          Date.parse(resource.notAfterUTC) > now() &&
          Date.parse(resource.notAfterUTC) <=
            now() + plan.limits.windowMs + 5000 &&
          keys?.[role] instanceof Uint8Array &&
          keys[role].length === (role === "production" ? 32 : 43);
      }),
    "r2_probe_authorization_and_window_required",
  );
  const proof = {
    status: "r2_metadata_probe_pending",
    summaries: [],
    closures: [],
    captureEnabled: false,
    scheduleEnabled: false,
    applicationChanged: false,
    policyAdmitted: false,
    fileBodiesRead: false,
    objectNamesReturned: false,
  };
  for (const role of ["production", "staging"]) {
    const resourceId = role + "-sites", operationId = plan.operations[role];
    let reader, authority, attempted = false;
    try {
      check(
        Date.parse(resources[resourceId].notAfterUTC) > now(),
        "r2_probe_window_expired",
      );
      const key = keys[role];
      // The production exporter uses binary hex; its authority uses the installed text key.
      const authorityKey = role === "production"
        ? new TextEncoder().encode(
          [...key].map((n) => n.toString(16).padStart(2, "0")).join(""),
        )
        : key;
      try {
        authority = authorityClient({
          url:
            "https://xfinder-backup-coordinator-production.daniel-251.workers.dev",
          role: plan.roles[role],
          resourceId,
          key: authorityKey,
          fetcher,
          now,
        });
      } finally {
        if (authorityKey !== key) authorityKey.fill(0);
      }
      reader = exportClient({
        url: plan.metadataEndpoints[role].origin,
        endpointPath: plan.metadataEndpoints[role].path,
        resourceId,
        issuerId: plan.roles[role],
        key,
        fetcher,
        now,
      });
      attempted = true;
      const result = await reader.scan({ operationId });
      check(
        result?.status === "r2_metadata_traversal_complete" &&
          Number.isSafeInteger(result.objects) && result.objects >= 0 &&
          result.objects <= plan.limits.maxObjectsPerResource &&
          Number.isSafeInteger(result.pages) && result.pages > 0 &&
          result.pages <= plan.limits.maxPagesPerResource &&
          result.fileBodiesRead === false &&
          result.objectNamesReturned === false &&
          result.policyAdmitted === false,
        "r2_probe_summary_rejected",
      );
      const classes = {};
      for (const name of ["Standard", "InfrequentAccess"]) {
        const value = result.classes?.[name];
        check(
          Number.isSafeInteger(value?.objects) && value.objects >= 0 &&
            Number.isSafeInteger(value?.bytes) && value.bytes >= 0,
          "r2_probe_class_summary_rejected",
        );
        classes[name] = { objects: value.objects, bytes: value.bytes };
      }
      check(
        classes.Standard.objects + classes.InfrequentAccess.objects ===
          result.objects,
        "r2_probe_class_summary_rejected",
      );
      // Pick only reviewed aggregate fields, even when an injected client misbehaves.
      proof.summaries.push({
        resourceId,
        operationId,
        objects: result.objects,
        pages: result.pages,
        classes,
        observedAt: new Date(now()).toISOString(),
        nonAtomicPagination: true,
        standardOnlyObserved: classes.InfrequentAccess.objects === 0,
      });
    } catch (error) {
      proof.code = /^[a-z0-9_]{1,100}$/.test(error?.safeCode ?? "")
        ? error.safeCode
        : "r2_probe_failed_details_suppressed";
      if (
        Number.isInteger(error?.remoteStatus) && error.remoteStatus >= 100 &&
        error.remoteStatus <= 599
      ) proof.http = error.remoteStatus;
      if (
        typeof error?.remoteCode === "string" && [
          "r2_metadata_disabled",
          "r2_metadata_protocol_denied",
          "r2_metadata_authentication_denied",
          "r2_metadata_input_denied",
          "r2_metadata_operation_closed",
          "r2_metadata_unavailable",
          "r2_metadata_scope_rejected",
          "r2_metadata_probe_closed_or_mismatched",
          "r2_metadata_scope_denied",
          "backup_export_unavailable",
          "legacy_exporter_disabled",
          "remote_details_suppressed",
        ].includes(error.remoteCode)
      ) proof.remoteCode = error.remoteCode;
    } finally {
      if (attempted) {
        let closed = false;
        try {
          closed = (await authority.close({
            operationId,
            resourceId,
            purpose: R2_METADATA_PURPOSE,
          })).closed === true;
        } catch { /* No raw response or secret in proof. */ }
        proof.closures.push({ resourceId, closed });
      }
      reader?.dispose();
      authority?.dispose();
    }
    if (proof.code || proof.closures.some((c) => !c.closed)) break;
  }
  if (
    proof.summaries.length === 2 && proof.closures.length === 2 &&
    proof.closures.every((c) => c.closed)
  ) proof.status = "r2_metadata_probe_complete";
  proof.flagsMustBeClosedByInstaller = true;
  return proof;
}
