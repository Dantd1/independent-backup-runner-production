import { productionContract, validateBindings } from "./policy.mjs";
import { requireSafe as check } from "./http.mjs";

// Review-only wiring: references to existing protected inputs, never their values.
export function commissioningPlan(
  config,
  { operationId, expiresAt, sourceExpiries, now = Date.now() },
) {
  const contract = productionContract(config.anchors);
  validateBindings(contract, config.observed);
  check(
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(
      config.observed.storageFunctionId ?? "",
    ),
    "current_storage_function_identity_required",
  );
  const origin = config.observed.leaseAuthorityOrigin;
  check(
    typeof origin === "string" && new URL(origin).origin === origin &&
      origin.startsWith("https://"),
    "commissioning_authority_required",
  );
  check(
    /^[a-f0-9-]{36}$/.test(operationId ?? "") && Date.parse(expiresAt) > now &&
      Date.parse(expiresAt) <= now + 3600000,
    "commissioning_window_required",
  );
  for (const kind of ["storage", "sites"]) {
    check(
      Date.parse(sourceExpiries?.[kind]) > now &&
        Date.parse(sourceExpiries[kind]) <= now + 90 * 86400000,
      "existing_source_expiry_required",
    );
  }
  return {
    format: "leased-backup-commissioning-plan-v1",
    repository: contract.production.repository,
    workflow: {
      artifact: "workflow.recurring.example.yml",
      schedule: [],
      requiredFlags: [
        "PRODUCTION_RECURRING_REVIEW_APPROVED",
        "PRODUCTION_RECURRING_BUDGET_VERIFIED",
        "PRODUCTION_RECURRING_ENABLED",
      ],
      oldCommissioningFlagsRemainFalse: true,
    },
    coordinator: {
      origin,
      sourceRoles: Object.fromEntries(
        ["storage", "sites"].map((kind) => [kind, {
          protectedInputReference: "PRODUCTION_" + kind.toUpperCase() +
            "_HMAC_HEX",
          destinationKey: "COORDINATOR_" + kind.toUpperCase() + "_KEY",
          destinationExpiry: "COORDINATOR_" + kind.toUpperCase() +
            "_EXPIRES_AT",
          expiresAt: sourceExpiries[kind],
        }]),
      ),
      monitorServiceBinding: {
        binding: "MONITOR_COMMISSIONING",
        service: "xfinder-backup-monitor-production",
        entrypoint: "MonitorCommissioning",
      },
    },
    exporters: {
      manualFlag: "BACKUP_EXPORT_ENABLED",
      leaseFlag: "BACKUP_RECURRING_ENABLED",
      initiallyEnabled: false,
      authorityURL: origin,
      reuseExistingSourceHmacAsAuthorityKey: true,
      sourceHmacValidityExtended: false,
    },
    monitor: {
      publicControlEndpoint: false,
      operationId,
      expiresAt,
      route: "/commission-monitor",
      role: "recovery",
      modes: ["inspect", "test"],
      maxTestMessages: 2,
      testRequiresSeparateHumanAuthorization: true,
      healthObjectUnchangedByTests: true,
    },
    sharedBudget: {
      authorizedUSD: 5,
      alertUSD: 3.75,
      stopUSD: 4.5,
      allAccountConsumersMustBeCoveredBeforeCapture: true,
      freshObservationMaxMinutes: 30,
    },
    applyAutomatically: false,
    scheduleEnabled: false,
    productionApplicationChanged: false,
  };
}
