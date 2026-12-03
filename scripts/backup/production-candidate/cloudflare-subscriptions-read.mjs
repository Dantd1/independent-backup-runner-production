import { Buffer } from "node:buffer";
import {
  CAPACITY_ACCOUNT,
  normalizeCloudflareCapacityToken,
} from "./cloudflare-capacity-reader.mjs";
import { runSharedReadOperation } from "./shared-consumption.mjs";
import { requireSafe as check } from "./http.mjs";

const base = "https://api.cloudflare.com/client/v4";
const endpoints = new Set([
  base + "/user/tokens/verify",
  base + "/accounts/" + CAPACITY_ACCOUNT + "/subscriptions",
]);
// Diagnostic reader: returns selected non-secret metadata, never a policy admission.
export async function readCloudflareSubscriptions(reader, {
  authority,
  accountReference,
  operationId,
  fetcher = fetch,
  now = Date.now,
} = {}) {
  check(
    Buffer.isBuffer(reader?.key) &&
      /^[a-f0-9]{32}$/.test(reader.issuerId ?? "") &&
      reader.accountId === CAPACITY_ACCOUNT &&
      Date.parse(reader.expiresAt) > now(),
    "subscription_reader_unavailable",
  );
  let token = normalizeCloudflareCapacityToken(reader.key.toString());
  try {
    return await runSharedReadOperation({
      participant: "recovery",
      accountReference,
      operationId,
      maxRequests: 2,
      maxDownloadBytes: 128 * 1024,
      leaseMs: 300000,
      otherCostUpperMicroUSD: 100,
      budget: {
        source: "account_ledger",
        monthUTC: new Date(now()).toISOString().slice(0, 7),
      },
    }, {
      authority,
      now,
      fetcher,
      allowRequest: (url, options) =>
        endpoints.has(url) && options.method === "GET",
      work: async ({ request }) => {
        async function get(url) {
          const r = await request(url, {
            method: "GET",
            redirect: "manual",
            headers: { Authorization: "Bearer " + token },
          }, 64 * 1024);
          try {
            let value;
            try {
              value = JSON.parse(
                new TextDecoder("utf8", { fatal: true }).decode(r.bytes),
              );
            } catch {
              check(false, "subscription_json_rejected");
            }
            if (r.status !== 200 || value.success !== true) {
              throw Object.assign(Error("subscription_provider_denied"), {
                safeCode: "subscription_provider_denied",
                providerHTTP: r.status,
                providerCodes: Array.isArray(value?.errors)
                  ? value.errors.slice(0, 4).map((e) => e.code).filter(
                    Number.isSafeInteger,
                  )
                  : [],
              });
            }
            return value;
          } finally {
            r.bytes.fill(0);
          }
        }
        const identity = (await get(base + "/user/tokens/verify")).result;
        check(
          identity?.id === reader.issuerId && identity.status === "active" &&
            Date.parse(identity.expires_on) > now() &&
            Date.parse(identity.expires_on) <= Date.parse(reader.expiresAt),
          "subscription_reader_identity_rejected",
        );
        const value = await get(
          base + "/accounts/" + CAPACITY_ACCOUNT + "/subscriptions",
        );
        check(
          Array.isArray(value.result) && value.result.length < 128 &&
            (!value.result_info?.total_count ||
              value.result_info.total_count === value.result.length) &&
            (!value.result_info?.total_pages ||
              value.result_info.total_pages === 1),
          "subscription_listing_incomplete",
        );
        const subscriptions = value.result.map((s) => {
          check(
            s && typeof s === "object" && !Array.isArray(s),
            "subscription_metadata_requires_review",
          );
          const date = (v) =>
            typeof v === "string" && Number.isFinite(Date.parse(v))
              ? new Date(v).toISOString()
              : null;
          const start = date(s.current_period_start),
            end = date(s.current_period_end);
          // Optional API fields remain absent, never inferred as a current plan.
          return {
            id: /^[a-f0-9]{32}$/.test(s.id ?? "") ? s.id : null,
            ratePlanId: /^[a-zA-Z0-9_-]{1,128}$/.test(s.rate_plan?.id ?? "")
              ? s.rate_plan.id
              : null,
            state: [
                "Trial",
                "Provisioned",
                "Paid",
                "AwaitingPayment",
                "Cancelled",
                "Failed",
                "Expired",
              ].includes(s.state)
              ? s.state
              : null,
            frequency:
              ["weekly", "monthly", "quarterly", "yearly"].includes(s.frequency)
                ? s.frequency
                : null,
            currentPeriodStartUTC: start,
            currentPeriodEndUTC: end,
            validBillingPeriod:
              !!(start && end && Date.parse(start) < Date.parse(end)),
          };
        });
        check(
          new Set(subscriptions.map((s) => s.id).filter(Boolean)).size ===
            subscriptions.filter((s) => s.id).length,
          "subscription_listing_incomplete",
        );
        return {
          status: "cloudflare_subscriptions_metadata_read",
          observedAt: new Date(now()).toISOString(),
          subscriptions,
          metadataComplete: subscriptions.length > 0 &&
            subscriptions.every((s) =>
              s.id && s.ratePlanId && s.state && s.frequency &&
              s.validBillingPeriod
            ),
          policyAdmitted: false,
          settingsChanged: false,
        };
      },
    });
  } finally {
    token = null;
  }
}
