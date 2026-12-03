import { requireSafe as check } from "./http.mjs";
import {
  downloadCostUpperMicroUSD,
  monthlyBackupBudgetAt,
  readMonthlyBackupBudget,
  reserveMonthlyBackupBudget,
  uploadStorageReserveMicroUSD,
} from "./monthly-budget.mjs";
import { otherProviderForecast } from "./shared-capacity-plan.mjs";
import { TOTAL_CAPTURE_UPLOAD_BYTES } from "./capture-limits.mjs";

const amount = (n) => Number.isSafeInteger(n) && n >= 0;
const add = (...xs) => {
  const n = xs.reduce((a, b) => a + b, 0);
  check(xs.every(amount) && amount(n), "financial_envelope_overflow");
  return n;
};
const multiply = (a, b) => {
  check(amount(a) && amount(b) && amount(a * b), "financial_envelope_overflow");
  return a * b;
};
const fields = [
  "productionAttempts",
  "stagingAttempts",
  "uploadBytesPerAttempt",
  "b2ReadBytesPerAttempt",
  "sourceReadBytesPerAttempt",
  "otherMicroUSDPerAttempt",
  "controlReserveMicroUSD",
];

// Prices include no free allowance. The package reserve covers up to two
// Supabase invoice periods intersecting one calendar-month budget.
export function calculateFinancialEnvelope(
  profile,
  cloudflarePolicy,
  { at = Date.now() } = {},
) {
  const budget = monthlyBackupBudgetAt(at);
  check(
    profile?.allParticipantsIncluded === true &&
      fields.every((k) => amount(profile[k])) &&
      profile.productionAttempts <= 62 && profile.stagingAttempts <= 62 &&
      profile.uploadBytesPerAttempt <= TOTAL_CAPTURE_UPLOAD_BYTES &&
      profile.sourceReadBytesPerAttempt <= 128 * 1048576 &&
      profile.b2ReadBytesPerAttempt <= 1024 * 1048576 &&
      profile.uploadBytesPerAttempt > 0 &&
      profile.sourceReadBytesPerAttempt > 0 &&
      profile.controlReserveMicroUSD >= 200000,
    "financial_profile_required",
  );
  check(
    profile.otherMicroUSDPerAttempt >= otherProviderForecast(cloudflarePolicy),
    "financial_other_forecast_understated",
  );
  const attempts = add(profile.productionAttempts, profile.stagingAttempts);
  check(attempts > 0, "financial_profile_required");
  const b2Download = downloadCostUpperMicroUSD(
    add(profile.b2ReadBytesPerAttempt, 2 * 1048576),
  );
  const b2Storage = uploadStorageReserveMicroUSD(profile.uploadBytesPerAttempt);
  const base = add(b2Download, b2Storage, profile.otherMicroUSDPerAttempt);
  // USD0.09/decimal GB, rounded upward to integer microUSD per capture.
  const sourceEgress = Number(
    (BigInt(profile.sourceReadBytesPerAttempt) * 9n + 99999n) / 100000n,
  );
  const paidPerAttempt = add(base, sourceEgress);
  // 1024 calls per capture plus 1024 declared control calls, per invoice period.
  const sourceCalls = add(multiply(attempts, 1024), 1024);
  const packageReserve = multiply(Math.ceil(sourceCalls / 1000000), 4000000);
  const scenario = (perAttempt, rounding) => {
    const fixed = add(profile.controlReserveMicroUSD, rounding);
    const total = add(multiply(attempts, perAttempt), fixed);
    return {
      perAttemptUpperMicroUSD: perAttempt,
      fixedReserveMicroUSD: fixed,
      full31DayUpperMicroUSD: total,
      fitsBeforeStop: total <= budget.stopMicroUSD,
      affordableAttemptsFromEmptyLedger: Math.max(
        0,
        Math.min(
          attempts,
          Math.floor(
            (budget.stopMicroUSD - fixed) / perAttempt,
          ),
        ),
      ),
    };
  };
  return {
    version: 1,
    attempts,
    limits: Object.fromEntries(fields.map((k) => [k, profile[k]])),
    components: {
      b2DownloadPerAttemptMicroUSD: b2Download,
      b2StoragePerAttemptMicroUSD: b2Storage,
      otherPerAttemptMicroUSD: profile.otherMicroUSDPerAttempt,
      sourceEgressPerAttemptMicroUSD: sourceEgress,
      sourceInvocationsPerAttempt: 1024,
      sourceControlInvocationsPerInvoicePeriod: 1024,
      intersectingSourceInvoicePeriods: 2,
      sourceInvocationPackageReserveMicroUSD: packageReserve,
    },
    spendCapProtected: scenario(base, 0),
    paidUpper: scenario(paidPerAttempt, packageReserve),
    monthlyLimitMicroUSD: budget.authorizedMicroUSD,
    stopMicroUSD: budget.stopMicroUSD,
    alertMicroUSD: budget.alertMicroUSD,
    invoiceExact: false,
    runtimeInstalled: false,
  };
}

