import {
  CAPACITY_ACCOUNT,
  normalizeCloudflareCapacityToken,
} from "./cloudflare-capacity-reader.mjs";
import { limitedBody } from "./limited-body.mjs";
import { requireSafe as check } from "./http.mjs";
import { validateAutomaticCapacity } from "./automatic-dispatch.mjs";

export const CAPACITY_METRICS = Object.freeze([
  "r2ClassA",
  "r2ClassB",
  "kvReads",
  "kvLists",
  "workerRequests",
  "workerCpuMs",
]);
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const fresh = (value, at) =>
  Number.isFinite(Date.parse(value)) &&
  Date.parse(value) <= at && at - Date.parse(value) <= 1800000;
const sum = (rows, field) => {
  // An empty/saturated response is not proof of zero usage or completeness.
  check(
    Array.isArray(rows) && rows.length > 0 && rows.length < 128,
    "capacity_analytics_incomplete",
  );
  let n = 0;
  for (const row of rows) {
    check(count(row?.sum?.[field]), "capacity_analytics_metric_invalid");
    n += row.sum[field];
    check(count(n), "capacity_analytics_overflow");
  }
  return n;
};

function usage(account) {
  check(account?.accountTag === CAPACITY_ACCOUNT, "capacity_account_rejected");
  const r2 = sum(account.r2, "requests");
  // Same account/window, independently aggregated without action dimensions.
  // Missing groups alone never prove zero usage. Any difference between this
  // total and the classified rows counts against BOTH read/list allowances.
  const kvTotal = sum(account.kvTotal, "requests");
  const kv = account.kv;
  check(
    Array.isArray(kv) && kv.length < 128,
    "capacity_analytics_incomplete",
  );
  const operations = new Map();
  for (const row of kv) {
    const action = row?.dimensions?.actionType;
    check(
      ["read", "list", "write", "delete"].includes(action) &&
        count(row?.sum?.requests),
      "capacity_kv_metric_invalid",
    );
    const total = (operations.get(action) ?? 0) + row.sum.requests;
    check(count(total), "capacity_analytics_overflow");
    operations.set(action, total);
  }
  const classified = [...operations.values()].reduce((total, value) => {
    check(count(total + value), "capacity_analytics_overflow");
    return total + value;
  }, 0);
  check(classified <= kvTotal, "capacity_kv_total_inconsistent");
  const unattributed = kvTotal - classified;
  return {
    // All R2 operations count against BOTH classes: a conservative upper bound,
    // avoiding an unverified operation-to-billing-class classification.
    r2ClassA: r2,
    r2ClassB: r2,
    kvReads: (operations.get("read") ?? 0) + unattributed,
    kvLists: (operations.get("list") ?? 0) + unattributed,
    workerRequests: sum(account.workers, "requests"),
    workerCpuMs: Math.ceil(sum(account.workers, "cpuTimeUs") / 1000),
  };
}

const query =
  `query BackupCapacity($accountTag: string!, $since: Time!, $until: Time!, $start: Date!, $end: Date!) {
  viewer { accounts(filter: {accountTag: $accountTag}) {
    accountTag
    r2: r2OperationsAdaptiveGroups(limit: 128, filter: {datetime_geq: $since, datetime_leq: $until}) { sum { requests } }
    kv: kvOperationsAdaptiveGroups(limit: 128, filter: {date_geq: $start, date_leq: $end}) { dimensions { actionType } sum { requests } }
    kvTotal: kvOperationsAdaptiveGroups(limit: 128, filter: {date_geq: $start, date_leq: $end}) { sum { requests } }
    workers: workersInvocationsAdaptive(limit: 128, filter: {datetime_geq: $since, datetime_leq: $until}) { sum { requests cpuTimeUs } }
  } }
}`;

