import { requireSafe as check } from "./http.mjs";

export const DATABASE_CONTEXT_FAILURE = "batch_record_too_large";
export const DATABASE_CONTEXT_REVIEW_FILES = Object.freeze([
  "scripts/backup/production-candidate/automatic-failure-review.mjs",
  "scripts/backup/production-candidate/database-context-failure-review.mjs",
  "scripts/backup/production-candidate/test/database-context-failure-review.test.mjs",
]);
const fields = [
  "format",
  "recordId",
  "dumpProfile",
  "contextStorage",
  "commit",
  "headerLimitBytes",
  "measuredMinimumHeaderBytes",
  "contextLimitBytes",
  "compatibleReaderCodeSHA256",
  "offlineCustodyConfirmed",
  "failedAtUTC",
  "measuredAtUTC",
  "deployedAtUTC",
];
const canonical = (v) =>
  JSON.stringify(
    v,
    (_, x) =>
      x && typeof x === "object" && !Array.isArray(x)
        ? Object.fromEntries(
          Object.entries(x).sort(([a], [b]) => a.localeCompare(b)),
        )
        : x,
  );
const same = (a, b) => canonical(a) === canonical(b);

// Scope comes only from the explicitly installed, expiring maintenance binding.
// The metadata measurement is a lower bound, never a newly restored snapshot.
export function databaseContextFailureEvidence(scope) {
  const p = scope.packagingFix;
  const failed = Date.parse(p?.failedAtUTC),
    measured = Date.parse(p?.measuredAtUTC),
    deployed = Date.parse(p?.deployedAtUTC),
    from = Date.parse(scope.fromUTC);
  check(
    scope.reason === DATABASE_CONTEXT_FAILURE && p &&
      Object.keys(p).length === fields.length &&
      Object.keys(p).every((k) => fields.includes(k)) &&
      p.format === "database-context-separate-review-v1" &&
      p.recordId === "database" && p.dumpProfile === "legacy-v1" &&
      p.contextStorage === "separate-v1" &&
      /^[a-f0-9]{40}$/.test(p.commit ?? "") &&
      p.commit === scope.evidenceCommit && p.commit !== scope.failedHead &&
      p.commit !== scope.fixedHead && p.headerLimitBytes === 1048576 &&
      Number.isSafeInteger(p.measuredMinimumHeaderBytes) &&
      p.measuredMinimumHeaderBytes > p.headerLimitBytes &&
      p.measuredMinimumHeaderBytes <= 16 * 1048576 &&
      p.contextLimitBytes === 16 * 1048576 &&
      /^[a-f0-9]{64}$/.test(p.compatibleReaderCodeSHA256 ?? "") &&
      p.offlineCustodyConfirmed === true &&
      [failed, measured, deployed, from].every(Number.isFinite) &&
      failed > 0 && failed <= measured && measured <= deployed &&
      deployed <= from,
    "database_context_review_evidence_rejected",
  );
  return structuredClone(p);
}

export function databaseContextJobConfirmed(job) {
  const names = [
    "Run npm test",
    "Prepare pinned read-only native client",
    "Prepare protected inputs",
    "Claim one coordinator intent and capture",
    "Remove private inputs and backup clients",
  ];
  const rows = names.map((name) => job.steps?.filter((s) => s.name === name));
  return rows.every((r) => r?.length === 1) &&
    rows.every((r, i) =>
      Number.isSafeInteger(r[0].number) &&
      r[0].conclusion === (i === 3 ? "failure" : "success") &&
      (i === 0 || r[0].number > rows[i - 1][0].number)
    ) &&
    job.steps.filter((s) => s.conclusion === "failure").length === 1;
}

