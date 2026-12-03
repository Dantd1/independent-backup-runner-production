import { requireSafe as check } from "./http.mjs";
import { limitedBody } from "./limited-body.mjs";

const repository = "Dantd1/independent-backup-runner-production";
const workflow = "production-recurring.yml";

// Public workflow metadata cannot prove Actions write or repository isolation.
// Require a recent issuer review separately; never dispatch to test a credential.
export function validateDispatchIssuerReview(review, at = Date.now()) {
  const observed = Date.parse(review?.observedAt);
  const expiry = Date.parse(review?.expiresAt);
  check(
    review?.issuer === "github_fine_grained" &&
      review.owner === "Dantd1" &&
      typeof review.issuerId === "string" && /^\d+$/.test(review.issuerId) &&
      Array.isArray(review.repositories) && review.repositories.length === 1 &&
      review.repositories[0] === repository &&
      Object.keys(review.permissions ?? {}).sort().join(",") ===
        "actions,metadata" &&
      review.permissions.actions === "write" &&
      review.permissions.metadata === "read" &&
      review.accountPermissionsEmpty === true &&
      review.organizationPermissionsEmpty === true &&
      Number.isFinite(observed) && observed <= at && at - observed <= 1800000 &&
      Number.isFinite(expiry) && expiry > at && expiry - at <= 90 * 86400000,
    "dispatch_issuer_review_required",
  );
  return {
    issuerId: review.issuerId,
    expiresAt: new Date(expiry).toISOString(),
  };
}

export async function verifyDispatchTokenReadiness(
  { token, issuerReview },
  { fetcher = fetch, now = Date.now } = {},
) {
  const at = now();
  const reviewed = validateDispatchIssuerReview(issuerReview, at);
  check(
    typeof token === "string" &&
      /^github_pat_[A-Za-z0-9_]{20,240}$/.test(token),
    "dispatch_fine_grained_token_required",
  );
  let requests = 0;
  let issuerExpiry;
  async function read(path) {
    let bytes;
    try {
      const response = await fetcher("https://api.github.com" + path, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: {
          Authorization: "Bearer " + token,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "xfinder-backup-readiness",
        },
      });
      requests++;
      if (response.status !== 200) {
        await response.body?.cancel();
        check(false, "dispatch_readiness_http_rejected");
      }
      const rawExpiry = response.headers.get(
        "GitHub-Authentication-Token-Expiration",
      );
      if (rawExpiry) {
        const expiry = Date.parse(rawExpiry);
        check(
          Number.isFinite(expiry) && expiry > at &&
            expiry - at <= 90 * 86400000 &&
            (!issuerExpiry || issuerExpiry === expiry),
          "dispatch_provider_expiration_rejected",
        );
        issuerExpiry = expiry;
      }
      bytes = await limitedBody(response, 32768);
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch (error) {
      // Transport errors and provider response bodies may contain credentials.
      const codes = new Set([
        "dispatch_readiness_http_rejected",
        "dispatch_provider_expiration_rejected",
      ]);
      check(
        false,
        codes.has(error?.safeCode)
          ? error.safeCode
          : "dispatch_readiness_read_failed",
      );
    } finally {
      bytes?.fill(0);
    }
  }
  const user = await read("/user");
  check(user?.login === "Dantd1", "dispatch_account_rejected");
  const result = await read(
    `/repos/${repository}/actions/workflows/${workflow}`,
  );
  check(
    Number.isSafeInteger(result?.id) && result.id > 0 &&
      result.path === ".github/workflows/" + workflow &&
      result.state === "active",
    "dispatch_workflow_rejected",
  );
  return {
    verified: true,
    observedAt: new Date(at).toISOString(),
    issuerId: reviewed.issuerId,
    repository,
    workflowId: result.id,
    operationalExpiresAt: new Date(Math.min(
      Date.parse(reviewed.expiresAt),
      issuerExpiry ?? Infinity,
    )).toISOString(),
    providerExpiryHeaderPresent: Boolean(issuerExpiry),
    scopeEvidence: "issuer_review_not_public_get",
    requests,
    workflowDispatched: false,
    installationVerified: false,
    independentRecoveryVerified: false,
  };
}