// Account-wide usage includes staging, production, cofre and other consumers.
// Only token verification, billing usage and aggregate analytics are reachable.
export async function collectCloudflareCapacity(token, {
  issuerId,
  now = Date.now,
  fetcher = fetch,
  onProgress = () => {},
  billingCycleStartUTC,
} = {}) {
  token = normalizeCloudflareCapacityToken(token);
  check(/^[a-f0-9]{32}$/.test(issuerId ?? ""), "capacity_issuer_required");
  const at = now(), until = new Date(at).toISOString();
  const windows = {
    day: until.slice(0, 10) + "T00:00:00.000Z",
    month: until.slice(0, 7) + "-01T00:00:00.000Z",
  };
  if (billingCycleStartUTC !== undefined) {
    const start = Date.parse(billingCycleStartUTC);
    check(
      /^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/.test(billingCycleStartUTC) &&
        Number.isFinite(start) &&
        new Date(start).toISOString() === billingCycleStartUTC &&
        start <= at && at - start <= 35 * 86400000,
      "capacity_billing_cycle_start_rejected",
    );
    // Keep earlier calendar usage conservatively; never drop the current cycle
    // merely because the UTC calendar month changed.
    if (start < Date.parse(windows.month)) windows.month = billingCycleStartUTC;
  }
  let requests = 0, responseBytes = 0;
  async function request(stage, path, body) {
    check(++requests <= 4, "capacity_collection_request_limit");
    let response;
    try {
      response = await fetcher("https://api.cloudflare.com/client/v4" + path, {
        method: body ? "POST" : "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
        headers: {
          authorization: "Bearer " + token,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw Object.assign(Error("capacity_collection_transport_failed"), {
        safeCode: "capacity_collection_transport_failed",
      });
    }
    const bytes = await limitedBody(response, 1048576);
    responseBytes += bytes.length;
    try {
      let data;
      try {
        data = JSON.parse(new TextDecoder().decode(bytes));
      } catch { /* Sanitized below. */ }
      const diagnostic = {
        stage,
        http: response.status,
        responseBytes: bytes.length,
        providerCodes: Array.isArray(data?.errors)
          ? data.errors.map((e) => e.code).filter(Number.isSafeInteger).slice(
            0,
            8,
          )
          : [],
      };
      await onProgress(diagnostic);
      check(
        response.status === 200 && !response.redirected,
        "capacity_collection_provider_denied",
      );
      check(
        data &&
          (!data.errors ||
            (Array.isArray(data.errors) && data.errors.length === 0)),
        "capacity_collection_response_rejected",
      );
      return data;
    } finally {
      bytes.fill(0);
    }
  }
  const verification = await request("verify_token", "/user/tokens/verify");
  const identity = verification.result;
  check(
    verification.success === true && identity?.id === issuerId &&
      identity.status === "active" &&
      Date.parse(identity.expires_on) > at &&
      Date.parse(identity.expires_on) - at <= 90 * 86400000,
    "capacity_collection_identity_rejected",
  );
  const billing = await request(
    "billing_usage",
    "/accounts/" + CAPACITY_ACCOUNT +
      "/billing/usage?" +
      new URLSearchParams({
        since: windows.month,
        until,
        time_delta: "day",
        metrics: "workersRequests,workersKVReads",
        limit: "1000",
      }),
  );
  check(
    billing.success === true && billing.result !== null &&
      typeof billing.result === "object",
    "capacity_billing_schema_rejected",
  );
  const snapshots = {};
  for (const [window, since] of Object.entries(windows)) {
    const data = await request("analytics_" + window, "/graphql", {
      query,
      variables: {
        accountTag: CAPACITY_ACCOUNT,
        since,
        until,
        start: since.slice(0, 10),
        end: until.slice(0, 10),
      },
    });
    const accounts = data.data?.viewer?.accounts;
    check(
      Array.isArray(accounts) && accounts.length === 1,
      "capacity_analytics_account_missing",
    );
    const account = accounts[0];
    const sparse = ["r2", "workers"].some(name =>
      Array.isArray(account?.[name]) && account[name].length === 0
    ) || (Array.isArray(account?.kvTotal) && account.kvTotal.length === 0 &&
      Array.isArray(account.kv) && account.kv.length === 0);
    if (window !== "day" || !sparse) usage(account);
    else check(account.accountTag === CAPACITY_ACCOUNT, "capacity_account_rejected");
    snapshots[window] = account;
  }
  const measured = {month: usage(snapshots.month)};
  const day = {...snapshots.day};
  const dailyUpperBoundFromMonth = [];
  for (const dataset of ["r2", "workers"]) {
    if (Array.isArray(day[dataset]) && day[dataset].length === 0) {
      day[dataset] = snapshots.month[dataset];
      dailyUpperBoundFromMonth.push(dataset);
    }
  }
  if (Array.isArray(day.kvTotal) && day.kvTotal.length === 0 &&
    Array.isArray(day.kv) && day.kv.length === 0) {
    day.kv = snapshots.month.kv;
    day.kvTotal = snapshots.month.kvTotal;
    dailyUpperBoundFromMonth.push("kv");
  }
  // Same account and upper timestamp, with a month window containing the day.
  // Charge the complete wider observation when today's groups are unavailable.
  // Missing/malformed/saturated month data still rejects the whole collection.
  measured.day = usage(day);
  return {
    version: 1,
    status: "cloudflare_account_usage_collected",
    accountId: CAPACITY_ACCOUNT,
    issuerId,
    expiresAt: identity.expires_on,
    observedAt: until,
    windows,
    usage: measured,
    dailyUpperBoundFromMonth,
    requests,
    responseBytes,
    billingAccessVerified: true,
    billingMetricsParsed: false,
    accountWide: true,
    r2ConservativeBothClasses: true,
    kvReconciledAccountTotal: true,
    invoiceExact: false,
    allProviderCapacityReady: false,
  };
}

export function cloudflareQuotaFromObservation(
  observation,
  policy,
  at = Date.now(),
) {
  check(
    observation?.version === 1 &&
      observation.status === "cloudflare_account_usage_collected" &&
      observation.accountId === CAPACITY_ACCOUNT &&
      observation.accountWide === true &&
      fresh(observation.observedAt, at) &&
      Date.parse(observation.expiresAt) > at,
    "capacity_current_observation_required",
  );
  check(
    policy?.verified === true && policy.accountId === CAPACITY_ACCOUNT &&
      fresh(policy.observedAt, at) && policy.allParticipantsIncluded === true,
    "capacity_current_limits_required",
  );
  const remaining = {}, planned = {};
  const calendarMonth = new Date(at).toISOString().slice(0, 7) +
    "-01T00:00:00.000Z";
  const monthWindow = observation.windows?.month;
  const monthStart = Date.parse(monthWindow);
  // The collector may retain the preceding billing-cycle portion. A longer
  // measured window is conservative; a shortened calendar window is not.
  const conservativeMonth =
    /^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/.test(monthWindow ?? "") &&
    Number.isFinite(monthStart) &&
    new Date(monthStart).toISOString() === monthWindow &&
    monthStart <= Date.parse(calendarMonth) &&
    at - monthStart <= 35 * 86400000;
  for (const metric of CAPACITY_METRICS) {
    const limit = policy.metrics?.[metric];
    const period = limit?.window;
    const expected = period === "day"
      ? new Date(at).toISOString().slice(0, 10) + "T00:00:00.000Z"
      : period === "month" && conservativeMonth
      ? monthWindow
      : null;
    const used = observation.usage?.[period]?.[metric];
    check(
      expected !== null && limit.since === expected &&
        observation.windows?.[period] === expected &&
        count(used) && count(limit.limit) && count(limit.pendingUpper) &&
        count(limit.planned) &&
        count(used + limit.pendingUpper),
      "capacity_metric_limit_required",
    );
    remaining[metric] = Math.max(0, limit.limit - used - limit.pendingUpper);
    planned[metric] = limit.planned;
  }
  return {
    verified: true,
    observedAt: observation.observedAt,
    accountId: CAPACITY_ACCOUNT,
    issuerId: observation.issuerId,
    remaining,
    planned,
    accountWide: true,
    invoiceExact: false,
  };
}

// No storage write or activation. Other provider observations keep their dates.
export function integrateCloudflareCapacity(
  base,
  observation,
  policy,
  at = Date.now(),
) {
  const result = structuredClone(base);
  result.quota ??= {};
  result.quota.cloudflare = cloudflareQuotaFromObservation(
    observation,
    policy,
    at,
  );
  check(
    [1, 2].includes(result.version) &&
      result.allParticipantsIncluded === true &&
      fresh(result.observedAt, at),
    "capacity_shared_baseline_required",
  );
  const sourceNames = result.version === 2
    ? ["github"]
    : ["b2", "supabase", "github"];
  for (const name of sourceNames) {
    check(
      result.quota[name]?.verified === true &&
        fresh(result.quota[name].observedAt, at),
      "capacity_other_provider_current_required",
    );
  }
  check(
    policy.costForecast?.allProvidersIncluded === true &&
      fresh(policy.costForecast.observedAt, at) &&
      count(policy.costForecast.upperMicroUSD),
    "capacity_shared_cost_forecast_required",
  );
  result.otherCostUpperMicroUSD = policy.costForecast.upperMicroUSD;
  result.allProvidersIncluded = true;
  // The shared snapshot expires with its oldest component, never the newest read.
  result.observedAt = new Date(
    Math.min(
      Date.parse(result.observedAt),
      Date.parse(policy.observedAt),
      Date.parse(policy.costForecast.observedAt),
      ...[...sourceNames, "cloudflare"].map((p) =>
        Date.parse(result.quota[p].observedAt)
      ),
    ),
  ).toISOString();
  return validateAutomaticCapacity(result, at);
}
