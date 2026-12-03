import { requireMetadata as check } from "./r2-metadata-protocol.mjs";
import { isReviewedR2VersionAudit } from "./r2-version-bindings.mjs";
import { R2_METADATA_ENDPOINTS } from "./r2-metadata-endpoints.mjs";

const names = {
  coordinator: "xfinder-backup-coordinator-production",
  production: "xfinder-backup-export-production",
  staging: "xfinder-backup-export-staging",
};
export function prepareR2MetadataInstallPlan(
  baseline,
  { versionAudits = {} } = {},
) {
  check(
    baseline?.status === "r2_install_targets_snapshotted_readonly" &&
      Array.isArray(baseline.rows) && baseline.rows.length === 3,
    "r2_package_baseline_required",
  );
  const rows = Object.fromEntries(
    Object.entries(names).map(([role, name]) => {
      const selected = baseline.rows.filter((r) => r.worker === name);
      check(selected.length === 1, "r2_package_target_rejected");
      const row = selected[0];
      check(
        /^[a-f0-9-]{36}$/.test(row.activeVersionId ?? "") &&
          (row.activeVersionId === row.latestVersionId ||
            isReviewedR2VersionAudit(
              versionAudits[role],
              role,
              row.activeVersionId,
              row.latestVersionId,
            )) &&
          row.modules?.length > 0 &&
          row.modules.length <= 64 && row.modules.every((m) =>
            /^[a-f0-9]{64}$/.test(m.codeSHA256 ?? "")
          ),
        "r2_package_version_review_required",
      );
      const target = structuredClone(row);
      if (versionAudits[role]) {
        check(
          isReviewedR2VersionAudit(
            versionAudits[role],
            role,
            row.activeVersionId,
            row.latestVersionId,
          ),
          "r2_package_version_review_required",
        );
        target.bindingReview = structuredClone(
          versionAudits[role],
        );
      }
      return [role, target];
    }),
  );
  const text = (role, key) =>
    rows[role].bindings.find((b) => b.name === key)?.text;
  for (const key of ["CAPTURE_ENABLED", "AUTOMATIC_DISPATCH_ENABLED"]) {
    check(
      text("coordinator", key) === "false",
      "r2_package_capture_must_be_closed",
    );
  }
  for (
    const key of [
      "COORDINATOR_ENABLED",
      "SHARED_CONSUMERS_ENABLED",
      "REQUIRE_MONTHLY_ADMISSION",
    ]
  ) {
    check(
      text("coordinator", key) === "true",
      "r2_package_shared_authority_required",
    );
  }
  for (const key of ["BACKUP_EXPORT_ENABLED", "BACKUP_RECURRING_ENABLED"]) {
    check(
      text("production", key) === "false",
      "r2_package_capture_must_be_closed",
    );
  }
  const bucket = (role, name) =>
    rows[role].bindings.find((b) => b.type === "r2_bucket" && b.name === name)
      ?.bucketName;
  check(
    rows.coordinator.bindings.every((b) => b.type !== "r2_bucket") &&
      bucket("production", "BACKUP_FILES") === "xfinder-sites-production" &&
      bucket("staging", "SOURCE_R2") === "xfinder-sites-staging" &&
      rows.production.bindings.filter((b) => b.type === "r2_bucket").length ===
        1 &&
      rows.staging.bindings.filter((b) => b.type === "r2_bucket").length === 1,
    "r2_package_source_bindings_rejected",
  );
  check(
    rows.staging.bindings.some((b) =>
      b.name === "BACKUP_READER_KEYS" && b.type === "secret_text"
    ) &&
      rows.coordinator.bindings.some((b) =>
        b.name === "COORDINATOR_STAGING_KEY" && b.type === "secret_text"
      ),
    "r2_package_existing_staging_identity_required",
  );
  return {
    format: "r2-metadata-install-plan-v1",
    planId: "r2-metadata-probe-20261130-r1",
    release: "0.4.0",
    accountId: baseline.accountId,
    metadataEndpoints: structuredClone(R2_METADATA_ENDPOINTS),
    baselineObservedAtUTC: baseline.observedAtUTC,
    targets: rows,
    limits: {
      monthlyBudgetMicroUSD: 5000000,
      stopMicroUSD: 4500000,
      windowMaxMicroUSD: 10000,
      windowMs: 1200000,
      leaseMs: 120000,
      maxPagesPerResource: 8,
      maxObjectsPerResource: 8000,
      maxResponseBytesPerResource: 16384,
      resourceCostUpperMicroUSD: 1000,
      resourceForecastMicroUSD: 1001,
      combinedResourceForecastMicroUSD: 2002,
      maxR2Lists: 16,
      maxKVMarkerReads: 1,
    },
    operations: {
      production: "capacity-r2-package-20261130-r1-production",
      staging: "capacity-r2-package-20261130-r1-staging",
    },
    roles: { production: "sites", staging: "staging" },
    newSecretConsumer: {
      worker: names.staging,
      binding: "BACKUP_METADATA_AUTHORITY_KEY",
      reuseExistingRole: "staging",
      source:
        "ProductionBootstrap-20261127/SharedMonthlyUpdate-20261128/accesses.age",
      newKeyIssued: false,
    },
    legacyStagingModuleMustRemainByteIdentical: true,
    strictBindingInheritance: true,
    captureEnabled: false,
    scheduleEnabled: false,
    applicationChanged: false,
    automaticCapacityAdmitted: false,
    needsSpecificInstallAuthorization: true,
  };
}

