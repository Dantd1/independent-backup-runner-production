import { Buffer } from "node:buffer";
import { CAPACITY_ACCOUNT } from "./cloudflare-capacity-reader.mjs";
import { readCloudflareSubscriptions } from "./cloudflare-subscriptions-read.mjs";
import { requireSafe as check } from "./http.mjs";
import { createR2ResourcePolicySource } from "./r2-resource-policy-source.mjs";

// Subscription IDs are provider metadata observed with the existing reader,
// not credential values or derivatives. Replacements require scope review.
const reviewed = {
  workers: { id: "72fd6d6039864b1b8c1a22a209649886", plan: "workers_paid" },
  r2: { id: "34052a4e49c44712999f30e975de8cfe", plan: "r2_paid" },
};
const fresh = (stamp, at) =>
  Number.isFinite(Date.parse(stamp)) && Date.parse(stamp) <= at &&
  at - Date.parse(stamp) <= 1800000;

export function cloudflarePolicyFromSubscriptions(value, at = Date.now()) {
  check(
    value?.status === "cloudflare_subscriptions_metadata_read" &&
      fresh(value.observedAt, at) &&
      Array.isArray(value.subscriptions),
    "cloudflare_subscription_observation_required",
  );
  const selected = Object.values(reviewed).map((expected) => {
    const matches = value.subscriptions.filter((s) =>
      s.ratePlanId === expected.plan
    );
    check(
      matches.length === 1 && matches[0].id === expected.id,
      "cloudflare_subscription_review_required",
    );
    const s = matches[0],
      start = Date.parse(s.currentPeriodStartUTC),
      end = Date.parse(s.currentPeriodEndUTC);
    check(
      s.state === "Paid" && s.frequency === "monthly" &&
        Number.isFinite(start) && Number.isFinite(end) &&
        start <= at && end > at && start < end && end - start <= 35 * 86400000,
      "cloudflare_subscription_cycle_unavailable",
    );
    return s;
  });
  const start = Math.min(
    ...selected.map((s) => Date.parse(s.currentPeriodStartUTC)),
  );
  const end = Math.min(
    ...selected.map((s) => Date.parse(s.currentPeriodEndUTC)),
  );
  return {
    observedAt: value.observedAt,
    workersPlan: "paid",
    cycleStartLowerUTC: new Date(start).toISOString().slice(0, 10) +
      "T00:00:00.000Z",
    cycleEndLowerUTC: new Date(end).toISOString(),
    subscriptionCycleVerified: true,
  };
}

export function createCloudflarePolicySource(env, {
  authority,
  resourcePolicy,
  r2Metadata,
  fetcher = fetch,
  now = Date.now,
} = {}) {
  const resources = resourcePolicy ??
    createR2ResourcePolicySource(env, { metadata: r2Metadata, now });
  function available() {
    return env.CLOUDFLARE_POLICY_COLLECTION_ENABLED === "true" &&
      typeof env.CLOUDFLARE_CAPACITY_READER === "string" &&
      env.CLOUDFLARE_CAPACITY_READER.length >= 32 &&
      /^[a-f0-9]{32}$/.test(env.CAPACITY_READER_ISSUER_ID ?? "") &&
      Date.parse(env.CAPACITY_READER_EXPIRES_AT) > now() &&
      typeof authority?.reserve === "function" &&
      resources.supported === true &&
      typeof resources.collect === "function";
  }
  function gate(operationId) {
    check(
      available() && env.AUTOMATIC_CAPACITY_RENEWAL_ENABLED === "true" &&
        env.CAPTURE_ENABLED === "true" &&
        env.AUTOMATIC_DISPATCH_ENABLED === "true" &&
        /^capacity-auto-[0-9]{1,16}-cloudflare$/.test(operationId ?? ""),
      "cloudflare_policy_collection_disabled",
    );
  }
  return {
    get supported() {
      return available();
    },
    async collect({ operationId }) {
      gate(operationId);
      const resource = await resources.collect({
        operationId: operationId + "-resources",
      });
      check(
        resource?.verified === true &&
          resource.allParticipantsIncluded === true &&
          fresh(resource.observedAt, now()) &&
          fresh(resource.panel?.observedAt, now()) &&
          resource.panel.accountId === CAPACITY_ACCOUNT &&
          resource.panel.r2StorageClass === "standard",
        "cloudflare_resource_policy_required",
      );
      gate(operationId);
      const key = Buffer.from(env.CLOUDFLARE_CAPACITY_READER);
      let result;
      try {
        result = await readCloudflareSubscriptions({
          key,
          accountId: CAPACITY_ACCOUNT,
          issuerId: env.CAPACITY_READER_ISSUER_ID,
          expiresAt: env.CAPACITY_READER_EXPIRES_AT,
        }, {
          authority,
          accountReference: env.BILLING_ACCOUNT_REFERENCE,
          operationId,
          now,
          fetcher: (url, options) => {
            gate(operationId);
            return fetcher(url, options);
          },
        });
      } finally {
        key.fill(0);
      }
      check(result.executed === true, "cloudflare_policy_budget_denied");
      const billing = cloudflarePolicyFromSubscriptions(result.value, now());
      check(
        fresh(resource.observedAt, now()) &&
          fresh(resource.panel.observedAt, now()),
        "cloudflare_resource_policy_required",
      );
      gate(operationId);
      const observedAt = new Date(
        Math.min(
          Date.parse(billing.observedAt),
          Date.parse(resource.observedAt),
          Date.parse(resource.panel.observedAt),
        ),
      ).toISOString();
      return {
        verified: true,
        allParticipantsIncluded: true,
        observedAt,
        panel: {
          ...billing,
          observedAt,
          r2StorageClass: resource.panel.r2StorageClass,
        },
        usage: result.usage,
        policyAdmitted: false,
      };
    },
  };
}
