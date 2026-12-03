import { requireSafe as check } from "./http.mjs";
import { calculateFinancialEnvelope } from "./financial-envelope.mjs";

// Deployment configuration only. No request may select a policy or free pricing.
export function validateReviewedSupabaseProtection(
  protection,
  at = Date.now(),
) {
  const observed = Date.parse(protection?.observedAtUTC);
  const until = Date.parse(protection?.validUntilUTC);
  const periodEnd = Date.parse(protection?.periodEndUTC);
  check(
    protection?.plan === "Pro" && protection.spendCapEnabled === true &&
      protection.allProjectsIncluded === true &&
      /^[a-z]{20}$/.test(protection.organizationRef ?? "") &&
      Array.isArray(protection.coveredItems) &&
      protection.coveredItems.length === 2 &&
      ["egress", "edge_function_invocations"].every((k) =>
        protection.coveredItems.includes(k)
      ) &&
      typeof protection.approvalReference === "string" &&
      protection.approvalReference.length > 0 &&
      Number.isFinite(observed) && observed <= at && until > at &&
      until <= periodEnd && until - observed <= 31 * 86400000,
    "financial_supabase_protection_invalid_or_expired",
  );
  return structuredClone(protection);
}

export function financialPolicyForWorker(env, { now = Date.now } = {}) {
  check(
    env.FINANCIAL_CONTROL_ENABLED === undefined ||
      ["true", "false"].includes(env.FINANCIAL_CONTROL_ENABLED),
    "financial_worker_gate_invalid",
  );
  if (env.FINANCIAL_CONTROL_ENABLED !== "true") {
    check(
      env.CAPTURE_ENABLED !== "true" &&
        env.AUTOMATIC_DISPATCH_ENABLED !== "true",
      "financial_worker_control_required",
    );
    return undefined;
  }
  check(
    env.REQUIRE_MONTHLY_ADMISSION === "true" &&
      typeof env.FINANCIAL_POLICY_JSON === "string" &&
      env.FINANCIAL_POLICY_JSON.length <= 8192,
    "financial_worker_configuration_required",
  );
  let policy;
  try {
    policy = JSON.parse(env.FINANCIAL_POLICY_JSON);
  } catch {
    check(false, "financial_worker_configuration_invalid");
  }
  check(
    policy &&
      Object.keys(policy).every((k) =>
        ["profile", "cloudflarePolicy", "supabaseProtection"].includes(k)
      ) &&
      Object.hasOwn(policy, "profile") &&
      Object.hasOwn(policy, "cloudflarePolicy"),
    "financial_worker_configuration_invalid",
  );
  calculateFinancialEnvelope(policy.profile, policy.cloudflarePolicy, {
    at: now(),
  });
  const sourceProtection = Object.hasOwn(policy, "supabaseProtection")
    ? validateReviewedSupabaseProtection(policy.supabaseProtection, now())
    : undefined;
  if (sourceProtection) {
    check(
      env.SUPABASE_BILLING_ORGANIZATION_REF ===
        sourceProtection.organizationRef,
      "financial_supabase_organization_mismatch",
    );
  }
  return {
    profile: structuredClone(policy.profile),
    cloudflarePolicy: structuredClone(policy.cloudflarePolicy),
    options: sourceProtection
      ? { mode: "spend-cap-protected", sourceProtection }
      : { mode: "paid-upper" },
  };
}
