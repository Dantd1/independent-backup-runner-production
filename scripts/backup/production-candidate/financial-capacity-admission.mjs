import { requireSafe as check } from "./http.mjs";
import { calculateFinancialEnvelope } from "./financial-envelope.mjs";
import { validateReviewedSupabaseProtection } from "./financial-worker-policy.mjs";

// The same trusted pricing and expiring protection fund leases/admit capacity.
export function validateFinancialCapacityAdmission(
  policy,
  { profile, planned, ledger },
  at = Date.now(),
) {
  check(
    ["paid-upper", "spend-cap-protected"].includes(policy?.options?.mode),
    "financial_capacity_paid_policy_required",
  );
  const protectedMode = policy.options.mode === "spend-cap-protected";
  if (protectedMode) {
    validateReviewedSupabaseProtection(policy.options.sourceProtection, at);
  }
  const plan = calculateFinancialEnvelope(
    policy.profile,
    policy.cloudflarePolicy,
    { at },
  );
  check(
    profile?.allParticipantsIncluded === true &&
      Object.entries(plan.limits).every(([k, v]) => profile[k] === v) &&
      Object.entries(policy.cloudflarePolicy.metrics).every(([k, v]) =>
        planned?.[k] === v.planned
      ),
    "financial_capacity_profile_mismatch",
  );
  const stamp = Date.parse(ledger?.snapshotAtUTC);
  check(
    ledger?.month === new Date(at).toISOString().slice(0, 7) &&
      ledger.admission?.ready === true &&
      Date.parse(ledger.admission.validUntilUTC) > at &&
      Number.isFinite(stamp) && stamp <= at && at - stamp <= 1800000 &&
      Number.isSafeInteger(ledger.projectedUpperMicroUSD) &&
      ledger.projectedUpperMicroUSD >= 0,
    "financial_capacity_current_ledger_required",
  );
  const costs = protectedMode ? plan.spendCapProtected : plan.paidUpper;
  check(
    costs.fitsBeforeStop,
    "financial_capacity_full_month_exceeds_stop",
  );
  const slots = Math.ceil(
    (Date.UTC(
      new Date(at).getUTCFullYear(),
      new Date(at).getUTCMonth() + 1,
      1,
    ) - at) / (12 * 3600000),
  );
  const attempts = Math.min(slots, profile.productionAttempts) +
    Math.min(slots, profile.stagingAttempts);
  const forecast = attempts * costs.perAttemptUpperMicroUSD +
    costs.fixedReserveMicroUSD;
  const projected = ledger.projectedUpperMicroUSD + forecast;
  check(
    Number.isSafeInteger(projected) && projected <= plan.stopMicroUSD,
    "financial_capacity_remaining_month_exceeds_stop",
  );
  return {
    remainingMonthAttempts: attempts,
    perAttemptUpperMicroUSD: costs.perAttemptUpperMicroUSD,
    remainingMonthForecastMicroUSD: forecast,
    projectedMonthUpperMicroUSD: projected,
    full31DayScenarioMicroUSD: costs.full31DayUpperMicroUSD,
    pricingMode: policy.options.mode,
    protectionValidUntilUTC: protectedMode
      ? policy.options.sourceProtection.validUntilUTC
      : undefined,
    priorReservationsPreserved: true,
    fixedReserveIncluded: true,
    // Re-reserving a fixed buffer in this forecast is conservative, never a refund.
    invoiceExact: false,
    planningAssumptionsRequireOperationalReview: true,
  };
}
