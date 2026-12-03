import { limitedBody } from "./limited-body.mjs";
import { requireSafe as check } from "./http.mjs";

export const CAPACITY_ACCOUNT = "251e823769fb08170ddc30eacefa2b6c";
export const CAPACITY_READER_NAME =
  "XFinder Shared Backup Capacity Read 2026-11-29";

export function normalizeCloudflareCapacityToken(value) {
  check(typeof value === "string", "capacity_reader_input_rejected");
  const token = value.trim();
  check(
    /^[A-Za-z0-9_-]{32,512}$/.test(token),
    "capacity_reader_input_rejected",
  );
  return token;
}

// This reader never accepts an endpoint/query from operator or application input.
export async function verifyCloudflareCapacityReader(token, {
  fetcher = fetch,
  now = Date.now,
  onProgress = () => {},
} = {}) {
  token = normalizeCloudflareCapacityToken(token);
  const at = now(), until = new Date(at).toISOString();
  const since = new Date(at - 3600000).toISOString();
  const origin = "https://api.cloudflare.com/client/v4";
  let calls = 0, responseBytes = 0;
  async function request(stage, path, body, expectDenied = false) {
    check(++calls <= 4, "capacity_reader_request_limit");
    await onProgress({ stage, requestStarted: true });
    let response;
    try {
      response = await fetcher(origin + path, {
        method: body ? "POST" : "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
        headers: {
          Authorization: "Bearer " + token,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      const diagnostic = { stage, transportFailed: true };
      await onProgress(diagnostic);
      throw Object.assign(Error("capacity_reader_transport_failed"), {
        safeCode: "capacity_reader_transport_failed",
        diagnostic,
      });
    }
    const diagnostic = { stage, http: response.status };
    if (expectDenied) {
      if (response.status === 403) {
        await response.body?.cancel();
        await onProgress({ ...diagnostic, denied: true });
        return {
          denied: true,
          metadataListingAvailable: false,
          scopeReviewRequired: false,
        };
      }
      const bytes = await limitedBody(response, 1048576);
      responseBytes += bytes.length;
      try {
        let data;
        try {
          data = JSON.parse(new TextDecoder().decode(bytes));
        } catch { /* Never retain raw provider text. */ }
        const metadataAvailable = response.status === 200 &&
          data?.success === true &&
          data.result !== null && typeof data.result === "object";
        await onProgress({
          ...diagnostic,
          denied: false,
          metadataListingAvailable: metadataAvailable,
          scopeReviewRequired: true,
        });
        check(
          metadataAvailable,
          "capacity_reader_scripts_observation_unresolved",
        );
        // Listing metadata does not prove write rights or absence of other rights.
        // Escrow may proceed; installation must still reconcile this observation
        // with the issuer policy. Never report a 200 as a denied request.
        return {
          denied: false,
          metadataListingAvailable: true,
          scopeReviewRequired: true,
        };
      } finally {
        bytes.fill(0);
      }
    }
    const bytes = await limitedBody(response, response.ok ? 1048576 : 16384);
    responseBytes += bytes.length;
    try {
      let data;
      try {
        data = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        // Provider text is never retained in a diagnostic receipt.
      }
      diagnostic.providerCodes = Array.isArray(data?.errors)
        ? data.errors.map((e) => e.code).filter(Number.isSafeInteger).slice(
          0,
          8,
        )
        : [];
      await onProgress(diagnostic);
      const code = !response.ok || response.redirected
        ? "capacity_reader_provider_denied"
        : !data
        ? "capacity_reader_response_invalid"
        : data.errors && (!Array.isArray(data.errors) || data.errors.length > 0)
        ? "capacity_reader_api_errors"
        : undefined;
      if (code) {
        throw Object.assign(Error(code), { safeCode: code, diagnostic });
      }
      return data;
    } finally {
      bytes.fill(0);
    }
  }
  const verification = await request("verify_token", "/user/tokens/verify");
  const meta = verification.result;
  const expires = Date.parse(meta?.expires_on);
  if (/^[a-f0-9]{32}$/.test(meta?.id ?? "")) {
    await onProgress({
      stage: "issuer_metadata",
      issuerId: meta.id,
      active: meta.status === "active",
      ...(Number.isFinite(expires)
        ? { expiresAt: new Date(expires).toISOString() }
        : { expiryAvailable: false }),
    });
  }
  check(
    verification.success === true && meta?.status === "active" &&
      /^[a-f0-9]{32}$/.test(meta.id ?? "") && expires > at &&
      expires - at <= 90 * 86400000,
    "capacity_reader_identity_or_expiry_rejected",
  );
  const params = new URLSearchParams({
    since,
    until,
    time_delta: "hour",
    metrics: "workersRequests",
    limit: "10",
  });
  const usage = await request(
    "billing_usage",
    "/accounts/" + CAPACITY_ACCOUNT + "/billing/usage?" + params,
  );
  await onProgress({
    stage: "billing_schema",
    success: usage.success === true,
    resultKind: Array.isArray(usage.result)
      ? "array"
      : usage.result === null
      ? "null"
      : typeof usage.result,
  });
  check(
    usage.success === true && usage.result !== null &&
      typeof usage.result === "object",
    "capacity_billing_schema_rejected",
  );
  const analytics = await request("analytics_query", "/graphql", {
    query:
      `query CapacityReader($accountTag: string!, $since: Time!, $until: Time!) {
      viewer { accounts(filter: {accountTag: $accountTag}) {
        accountTag
        workersInvocationsAdaptive(limit: 1, filter: {datetime_geq: $since, datetime_leq: $until}) {
          sum { requests }
        }
      } }
    }`,
    variables: { accountTag: CAPACITY_ACCOUNT, since, until },
  });
  const account = analytics.data?.viewer?.accounts;
  check(
    Array.isArray(account) && account.length === 1 &&
      account[0].accountTag === CAPACITY_ACCOUNT &&
      Array.isArray(account[0].workersInvocationsAdaptive),
    "capacity_analytics_schema_rejected",
  );
  const scripts = await request(
    "scripts_negative_control",
    "/accounts/" + CAPACITY_ACCOUNT + "/workers/scripts",
    undefined,
    true,
  );
  return {
    status: "billing_and_analytics_reader_verified",
    issuerId: meta.id,
    expiresAt: new Date(expires).toISOString(),
    verifiedAtUTC: until,
    accountId: CAPACITY_ACCOUNT,
    requests: calls,
    responseBytes,
    workerScriptsReadDenied: scripts.denied,
    workerMetadataListingAvailable: scripts.metadataListingAvailable,
    scopeReviewRequired: scripts.scopeReviewRequired,
    providerWrites: false,
    billingResultLayout: Array.isArray(usage.result) ? "array" : "object",
    billingMetricsParsed: false,
    // Availability is not an exact invoice or a complete quota observation.
    allProviderCapacityReady: false,
  };
}
