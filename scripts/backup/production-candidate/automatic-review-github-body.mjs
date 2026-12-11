import { limitedBody } from "./limited-body.mjs";
import { requireSafe as check } from "./http.mjs";
import { reviewGithubBodyFailure } from "./automatic-review-github-diagnostic.mjs";

export function reviewGithubBodyPolicy(scope, stage) {
  const history = scope?.reason === "native_dump_deadline" &&
    scope.diagnosticRetry?.format === "native-dump-instrumented-retry-v2";
  return {
    bodyLimitBytes:
      history && ["telemetry_compare", "review_compare"].includes(stage)
        ? 2 * 1048576
        : 131072,
    aggregateLimitBytes: history ? 4 * 1048576 : 262144,
  };
}

// Drop unused patches/prose after bounded parsing. Preserve every row and all
// evidence fields, especially rename markers, parent lists and complete trees.
function comparisonMetadata(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const commit = (c) =>
    !c || typeof c !== "object" ? c : {
      sha: c.sha,
      parents: Array.isArray(c.parents)
        ? c.parents.map((p) => ({ sha: p?.sha }))
        : c.parents,
      commit: { tree: { sha: c.commit?.tree?.sha } },
    };
  return {
    status: value.status,
    behind_by: value.behind_by,
    ahead_by: value.ahead_by,
    total_commits: value.total_commits,
    base_commit: commit(value.base_commit),
    merge_base_commit: commit(value.merge_base_commit),
    commits: Array.isArray(value.commits)
      ? value.commits.map(commit)
      : value.commits,
    files: Array.isArray(value.files)
      ? value.files.map((f) =>
        !f || typeof f !== "object" ? f : ({
          filename: f.filename,
          status: f.status,
          sha: f.sha,
          ...(Object.hasOwn(f, "previous_filename")
            ? { previous_filename: f.previous_filename }
            : {}),
        })
      )
      : value.files,
  };
}

export async function readReviewGithubJSON(response, {
  scope,
  stage,
  ordinal,
  publicRead,
  receivedBytes = 0,
  timeoutMs = 15000,
}) {
  const policy = reviewGithubBodyPolicy(scope, stage);
  check(
    Number.isSafeInteger(receivedBytes) && receivedBytes >= 0 &&
      receivedBytes <= policy.aggregateLimitBytes &&
      Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 15000,
    "automatic_review_body_budget_invalid",
  );
  const fail = (kind, bodyBytesLowerBound, bodyComplete) =>
    reviewGithubBodyFailure({
      stage,
      ordinal,
      publicRead,
      http: response.status,
      kind,
      ...policy,
      aggregateBytesBefore: receivedBytes,
      bodyBytesLowerBound,
      bodyComplete,
    });
  let bytes;
  try {
    bytes = await limitedBody(response, policy.bodyLimitBytes, timeoutMs);
  } catch (e) {
    const kind = e?.safeCode === "bounded_body_limit"
      ? "body_limit"
      : e?.safeCode === "bounded_body_deadline"
      ? "body_deadline"
      : e?.safeCode === "bounded_body_required"
      ? "body_missing"
      : "body_transport_failed";
    throw fail(
      kind,
      kind === "body_limit" ? policy.bodyLimitBytes + 1 : 0,
      false,
    );
  }
  try {
    if (receivedBytes + bytes.length > policy.aggregateLimitBytes) {
      throw fail("aggregate_limit", bytes.length, true);
    }
    let value;
    try {
      value = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw fail("json_invalid", bytes.length, true);
    }
    return {
      value: ["telemetry_compare", "review_compare", "database_context_compare"]
          .includes(stage)
        ? comparisonMetadata(value)
        : value,
      receivedBytes: receivedBytes + bytes.length,
    };
  } finally {
    bytes.fill(0);
  }
}
