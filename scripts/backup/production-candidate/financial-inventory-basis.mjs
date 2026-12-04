import { requireSafe as check } from "./http.mjs";
import { validateReviewedSupabaseProtection } from "./financial-worker-policy.mjs";
import { monthlyBackupBudgetAt } from "./monthly-budget.mjs";

export const FINANCIAL_INVENTORY_MODE = "financial-inventory-v1";
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const fresh = (s, at) =>
  Number.isFinite(Date.parse(s)) &&
  Date.parse(s) <= at && at - Date.parse(s) <= 1800000;

// Trusted deployment selection only; a panel/request cannot change the criterion.
export function financialInventoryPolicy(env, policy, at = Date.now()) {
  check(
    env.CAPACITY_ADMISSION_MODE === undefined ||
      ["provider-panels-v1", FINANCIAL_INVENTORY_MODE].includes(
        env.CAPACITY_ADMISSION_MODE,
      ),
    "capacity_admission_mode_invalid",
  );
  if (env.CAPACITY_ADMISSION_MODE !== FINANCIAL_INVENTORY_MODE) {
    return undefined;
  }
  const value = typeof policy === "function" ? policy() : policy;
  check(
    value?.options?.mode === "spend-cap-protected",
    "capacity_reviewed_protection_required",
  );
  validateReviewedSupabaseProtection(value.options.sourceProtection, at);
  return value;
}

// Only fixed booleans leave the validator; never copy arbitrary response fields.
export function financialAdmissionChecks(q, at = Date.now()) {
  const f = q?.financialAdmission,
    stop = monthlyBackupBudgetAt(at).stopMicroUSD;
  return {
    currentMonth: f?.monthUTC === new Date(at).toISOString().slice(0, 7),
    observationCurrent: fresh(f?.observedAt, at),
    reservationsPreserved: f?.priorReservationsPreserved === true,
    protectedPricing: f?.pricingMode === "spend-cap-protected",
    protectionMatches: typeof f?.protectionValidUntilUTC === "string" &&
      f.protectionValidUntilUTC === q?.supabase?.protection?.validUntilUTC,
    projectedFunded: count(f?.projectedMonthUpperMicroUSD) &&
      f.projectedMonthUpperMicroUSD <= stop,
    fullMonthFunded: count(f?.full31DayScenarioMicroUSD) &&
      f.full31DayScenarioMicroUSD <= stop,
  };
}

// Operation allowances are not provider balances. Supabase keeps its original
// review date: checking its validity does not renew or re-date that evidence.
export function validateFinancialInventoryQuota(q, at = Date.now()) {
  check(
    q?.basis === FINANCIAL_INVENTORY_MODE &&
      q.providerBalancesObserved === false &&
      q.availabilityGuaranteed === false,
    "capacity_financial_inventory_basis_required",
  );
  validateReviewedSupabaseProtection(q.supabase?.protection, at);
  check(
    q.supabase.basis === "reviewed-spend-cap" &&
      q.supabase.observedAt === q.supabase.protection.observedAtUTC,
    "capacity_protection_date_changed",
  );
  check(
    q.b2?.basis === "native-inventory-and-ledger" &&
      q.b2.inventoryComplete === true && q.b2.fileBodiesRead === false &&
      q.b2.operationAllowancesNotProviderBalances === true &&
      fresh(q.b2.observedAt, at) && fresh(q.github?.observedAt, at) &&
      fresh(q.cloudflare?.observedAt, at),
    "capacity_inventory_sources_expired",
  );
  check(
    q.github.visibility === "public" && q.github.runner === "ubuntu-24.04" &&
      q.github.artifacts === false && q.github.cache === false,
    "capacity_compute_policy_rejected",
  );
  check(
    [
      "storedBytes",
      "newCiphertextBytes",
      "retentionGrowthBytes",
      "plannedRestoreBytes",
      "plannedReadbackBytes",
      "downloadRemainingBytes",
      "captureReadBytes",
    ].every((k) => count(q[k])) &&
      q.storedBytes + q.newCiphertextBytes + q.retentionGrowthBytes <=
        9000000000 &&
      q.newCiphertextBytes <= 64 * 1048576 &&
      q.captureReadBytes <= 128 * 1048576 &&
      q.downloadRemainingBytes <= 872 * 1048576 &&
      q.plannedRestoreBytes + q.plannedReadbackBytes <=
        q.downloadRemainingBytes,
    "capacity_operation_or_retention_bound_exceeded",
  );
  for (const kind of ["classB", "classC"]) {
    check(
      count(q.b2.remaining?.[kind]) && q.b2.remaining[kind] <= 1024 &&
        count(q.b2.planned?.[kind]) &&
        q.b2.planned[kind] <= q.b2.remaining[kind],
      "capacity_b2_operation_bound_required",
    );
  }
  for (
    const kind of [
      "r2ClassA",
      "r2ClassB",
      "kvReads",
      "kvLists",
      "workerRequests",
      "workerCpuMs",
    ]
  ) {
    check(
      count(q.cloudflare.remaining?.[kind]) &&
        count(q.cloudflare.planned?.[kind]) &&
        q.cloudflare.planned[kind] <= q.cloudflare.remaining[kind],
      "capacity_cloudflare_headroom_required",
    );
  }
  check(
    Object.values(financialAdmissionChecks(q, at)).every((v) => v === true),
    "capacity_financial_admission_expired_or_unfunded",
  );
  return q;
}