export function renderR2MetadataProbeResources(
  plan,
  { serverNowUTC, stagingIdentityExpiresAt },
) {
  check(
    plan?.format === "r2-metadata-install-plan-v1",
    "r2_package_plan_required",
  );
  const at = Date.parse(serverNowUTC),
    identityEnd = Date.parse(stagingIdentityExpiresAt);
  check(
    Number.isFinite(at) && identityEnd >= at + plan.limits.windowMs,
    "r2_package_identity_window_required",
  );
  const notAfterUTC = new Date(at + plan.limits.windowMs).toISOString();
  return Object.fromEntries(
    ["production", "staging"].map((role) => [role + "-sites", {
      environment: role,
      bucketName: role === "production"
        ? "xfinder-sites-production"
        : "xfinder-sites-staging",
      maxPages: plan.limits.maxPagesPerResource,
      maxObjects: plan.limits.maxObjectsPerResource,
      leaseMs: plan.limits.leaseMs,
      costUpperMicroUSD: plan.limits.resourceCostUpperMicroUSD,
      allowedOperationId: plan.operations[role],
      notAfterUTC,
    }]),
  );
}

export function validateR2MetadataFinancialPreflight(
  plan,
  { ledger, r2OperationsUpper, quotaObservedAtUTC },
  at = Date.now(),
) {
  const stamp = Date.parse(ledger?.snapshotAtUTC),
    quota = Date.parse(quotaObservedAtUTC);
  // Keep original observations; bounded server lead must never extend admission.
  const effectiveAt = Math.max(at, stamp);
  check(
    plan?.format === "r2-metadata-install-plan-v1" &&
      ledger?.admission?.ready === true &&
      Number.isFinite(at) && Number.isFinite(stamp) && stamp - at <= 5000 &&
      at - stamp <= 300000 &&
      Date.parse(ledger.admission.validUntilUTC) >=
        effectiveAt + plan.limits.windowMs &&
      Number.isSafeInteger(ledger.projectedUpperMicroUSD) &&
      ledger.projectedUpperMicroUSD >= 0 &&
      ledger.projectedUpperMicroUSD + plan.limits.windowMaxMicroUSD <
        plan.limits.stopMicroUSD,
    "r2_package_current_budget_required",
  );
  // Stay far from the next rounded R2 operation billing unit; no paid-tier inference.
  check(
    Number.isFinite(quota) && quota <= at && at - quota <= 300000 &&
      Number.isSafeInteger(r2OperationsUpper) && r2OperationsUpper >= 0 &&
      r2OperationsUpper + plan.limits.maxR2Lists <= 900000,
    "r2_package_current_operation_headroom_required",
  );
  return {
    status: "r2_metadata_financial_preflight_passed",
    observedAtUTC: ledger.snapshotAtUTC,
    checkedLocalAtUTC: new Date(at).toISOString(),
    acceptedPositiveServerSkewMs: Math.max(0, stamp - at),
    quotaObservedAtUTC,
    r2OperationsUpper,
    windowMaxMicroUSD: plan.limits.windowMaxMicroUSD,
    remainingBeforeStopMicroUSD: plan.limits.stopMicroUSD -
      ledger.projectedUpperMicroUSD,
    ledgerIsInvoice: false,
    installationAuthorized: false,
  };
}