// Code supplies the reviewed profile and protection decision, never a runner
// JSON cost declaration. This candidate reserves on the existing shared ledger.
// It performs no IO and does not install a route, schedule or transport limiter.
export function createFinancialCaptureBudget(
  storage,
  profile,
  cloudflarePolicy,
  {
    mode = "paid-upper",
    sourceProtection,
    now = Date.now,
  } = {},
) {
  const plan = calculateFinancialEnvelope(profile, cloudflarePolicy, {
    at: now(),
  });
  const protection = structuredClone(sourceProtection);
  check(
    mode === "paid-upper" || mode === "spend-cap-protected",
    "financial_mode_required",
  );
  const costs = mode === "paid-upper" ? plan.paidUpper : plan.spendCapProtected;
  function protectedAt(at) {
    if (mode !== "spend-cap-protected") return;
    const observed = Date.parse(protection?.observedAtUTC);
    const until = Date.parse(protection?.validUntilUTC);
    const cycleEnd = Date.parse(protection?.periodEndUTC);
    check(
      protection?.spendCapEnabled === true &&
        typeof protection.approvalReference === "string" &&
        protection.approvalReference.length > 0 &&
        Number.isFinite(observed) && observed <= at && until > at &&
        until <= cycleEnd && until - observed <= 31 * 86400000,
      "financial_source_protection_review_required",
    );
  }
  return {
    get plan() {
      return calculateFinancialEnvelope(profile, cloudflarePolicy, {
        at: now(),
      });
    },
    async reserve(input) {
      const at = now(), month = new Date(at).toISOString().slice(0, 7);
      check(
        input && Object.keys(input).length === 2 &&
          Object.keys(input).every((k) =>
            ["operationId", "participant"].includes(k)
          ) &&
          /^[a-z0-9-]{1,80}$/.test(input.operationId ?? "") &&
          ["production", "staging"].includes(input.participant),
        "financial_capture_scope_rejected",
      );
      protectedAt(at);
      return await storage.transaction(async (tx) => {
        protectedAt(now());
        check(
          new Date(now()).toISOString().slice(0, 7) === month,
          "financial_month_changed",
        );
        const prior = await tx.get("financial-capture/" + input.operationId);
        if (prior) {
          check(
            prior.participant === input.participant,
            "financial_capture_conflict",
          );
          return {
            execute: false,
            status: "financial_capture_already_reserved",
          };
        }
        const policyKey = "financial-policy/" + month;
        const policy = {
          mode,
          limits: plan.limits,
          components: plan.components,
        };
        const existing = await tx.get(policyKey);
        check(
          !existing || JSON.stringify(existing) === JSON.stringify(policy),
          "financial_policy_change_requires_review",
        );
        const countKey = "financial-count/" + month + "/" + input.participant;
        const count = await tx.get(countKey) ?? 0;
        check(
          amount(count) && count < plan.limits[input.participant + "Attempts"],
          "financial_capture_attempt_limit",
        );
        const adapter = { transaction: (fn) => fn(tx) };
        const baseRequest = {
          source: "account_ledger",
          monthUTC: month,
        };
        const fixedId = "financial-fixed-" + month;
        const fixed = await reserveMonthlyBackupBudget(
          adapter,
          {
            ...baseRequest,
            requestId: fixedId,
            participant: "recovery",
            forecastMicroUSD: costs.fixedReserveMicroUSD,
          },
          now(),
          { requireAdmission: true },
        );
        if (!fixed.execute && fixed.status !== "already_reserved") return fixed;
        protectedAt(now());
        const capture = await reserveMonthlyBackupBudget(
          adapter,
          {
            ...baseRequest,
            requestId: "financial-capture-" + input.operationId,
            participant: input.participant,
            forecastMicroUSD: costs.perAttemptUpperMicroUSD,
          },
          now(),
          { requireAdmission: true },
        );
        if (!capture.execute) return capture;
        await tx.put(policyKey, policy);
        await tx.put(countKey, count + 1);
        await tx.put("financial-capture/" + input.operationId, {
          participant: input.participant,
          month,
          reservedAt: at,
        });
        return {
          ...capture,
          limits: {
            maxUploadBytes: plan.limits.uploadBytesPerAttempt,
            maxB2ReadBytes: plan.limits.b2ReadBytesPerAttempt,
            maxSourceReadBytes: plan.limits.sourceReadBytesPerAttempt,
            maxSourceInvocations: 1024,
          },
          transportEnforcementInstalled: false,
          monthlyCoverageGuaranteed: false,
        };
      });
    },
    status: () => readMonthlyBackupBudget(storage, now()),
  };
}
