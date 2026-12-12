// Fixed metadata only. Never copy URLs, credentials, headers or provider bodies.
const stages = {
  failed_run: [1, "dedicated_token"],
  failed_run_jobs: [2, "dedicated_token"],
  automation_ref: [3, "dedicated_token"],
  database_context_compare: [4, "public_unauthenticated"],
  telemetry_compare: [4, "public_unauthenticated"],
  deadline_correction_compare: [4, "public_unauthenticated"],
  budget_correction_compare: [4, "public_unauthenticated"],
  budget_correction_compare_authenticated: [4, "dedicated_token"],
  review_compare: [5, "public_unauthenticated"],
};
const kinds = ["http_refused", "redirect_refused", "transport_failed"];
const keys = [
  "version",
  "method",
  "stage",
  "ordinal",
  "credentialMode",
  "http",
  "kind",
];
export const GITHUB_REVIEW_BLOCKED = "automatic_review_provider_read_blocked";
const bodyKeys = [
  ...keys,
  "bodyLimitBytes",
  "aggregateLimitBytes",
  "aggregateBytesBefore",
  "bodyBytesLowerBound",
  "bodyComplete",
];
const bodyKinds = [
  "body_limit",
  "body_deadline",
  "body_missing",
  "body_transport_failed",
  "aggregate_limit",
  "json_invalid",
];
const failureCode = (d) =>
  d.version === 2
    ? "automatic_review_github_" + d.kind
    : d.kind === "transport_failed"
    ? "automatic_review_github_transport_failed"
    : "automatic_review_github_read_refused";
export const GITHUB_REVIEW_FAILURE_CODES = Object.freeze([
  "automatic_review_github_transport_failed",
  "automatic_review_github_read_refused",
  ...bodyKinds.map((k) => "automatic_review_github_" + k),
]);

export function safeReviewGithubDiagnostic(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const spec = Object.hasOwn(stages, value.stage)
    ? stages[value.stage]
    : undefined;
  if (value.version === 2) {
    const integer = (n) => Number.isSafeInteger(n) && n >= 0;
    if (
      !spec || Object.keys(value).length !== bodyKeys.length ||
      !Object.keys(value).every((k) => bodyKeys.includes(k)) ||
      value.method !== "GET" || value.ordinal !== spec[0] ||
      value.credentialMode !== spec[1] || !bodyKinds.includes(value.kind) ||
      !Number.isInteger(value.http) || value.http < 200 || value.http > 299 ||
      ![131072, 2097152].includes(value.bodyLimitBytes) ||
      ![262144, 4194304].includes(value.aggregateLimitBytes) ||
      value.bodyLimitBytes === 2097152 &&
        (!["telemetry_compare", "review_compare"].includes(value.stage) ||
          value.aggregateLimitBytes !== 4194304) ||
      !integer(value.aggregateBytesBefore) ||
      value.aggregateBytesBefore > value.aggregateLimitBytes ||
      !integer(value.bodyBytesLowerBound) ||
      value.bodyBytesLowerBound > value.bodyLimitBytes + 1 ||
      typeof value.bodyComplete !== "boolean"
    ) return undefined;
    if (
      value.kind === "body_limit"
        ? value.bodyComplete ||
          value.bodyBytesLowerBound !== value.bodyLimitBytes + 1
        : ["aggregate_limit", "json_invalid"].includes(value.kind)
        ? !value.bodyComplete ||
          value.bodyBytesLowerBound > value.bodyLimitBytes
        : value.bodyComplete || value.bodyBytesLowerBound !== 0
    ) return undefined;
    if (
      value.kind === "aggregate_limit" &&
      value.aggregateBytesBefore + value.bodyBytesLowerBound <=
        value.aggregateLimitBytes
    ) return undefined;
    return Object.fromEntries(bodyKeys.map((k) => [k, value[k]]));
  }
  if (
    !spec || Object.keys(value).length !== keys.length ||
    !Object.keys(value).every((k) => keys.includes(k)) ||
    value.version !== 1 || value.method !== "GET" ||
    value.ordinal !== spec[0] ||
    value.credentialMode !== spec[1] || !kinds.includes(value.kind) ||
    (value.kind === "transport_failed"
      ? value.http !== null
      : !Number.isInteger(value.http) || value.http < 100 ||
        value.http > 599) ||
    value.kind === "http_refused" && value.http >= 200 && value.http < 300
  ) return undefined;
  return Object.fromEntries(keys.map((k) => [k, value[k]]));
}

export function reviewGithubFailure(stage, ordinal, publicRead, http, kind) {
  const diagnostic = safeReviewGithubDiagnostic({
    version: 1,
    method: "GET",
    stage,
    ordinal,
    credentialMode: publicRead ? "public_unauthenticated" : "dedicated_token",
    http,
    kind,
  });
  if (!diagnostic) {
    return Object.assign(Error("automatic_review_github_diagnostic_invalid"), {
      safeCode: "automatic_review_github_diagnostic_invalid",
    });
  }
  const code = kind === "transport_failed"
    ? "automatic_review_github_transport_failed"
    : "automatic_review_github_read_refused";
  return Object.assign(Error(code), {
    safeCode: code,
    githubReadDiagnostic: diagnostic,
  });
}

export function reviewGithubBodyFailure(
  { stage, ordinal, publicRead, http, kind, ...sizes },
) {
  const diagnostic = safeReviewGithubDiagnostic({
    version: 2,
    method: "GET",
    stage,
    ordinal,
    credentialMode: publicRead ? "public_unauthenticated" : "dedicated_token",
    http,
    kind,
    ...sizes,
  });
  const code = diagnostic
    ? failureCode(diagnostic)
    : "automatic_review_github_diagnostic_invalid";
  return Object.assign(Error(code), {
    safeCode: code,
    ...(diagnostic ? { githubReadDiagnostic: diagnostic } : {}),
  });
}

export function reviewGithubFailureReply(error) {
  const diagnostic = safeReviewGithubDiagnostic(error?.githubReadDiagnostic);
  if (
    !diagnostic ||
    error.safeCode !== failureCode(diagnostic)
  ) return undefined;
  return {
    status: GITHUB_REVIEW_BLOCKED,
    code: error.safeCode,
    githubReadDiagnostic: diagnostic,
  };
}