// Only one public, direct-child review commit may follow the deployed fix.
// The fourth GET is public: the Actions token does not gain Contents access.
export function databaseContextComparisonConfirmed(comparison, scope) {
  const files = comparison?.files;
  return comparison?.status === "ahead" && comparison.behind_by === 0 &&
    comparison.ahead_by === 1 && comparison.total_commits === 1 &&
    comparison.base_commit?.sha === scope.packagingFix.commit &&
    comparison.merge_base_commit?.sha === scope.packagingFix.commit &&
    comparison.commits?.length === 1 &&
    comparison.commits[0].sha === scope.fixedHead &&
    Array.isArray(files) &&
    files.length === DATABASE_CONTEXT_REVIEW_FILES.length &&
    new Set(files.map((f) => f.filename)).size === files.length &&
    files.every((f) =>
      DATABASE_CONTEXT_REVIEW_FILES.includes(f.filename) &&
      f.status === (f.filename.endsWith("/automatic-failure-review.mjs")
          ? "modified"
          : "added")
    );
}

function leaseMatched(active, operation, last, scope, at) {
  return active?.operationId === scope.operationId &&
    active.phase === "failed" && active.reason === DATABASE_CONTEXT_FAILURE &&
    operation?.operationId === scope.operationId &&
    operation.phase === "failed" &&
    operation.reason === DATABASE_CONTEXT_FAILURE &&
    operation.projectRef === scope.projectRef &&
    operation.repository === scope.repository &&
    same(active, operation) && Number.isSafeInteger(operation.sourceRequests) &&
    operation.sourceRequests >= 0 &&
    Number.isSafeInteger(operation.maxSourceRequests) &&
    operation.maxSourceRequests > 0 && operation.maxSourceRequests <= 100000 &&
    operation.sourceRequests <= operation.maxSourceRequests &&
    Number.isSafeInteger(operation.startedAt) && operation.startedAt > 0 &&
    last?.operationId === scope.operationId && last.phase === "failed" &&
    last.reason === DATABASE_CONTEXT_FAILURE && Number.isSafeInteger(last.at) &&
    operation.startedAt <= last.at && last.at <= at &&
    last.at === Date.parse(scope.packagingFix.failedAtUTC);
}
const pendingMatched = (p, scope) =>
  p?.dispatchId === scope.dispatchId && p.operationId === scope.operationId &&
  p.runId === scope.runId && p.phase === "claimed" &&
  Number.isSafeInteger(p.createdAt) &&
  Object.keys(p).every((k) =>
    ["dispatchId", "createdAt", "phase", "operationId", "runId"].includes(k)
  );

export async function databaseContextReviewStatus(storage, scope, at) {
  const operation = await storage.get("operation/" + scope.operationId),
    active = await storage.get("active-operation"),
    last = await storage.get("last-attempt"),
    pending = await storage.get("automatic/pending");
  const matched = leaseMatched(active, operation, last, scope, at);
  return {
    operationId: scope.operationId,
    failedLeaseMatched: matched,
    pendingMatched: pendingMatched(pending, scope),
    sourceRequests: matched ? operation.sourceRequests : null,
    maxSourceRequests: matched ? operation.maxSourceRequests : null,
    providerVerificationRequired: true,
    stateChanged: false,
  };
}
export function databaseContextReviewReceipt(audit) {
  return {
    reviewId: audit.reviewId,
    dispatchId: audit.dispatchId,
    operationId: audit.operationId,
    runId: audit.runId,
    phase: audit.phase,
    reviewedAtUTC: audit.reviewedAtUTC,
    ...(audit.rolledBackAtUTC
      ? { rolledBackAtUTC: audit.rolledBackAtUTC }
      : {}),
    failedOperationPreserved: true,
    budgetReservationsPreserved: true,
    successHealthUnchanged: true,
    monthlyCounterUnchanged: true,
    priorSourceUsagePreserved: true,
    sourceRequests: audit.failedLease.sourceRequests,
    maxSourceRequests: audit.failedLease.maxSourceRequests,
    packagingFixCommit: audit.packagingFix.commit,
    compatibleReaderReviewed: true,
    captureTriggered: false,
    renewalTriggered: false,
  };
}

