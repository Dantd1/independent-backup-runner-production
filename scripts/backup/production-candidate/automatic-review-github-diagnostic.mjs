// Fixed metadata only. Never copy URLs, credentials, headers or provider bodies.
const stages = {
  failed_run: [1, "dedicated_token"],
  failed_run_jobs: [2, "dedicated_token"],
  automation_ref: [3, "dedicated_token"],
  database_context_compare: [4, "public_unauthenticated"],
  telemetry_compare: [4, "public_unauthenticated"],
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

export function safeReviewGithubDiagnostic(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const spec = Object.hasOwn(stages, value.stage)
    ? stages[value.stage]
    : undefined;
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

export function reviewGithubFailureReply(error) {
  const diagnostic = safeReviewGithubDiagnostic(error?.githubReadDiagnostic);
  if (
    !diagnostic ||
    error.safeCode !==
      (diagnostic.kind === "transport_failed"
        ? "automatic_review_github_transport_failed"
        : "automatic_review_github_read_refused")
  ) return undefined;
  return {
    status: GITHUB_REVIEW_BLOCKED,
    code: error.safeCode,
    githubReadDiagnostic: diagnostic,
  };
}
