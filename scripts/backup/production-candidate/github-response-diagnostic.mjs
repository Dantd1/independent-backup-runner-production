const count = (v, max = 1e12) =>
  Number.isSafeInteger(v) && v >= 0 && v <= max ? v : null;
const numericHeader = (headers, key, max) => {
  const v = headers.get(key);
  return typeof v === "string" && /^\d{1,13}$/.test(v)
    ? count(Number(v), max)
    : null;
};
// Never accepts URLs, response bodies, token values or arbitrary header strings.
export function safeGitHubResponseDiagnostic(v) {
  if (
    !v || !["staging", "production"].includes(v.environment) ||
    !["repository", "workflow_directory"].includes(v.endpoint) ||
    !Number.isInteger(v.ordinal) || v.ordinal < 1 || v.ordinal > 4 ||
    typeof v.authenticated !== "boolean" ||
    !Number.isInteger(v.httpStatus) || v.httpStatus < 100 || v.httpStatus > 599
  ) return undefined;
  const rateLimitRemaining = count(v.rateLimitRemaining);
  const retryAfterSeconds = count(v.retryAfterSeconds, 86400);
  return {
    environment: v.environment,
    endpoint: v.endpoint,
    ordinal: v.ordinal,
    authenticated: v.authenticated,
    httpStatus: v.httpStatus,
    rateLimitLimit: count(v.rateLimitLimit),
    rateLimitRemaining,
    rateLimitResetEpochSeconds: count(v.rateLimitResetEpochSeconds),
    retryAfterSeconds,
    classification:
      [403, 429].includes(v.httpStatus) && rateLimitRemaining === 0
        ? "primary_rate_limit"
        : retryAfterSeconds !== null
        ? "retry_after_present"
        : "unclassified_http_refusal",
  };
}
export function captureGitHubResponseDiagnostic(response, context) {
  return safeGitHubResponseDiagnostic({
    ...context,
    httpStatus: response.status,
    rateLimitLimit: numericHeader(response.headers, "x-ratelimit-limit"),
    rateLimitRemaining: numericHeader(
      response.headers,
      "x-ratelimit-remaining",
    ),
    rateLimitResetEpochSeconds: numericHeader(
      response.headers,
      "x-ratelimit-reset",
    ),
    retryAfterSeconds: numericHeader(response.headers, "retry-after", 86400),
  });
}