// The only mutations are the audit/index and the matched pending latch.
// No provider IO, ledger writer, dispatch, renewal or capture port is available.
export async function reviewDatabaseContextFailure(
  storage,
  input,
  scope,
  provider,
  {
    now,
    assertScope,
  },
) {
  return await storage.transaction(async (tx) => {
    assertScope();
    databaseContextFailureEvidence(scope);
    const key = "automatic/reconciliation/" + input.reviewId;
    const prior = await tx.get(key);
    const evidenceMatches = (p) =>
      p?.format === "automatic-database-context-review-v1" &&
      p.dispatchId === scope.dispatchId &&
      p.operationId === scope.operationId &&
      p.runId === scope.runId && p.reason === scope.reason &&
      p.evidenceCommit === scope.evidenceCommit &&
      p.provider.fixedHead === scope.fixedHead &&
      same(p.packagingFix, scope.packagingFix);
    if (input.action === "reconcile" && prior) {
      check(
        prior.phase === "reviewed" && evidenceMatches(prior),
        "database_context_review_replay_rejected",
      );
      return {
        status: "automatic_failure_already_reviewed",
        ...databaseContextReviewReceipt(prior),
      };
    }
    const active = await tx.get("active-operation"),
      operation = await tx.get("operation/" + scope.operationId),
      last = await tx.get("last-attempt"),
      health = await tx.get("success-health");
    check(
      leaseMatched(active, operation, last, scope, now()),
      "database_context_review_failed_lease_changed",
    );
    check(
      !health || health.operationId !== scope.operationId &&
          Date.parse(health.completedAt) <= last.at,
      "database_context_review_new_success_conflict",
    );
    const countKey = "automatic/count/" +
        new Date(operation.startedAt).toISOString().slice(0, 7),
      count = await tx.get(countKey),
      pending = await tx.get("automatic/pending");
    check(
      Number.isSafeInteger(count) && count > 0 && count <= 62,
      "database_context_review_counter_required",
    );
    if (input.action === "rollback") {
      check(
        prior?.phase === "reviewed" && evidenceMatches(prior) && !pending &&
          count === prior.counter && same(health, prior.successHealth) &&
          same(operation, prior.failedLease) &&
          same(last, prior.failedAttempt) &&
          same(
            await tx.get("automatic/intent/" + scope.dispatchId),
            prior.pending,
          ) &&
          await tx.get(
              "automatic/reconciliation-by-intent/" + scope.dispatchId,
            ) === scope.reviewId,
        "database_context_review_rollback_conflict",
      );
      const audit = {
        ...prior,
        phase: "rolled_back",
        rolledBackAtUTC: new Date(now()).toISOString(),
      };
      await tx.put("automatic/pending", structuredClone(prior.pending));
      await tx.put(key, audit);
      return {
        status: "automatic_failure_review_rolled_back",
        ...databaseContextReviewReceipt(audit),
      };
    }
    check(
      provider?.packagingAncestorConfirmed === true &&
        provider.packagingFixCommit === scope.packagingFix.commit &&
        provider.fixedHead === scope.fixedHead,
      "database_context_review_provider_proof_required",
    );
    check(
      pendingMatched(pending, scope) &&
        pending.createdAt <= operation.startedAt &&
        same(await tx.get("automatic/intent/" + scope.dispatchId), pending),
      "database_context_review_pending_changed",
    );
    const indexKey = "automatic/reconciliation-by-intent/" + scope.dispatchId,
      previousId = await tx.get(indexKey);
    if (previousId) {
      check(
        (await tx.get("automatic/reconciliation/" + previousId))?.phase ===
          "rolled_back",
        "database_context_review_intent_already_reviewed",
      );
    }
    const audit = {
      format: "automatic-database-context-review-v1",
      reviewId: scope.reviewId,
      dispatchId: scope.dispatchId,
      operationId: scope.operationId,
      runId: scope.runId,
      phase: "reviewed",
      reviewedAtUTC: new Date(now()).toISOString(),
      reason: scope.reason,
      evidenceCommit: scope.evidenceCommit,
      packagingFix: structuredClone(scope.packagingFix),
      provider,
      pending: structuredClone(pending),
      counter: count,
      countKey,
      successHealth: health,
      failedLease: structuredClone(operation),
      failedAttempt: structuredClone(last),
      ...(previousId ? { previousReviewId: previousId } : {}),
    };
    await tx.put(key, audit);
    await tx.put(indexKey, scope.reviewId);
    await tx.delete("automatic/pending");
    return {
      status: "automatic_failure_reviewed_retry_not_dispatched",
      ...databaseContextReviewReceipt(audit),
    };
  });
}
