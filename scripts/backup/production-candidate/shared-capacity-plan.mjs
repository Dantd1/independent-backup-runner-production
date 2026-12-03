import { requireSafe as check } from "./http.mjs";
import { integrateCloudflareCapacity } from "./cloudflare-capacity-control.mjs";
import { validateFinancialCapacityAdmission } from "./financial-capacity-admission.mjs";
import { FINANCIAL_INVENTORY_MODE } from "./financial-inventory-basis.mjs";
import {
  downloadCostUpperMicroUSD,
  monthlyBackupBudgetAt,
  uploadStorageReserveMicroUSD,
} from "./monthly-budget.mjs";

const count = (n) => Number.isSafeInteger(n) && n >= 0;
const fresh = (s, at) =>
  Number.isFinite(Date.parse(s)) && Date.parse(s) <= at &&
  at - Date.parse(s) <= 1800000;
const providers = ["b2", "supabase", "github", "cloudflare"];
const sum = (values) => {
  const n = values.reduce((a, b) => a + b, 0);
  check(values.every(count) && count(n), "capacity_forecast_overflow");
  return n;
};

// Different machines can disagree briefly. Wait for the original timestamp;
// never make a future observation current by changing its date or freshness rule.
export async function waitForLedgerObservation(ledger, {
  now = Date.now,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const stamp = Date.parse(ledger?.snapshotAtUTC);
  check(Number.isFinite(stamp), "capacity_ledger_timestamp_required");
  const delta = stamp - now();
  check(delta <= 60000, "capacity_ledger_clock_difference_exceeds_bound");
  let waitedMs = 0;
  // Timers can wake slightly early, and the wall clock can move while awaiting.
  // Recheck the original stamp; do not renew it or relax the freshness rule.
  for (
    let attempt = 0;
    now() < stamp && attempt < 16 && waitedMs < 60000;
    attempt++
  ) {
    const remaining = stamp - now();
    check(remaining <= 60000, "capacity_ledger_clock_difference_exceeds_bound");
    const delay = Math.min(
      60000 - waitedMs,
      Math.max(25, Math.ceil(remaining)),
    );
    waitedMs += delay;
    await wait(delay);
  }
  check(
    fresh(ledger.snapshotAtUTC, now()),
    "capacity_current_shared_budget_required",
  );
  return { ledger, waitedMs };
}

// Paid unit prices observed 2026-11-29, without subtracting included allowances.
// The margin is a forecast for DO/SQL/logs/alerts, not a statement of exact usage.
export function otherProviderForecast(policy) {
  const n = Object.fromEntries(
    Object.entries(policy?.metrics ?? {}).map(([k, v]) => [k, v.planned]),
  );
  check(
    [
      "workerRequests",
      "workerCpuMs",
      "kvReads",
      "kvLists",
      "r2ClassA",
      "r2ClassB",
    ].every((k) => count(n[k])),
    "capacity_resource_forecast_required",
  );
  return sum([
    Math.ceil(n.workerRequests * 3 / 10),
    Math.ceil(n.workerCpuMs / 50),
    Math.ceil(n.kvReads / 2),
    n.kvLists * 5,
    Math.ceil(n.r2ClassA * 9 / 2),
    Math.ceil(n.r2ClassB * 9 / 25),
    4000,
  ]);
}

// Pure consolidation. Observations/reservations are inputs, never renewed here.
// Forecasts are operational planning assumptions, not invoices or new authority.
export function consolidateSharedCapacity(
  input,
  at = Date.now(),
  { financialPolicy } = {},
) {
  const monthlyLimits = monthlyBackupBudgetAt(at);
  const {
    inventory,
    panels,
    github,
    ledger,
    cloudflare,
    cloudflarePolicy,
    profile,
  } = input;
  const financialForecast = financialPolicy
    ? validateFinancialCapacityAdmission(financialPolicy, {
      profile,
      ledger,
      planned: Object.fromEntries(
        Object.entries(cloudflarePolicy.metrics).map((
          [k, v],
        ) => [k, v.planned]),
      ),
    }, at)
    : undefined;
  check(
    !financialPolicy || financialPolicy.options.mode === "spend-cap-protected",
    "capacity_reviewed_protection_required",
  );
  const requiredProviders = financialPolicy
    ? ["github", "cloudflare"]
    : providers;
  check(
    inventory?.inventoryComplete === true &&
      inventory.fileBodiesRead === false && fresh(inventory.observedAt, at),
    "capacity_account_inventory_required",
  );
  check(
    inventory.buckets?.length === 2 && count(inventory.totalStoredBytes),
    "capacity_account_inventory_required",
  );
  check(
    panels?.allParticipantsIncluded === true &&
      requiredProviders.every((p) => fresh(panels[p]?.observedAt, at)),
    "capacity_provider_limits_current_required",
  );
  check(
    financialPolicy ||
      (panels.b2.storageCapUSD === 0 && panels.b2.downloadCapUSD <= 0.1 &&
        panels.b2.downloadCapUSD >= 0 &&
        count(panels.b2.downloadRemainingLowerBytes)),
    "capacity_b2_caps_rejected",
  );
  check(
    github?.repositories?.length === 2 &&
      github.repositories.every((r) =>
        r.visibility === "public" && r.runner === "ubuntu-24.04" &&
        r.artifacts === false && r.cache === false &&
        r.workflowsVerified === true
      ),
    "capacity_compute_policy_rejected",
  );
  check(
    fresh(github.observedAt, at) && fresh(ledger.snapshotAtUTC, at) &&
      ledger.status === "account_budget_observed" &&
      ledger.admission?.ready === true &&
      Date.parse(ledger.admission.validUntilUTC) > at,
    "capacity_current_shared_budget_required",
  );
  check(
    count(ledger.projectedUpperMicroUSD) && count(ledger.reservedMicroUSD) &&
      ledger.projectedUpperMicroUSD < monthlyLimits.stopMicroUSD,
    "capacity_monthly_budget_unavailable",
  );
  check(
    profile?.allParticipantsIncluded === true &&
      profile.productionAttempts <= 62 && profile.stagingAttempts <= 62 &&
      [
        "productionAttempts",
        "stagingAttempts",
        "monitorChecks",
        "uploadBytesPerAttempt",
        "b2ReadBytesPerAttempt",
        "otherMicroUSDPerAttempt",
        "controlReserveMicroUSD",
        "futureRetentionBytes",
        "sourceReadBytesPerAttempt",
      ].every((k) => count(profile[k])),
    "capacity_shared_profile_required",
  );
  check(
    profile.uploadBytesPerAttempt > 0 &&
      profile.uploadBytesPerAttempt <= 64 * 1048576 &&
      profile.sourceReadBytesPerAttempt > 0 &&
      profile.sourceReadBytesPerAttempt <= 128 * 1048576,
    "capacity_capture_profile_rejected",
  );
  check(
    profile.otherMicroUSDPerAttempt >= otherProviderForecast(cloudflarePolicy),
    "capacity_other_provider_forecast_understated",
  );
  const slots = Math.min(
    62,
    Math.ceil(
      (Date.UTC(
        new Date(at).getUTCFullYear(),
        new Date(at).getUTCMonth() + 1,
        1,
      ) - at) / (12 * 3600000),
    ),
  );
  const perAttempt = sum([
    downloadCostUpperMicroUSD(profile.b2ReadBytesPerAttempt + 2 * 1048576),
    uploadStorageReserveMicroUSD(profile.uploadBytesPerAttempt),
    profile.otherMicroUSDPerAttempt,
  ]);
  const remainingMonthAttempts = Math.min(profile.productionAttempts, slots) +
    Math.min(profile.stagingAttempts, slots);
  const remainingMonthForecastMicroUSD = sum([
    perAttempt * remainingMonthAttempts,
    profile.controlReserveMicroUSD,
  ]);
  const projectedMonthUpperMicroUSD = sum([
    ledger.projectedUpperMicroUSD,
    remainingMonthForecastMicroUSD,
  ]);
  const full31DayScenarioMicroUSD = sum([
    perAttempt * (profile.productionAttempts + profile.stagingAttempts),
    profile.controlReserveMicroUSD,
  ]);
  check(
    financialPolicy || full31DayScenarioMicroUSD < monthlyLimits.stopMicroUSD,
    "capacity_full_month_profile_exceeds_stop",
  );
  check(
    financialPolicy || projectedMonthUpperMicroUSD < monthlyLimits.stopMicroUSD,
    "capacity_monthly_forecast_exceeds_stop",
  );
  const retained = sum([
    inventory.totalStoredBytes,
    profile.uploadBytesPerAttempt,
    profile.futureRetentionBytes,
  ]);
  check(retained <= 9000000000, "capacity_retention_growth_exceeds_guard");
  check(
    profile.futureRetentionBytes >= 0 && profile.environmentGrowthBytes &&
      Object.values(profile.environmentGrowthBytes).every(count) &&
      sum(Object.values(profile.environmentGrowthBytes)) ===
        profile.futureRetentionBytes,
    "capacity_environment_growth_required",
  );
  for (
    const name of [
      "xfinder-backup-production",
      "xfinder-backup-staging-20261120",
    ]
  ) {
    const bucket = inventory.buckets.find((b) => b.bucketName === name);
    check(
      bucket && count(bucket.totalStoredBytes) &&
        count(profile.environmentGrowthBytes[name]) &&
        bucket.totalStoredBytes + profile.environmentGrowthBytes[name] +
              profile.uploadBytesPerAttempt <= 4000000000,
      "capacity_environment_retention_exceeds_guard",
    );
  }
  let egressRemaining;
  if (!financialPolicy) {
    check(
      panels.supabase.spendCapEnabled === true &&
        count(panels.supabase.egressLimitBytes) &&
        count(panels.supabase.egressUsedUpperBytes) &&
        count(panels.supabase.pendingUpperBytes),
      "capacity_organization_egress_required",
    );
    check(
      Date.parse(panels.supabase.periodEndUTC) > at,
      "capacity_source_period_expired",
    );
    egressRemaining = panels.supabase.egressLimitBytes -
      panels.supabase.egressUsedUpperBytes - panels.supabase.pendingUpperBytes;
    check(
      count(egressRemaining) &&
        profile.sourceReadBytesPerAttempt * remainingMonthAttempts <=
          egressRemaining,
      "capacity_organization_egress_insufficient",
    );
    check(
      [
        panels.supabase.edgeInvocationsLimit,
        panels.supabase.edgeInvocationsUsedUpper,
        panels.supabase.edgeInvocationMargin,
      ].every(count) &&
        panels.supabase.edgeInvocationsUsedUpper +
              panels.supabase.edgeInvocationMargin +
              (profile.productionAttempts + profile.stagingAttempts) * 1024 <=
          panels.supabase.edgeInvocationsLimit,
      "capacity_edge_invocation_headroom_required",
    );
  }
  // Calendar-month queries must cover the provider's REAL billing cycle start.
  // E.g. a December 1 read cannot silently omit November 22-30 of that cycle.
  check(
    Number.isFinite(Date.parse(panels.cloudflare.cycleStartLowerUTC)) &&
      Date.parse(cloudflare.windows?.month) <=
        Date.parse(panels.cloudflare.cycleStartLowerUTC) &&
      Date.parse(panels.cloudflare.cycleEndLowerUTC) > at,
    "capacity_cloudflare_cycle_coverage_required",
  );
  check(
    panels.cloudflare.workersPlan === "paid" &&
      panels.cloudflare.r2StorageClass === "standard",
    "capacity_cloudflare_plan_required",
  );
  for (
    const [metric, limit] of Object.entries(cloudflarePolicy.metrics ?? {})
  ) {
    const used = cloudflare.usage?.month?.[metric];
    const controls = metric === "workerRequests"
      ? profile.monitorChecks * 4
      : metric === "workerCpuMs"
      ? profile.monitorChecks * 100
      : 0;
    check(
      count(used) && count(limit.pendingUpper) && count(limit.planned) &&
        count(limit.limit) &&
        sum([
            used,
            limit.pendingUpper,
            limit.planned *
            (profile.productionAttempts + profile.stagingAttempts),
            controls,
          ]) <= limit.limit,
      "capacity_cloudflare_full_period_headroom_required",
    );
  }
  const observedAt = new Date(
    Math.min(
      ...requiredProviders.map((p) => Date.parse(panels[p].observedAt)),
      Date.parse(inventory.observedAt),
      Date.parse(ledger.snapshotAtUTC),
      Date.parse(github.observedAt),
    ),
  ).toISOString();
  const policy = structuredClone(cloudflarePolicy);
  policy.costForecast = {
    allProvidersIncluded: true,
    observedAt,
    upperMicroUSD: profile.otherMicroUSDPerAttempt,
  };
  const quota = {
    b2: financialPolicy
      ? {
        basis: "native-inventory-and-ledger",
        observedAt: inventory.observedAt,
        inventoryComplete: true,
        fileBodiesRead: false,
        remaining: { classB: 1024, classC: 1024 },
        planned: { classB: 128, classC: 128 },
        operationAllowancesNotProviderBalances: true,
      }
      : {
        verified: true,
        observedAt: panels.b2.observedAt,
        storageCapUSD: panels.b2.storageCapUSD,
        downloadCapUSD: panels.b2.downloadCapUSD,
        remaining: { classB: 1024, classC: 1024 },
        planned: { classB: 128, classC: 128 },
        operationAllowancesNotProviderBalances: true,
      },
    supabase: financialPolicy
      ? {
        basis: "reviewed-spend-cap",
        observedAt: financialPolicy.options.sourceProtection.observedAtUTC,
        protection: structuredClone(financialPolicy.options.sourceProtection),
      }
      : { verified: true, observedAt: panels.supabase.observedAt },
    github: {
      verified: true,
      observedAt: github.observedAt,
      visibility: "public",
      runner: "ubuntu-24.04",
      artifacts: false,
      cache: false,
    },
    storedBytes: inventory.totalStoredBytes,
    newCiphertextBytes: profile.uploadBytesPerAttempt,
    retentionGrowthBytes: profile.futureRetentionBytes,
    plannedRestoreBytes: 0,
    plannedReadbackBytes: profile.b2ReadBytesPerAttempt,
    // Runner compatibility: in financial mode this is an OPERATION bound,
    // funded again by the live claim, never a free daily allowance.
    downloadRemainingBytes: financialPolicy
      ? profile.b2ReadBytesPerAttempt
      : panels.b2.downloadRemainingLowerBytes,
    captureReadBytes: profile.sourceReadBytesPerAttempt,
    ...(financialPolicy
      ? {
        basis: FINANCIAL_INVENTORY_MODE,
        providerBalancesObserved: false,
        availabilityGuaranteed: false,
        financialAdmission: {
          ...financialForecast,
          observedAt: ledger.snapshotAtUTC,
          monthUTC: new Date(at).toISOString().slice(0, 7),
        },
      }
      : { supabaseEgressRemainingBytes: egressRemaining }),
  };
  const capacity = integrateCloudflareCapacity(
    {
      version: financialPolicy ? 2 : 1,
      observedAt,
      allParticipantsIncluded: true,
      allProvidersIncluded: false,
      quota,
    },
    cloudflare,
    policy,
    at,
  );
  return {
    status: "shared_capacity_consolidated",
    capacity,
    monthlyForecast: financialForecast ?? {
      remainingMonthAttempts,
      perAttemptUpperMicroUSD: perAttempt,
      remainingMonthForecastMicroUSD,
      projectedMonthUpperMicroUSD,
      full31DayScenarioMicroUSD,
      priorReservationsPreserved: true,
      invoiceExact: false,
      planningAssumptionsRequireOperationalReview: true,
    },
    retention: {
      storedBytes: inventory.totalStoredBytes,
      futureGrowthBytes: profile.futureRetentionBytes,
      projectedBytes: retained,
      guardBytes: 9000000000,
    },
    runtimeInstallationVerified: false,
    captureEnabled: false,
    scheduleEnabled: false,
    applicationChanged: false,
  };
}
