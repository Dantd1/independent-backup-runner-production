import {
  approvedHistoryComparison,
  approvedHistoryDigest,
  approvedHistoryEvidence,
} from "./native-dump-approved-history.mjs";
import { requireSafe as check } from "./http.mjs";

export const NATIVE_DUMP_DIAGNOSTIC_REASON = "native_dump_deadline";
export const INCREMENTAL_BUDGET_REASON =
  "incremental_execution_budget_rejected";
export const nativeDumpReviewReason = (reason) =>
  [NATIVE_DUMP_DIAGNOSTIC_REASON, INCREMENTAL_BUDGET_REASON].includes(reason);
export const cachedFileSeedCorrection = (scope) =>
  scope.diagnosticRetry?.format ===
    "incremental-cached-file-reseed-correction-v1";
export const incrementalBudgetCorrection = (scope) =>
  cachedFileSeedCorrection(scope) || [
    "incremental-class-allowance-correction-v1",
    "incremental-class-allowance-correction-v2",
  ].includes(scope.diagnosticRetry?.format);
export const INCREMENTAL_BUDGET_FIX_FILES = Object.freeze([
  "shared-capacity-plan.mjs",
  "incremental.mjs",
  "operational.mjs",
  "recurring-run.mjs",
  "incremental-budget-diagnostic.mjs",
  "native-dump-diagnostic-review.mjs",
  "automatic-failure-review.mjs",
  "automatic-review-github-diagnostic.mjs",
  "test/incremental-budget-diagnostic.test.mjs",
  "test/native-dump-diagnostic-review.test.mjs",
].map((name) => "scripts/backup/production-candidate/" + name));
export function incrementalBudgetEvidence(scope) {
  if (cachedFileSeedCorrection(scope)) return cachedFileSeedEvidence(scope);
  const p = scope.diagnosticRetry,
    fields = [
      "format",
      "correctionCommit",
      "correctionPublishedAtUTC",
      "failureRecordedAtUTC",
      "previousClassB",
      "nextClassB",
      "operationRemainingClassB",
      "historicalPackCount",
      "historicalMinimumWithRestoreClassB",
      "nativeDumpBytes",
      "nativeDumpElapsedMs",
      "nativeDumpCompletedAtUTC",
      "evidenceSHA256",
      "automaticAttempts",
      "otherBudgetCriteriaUnconfirmed",
    ];
  if (p?.format === "incremental-class-allowance-correction-v2") {
    fields.push("intermediateCommit");
  }
  const completed = Date.parse(p?.nativeDumpCompletedAtUTC),
    failed = Date.parse(p?.failureRecordedAtUTC),
    published = Date.parse(p?.correctionPublishedAtUTC),
    from = Date.parse(scope.fromUTC);
  check(
    scope.reason === INCREMENTAL_BUDGET_REASON && p &&
      incrementalBudgetCorrection(scope) &&
      Object.keys(p).length === fields.length &&
      Object.keys(p).every((k) => fields.includes(k)) &&
      p.correctionCommit === scope.fixedHead &&
      p.correctionCommit === scope.evidenceCommit &&
      /^[a-f0-9]{40}$/.test(p.correctionCommit ?? "") &&
      p.correctionCommit !== scope.failedHead && p.previousClassB === 128 &&
      (p.format !== "incremental-class-allowance-correction-v2" ||
        /^[a-f0-9]{40}$/.test(p.intermediateCommit ?? "") &&
          p.intermediateCommit !== p.correctionCommit &&
          p.intermediateCommit !== scope.failedHead) &&
      p.nextClassB === 512 && p.operationRemainingClassB === 1024 &&
      p.historicalPackCount === 66 &&
      p.historicalMinimumWithRestoreClassB === 201 &&
      p.nativeDumpBytes === 12241503 && p.nativeDumpElapsedMs === 582650 &&
      /^[a-f0-9]{64}$/.test(p.evidenceSHA256 ?? "") &&
      p.automaticAttempts === 1 && p.otherBudgetCriteriaUnconfirmed === true &&
      [completed, failed, published, from].every(Number.isFinite) &&
      completed > 0 && completed < failed && failed < published &&
      published <= from,
    "incremental_budget_correction_evidence_rejected",
  );
  return structuredClone(p);
}
export function incrementalBudgetComparison(c, scope) {
  const chain = scope.diagnosticRetry?.format ===
        "incremental-class-allowance-correction-v2"
      ? [scope.diagnosticRetry.intermediateCommit, scope.fixedHead]
      : [scope.fixedHead],
    files = c?.files,
    added = [
      "/incremental-budget-diagnostic.mjs",
      "/test/incremental-budget-diagnostic.test.mjs",
    ];
  return c?.status === "ahead" && c.behind_by === 0 &&
    c.ahead_by === chain.length &&
    c.total_commits === chain.length &&
    c.base_commit?.sha === scope.failedHead &&
    c.merge_base_commit?.sha === scope.failedHead &&
    c.commits?.length === chain.length &&
    c.commits.every((commit, i) =>
      commit.sha === chain[i] && commit.parents?.length === 1 &&
      commit.parents[0].sha === (i === 0 ? scope.failedHead : chain[i - 1])
    ) && Array.isArray(files) &&
    files.length ===
      (cachedFileSeedCorrection(scope)
        ? CACHED_FILE_SEED_FIX_FILES
        : INCREMENTAL_BUDGET_FIX_FILES).length &&
    new Set(files.map((f) => f.filename)).size === files.length &&
    files.every((f) =>
      (cachedFileSeedCorrection(scope)
        ? CACHED_FILE_SEED_FIX_FILES
        : INCREMENTAL_BUDGET_FIX_FILES).includes(f.filename) &&
      f.status ===
        (!cachedFileSeedCorrection(scope) &&
            added.some((x) => f.filename.endsWith(x))
          ? "added"
          : "modified")
    );
}
export const CACHED_FILE_SEED_FIX_FILES = Object.freeze([
  "b2.mjs",
  "http.mjs",
  "test/pilot.test.mjs",
  "native-dump-diagnostic-review.mjs",
  "automatic-failure-review.mjs",
  "monthly-budget.mjs",
  "test/december-budget-exception.test.mjs",
  "test/financial-worker-policy.test.mjs",
  "test/automatic-r2-metadata.test.mjs",
  "test/capacity-validation-controller.test.mjs",
  "test/december-capacity-margin.test.mjs",
  "test/financial-capacity-admission.test.mjs",
  "test/financial-e2-integration.test.mjs",
  "test/financial-envelope.test.mjs",
  "test/financial-inventory-capacity.test.mjs",
  "test/native-dump-diagnostic-review.test.mjs",
].map((name) => "scripts/backup/production-candidate/" + name));
export function cachedFileSeedEvidence(scope) {
  const p = scope.diagnosticRetry,
    fields = [
      "format",
      "correctionCommit",
      "correctionPublishedAtUTC",
      "failureRecordedAtUTC",
      "evidenceSHA256",
      "seedReceiptSHA256",
      "oldFileRecords",
      "currentFileRecords",
      "removedStorageObjects",
      "removedR2Objects",
      "addedOrChangedFileRecords",
      "seededFilePacks",
      "reusedFilePacks",
      "totalFilePacks",
      "verifiedCurrentFileRecords",
      "seededCipherBytes",
      "missingFilePacksAfter",
      "allSeedRetentionsVerified",
      "liveFileCatalogMatched",
      "normalCaptureUploadBytes",
      "normalCaptureReadBytes",
      "normalB2ReadBytes",
      "automaticAttempts",
      "preDumpFailureConfirmed",
      "manualCaptureTriggered",
      "sourceFileDownloads",
    ];
  const count = (n) => Number.isSafeInteger(n) && n >= 0,
    failed = Date.parse(p?.failureRecordedAtUTC),
    published = Date.parse(p?.correctionPublishedAtUTC),
    from = Date.parse(scope.fromUTC);
  check(
    scope.reason === INCREMENTAL_BUDGET_REASON && p &&
      cachedFileSeedCorrection(scope) &&
      Object.keys(p).length === fields.length &&
      Object.keys(p).every((k) => fields.includes(k)) &&
      p.correctionCommit === scope.fixedHead &&
      p.correctionCommit === scope.evidenceCommit &&
      /^[a-f0-9]{40}$/.test(p.correctionCommit ?? "") &&
      p.correctionCommit !== scope.failedHead &&
      /^[a-f0-9]{64}$/.test(p.evidenceSHA256 ?? "") &&
      /^[a-f0-9]{64}$/.test(p.seedReceiptSHA256 ?? "") &&
      p.oldFileRecords === 14928 && count(p.currentFileRecords) &&
      p.currentFileRecords > 0 && count(p.removedStorageObjects) &&
      p.removedStorageObjects <= 14712 && count(p.removedR2Objects) &&
      p.removedR2Objects <= 216 &&
      p.currentFileRecords ===
        p.oldFileRecords - p.removedStorageObjects - p.removedR2Objects &&
      p.addedOrChangedFileRecords === 0 && count(p.seededFilePacks) &&
      p.seededFilePacks > 0 && count(p.reusedFilePacks) &&
      count(p.totalFilePacks) && p.totalFilePacks > 0 &&
      p.totalFilePacks <= 65 &&
      p.seededFilePacks + p.reusedFilePacks === p.totalFilePacks &&
      p.verifiedCurrentFileRecords === p.currentFileRecords &&
      count(p.seededCipherBytes) && p.seededCipherBytes > 0 &&
      p.seededCipherBytes <= 512 * 1048576 && p.missingFilePacksAfter === 0 &&
      p.allSeedRetentionsVerified === true &&
      p.liveFileCatalogMatched === true &&
      p.normalCaptureUploadBytes === 67108864 &&
      p.normalCaptureReadBytes === 134217728 &&
      p.normalB2ReadBytes === 914358272 && p.automaticAttempts === 1 &&
      p.preDumpFailureConfirmed === true &&
      p.manualCaptureTriggered === false && p.sourceFileDownloads === 0 &&
      [failed, published, from].every(Number.isFinite) && failed > 0 &&
      failed < published && published <= from,
    "cached_file_seed_correction_evidence_rejected",
  );
  return structuredClone(p);
}
export const NATIVE_DUMP_LATENCY_FIX_FILES = Object.freeze([
  "operational.mjs",
  "test/operational.test.mjs",
  "native-dump-diagnostic-review.mjs",
  "automatic-failure-review.mjs",
  "automatic-review-github-diagnostic.mjs",
  "test/native-dump-diagnostic-review.test.mjs",
  "test/native-dump-latency-bound.test.mjs",
].map((name) => "scripts/backup/production-candidate/" + name));
export const nativeDumpLatencyCorrection = (scope) =>
  scope.diagnosticRetry?.format ===
    "native-dump-metadata-latency-correction-v1";
export function nativeDumpLatencyEvidence(scope) {
  const p = scope.diagnosticRetry;
  const expected = [
    "format",
    "correctionCommit",
    "correctionPublishedAtUTC",
    "failureRecordedAtUTC",
    "previousDeadlineMs",
    "deadlineMs",
    "leaseMs",
    "cleanupReserveMs",
    "metadataCalls",
    "metadataServerTimeUpperMs",
    "firstStdoutAfterMs",
    "failedStdoutBytes",
    "cause",
    "evidenceSHA256",
    "automaticAttempts",
    "timeoutCauseKnown",
  ];
  const failed = Date.parse(p?.failureRecordedAtUTC),
    published = Date.parse(p?.correctionPublishedAtUTC),
    from = Date.parse(scope.fromUTC);
  check(
    scope.reason === NATIVE_DUMP_DIAGNOSTIC_REASON && p &&
      Object.keys(p).length === expected.length &&
      Object.keys(p).every((k) => expected.includes(k)) &&
      nativeDumpLatencyCorrection(scope) &&
      p.correctionCommit === scope.fixedHead &&
      p.correctionCommit === scope.evidenceCommit &&
      /^[a-f0-9]{40}$/.test(p.correctionCommit ?? "") &&
      p.correctionCommit !== scope.failedHead &&
      p.previousDeadlineMs === 600000 && p.deadlineMs === 900000 &&
      p.leaseMs === 1500000 && p.cleanupReserveMs === 120000 &&
      p.deadlineMs + p.cleanupReserveMs < p.leaseMs &&
      p.metadataCalls === 2929 && p.metadataServerTimeUpperMs === 268 &&
      p.firstStdoutAfterMs === 597300 && p.failedStdoutBytes === 3456405 &&
      p.cause === "per_function_metadata_round_trips" &&
      /^[a-f0-9]{64}$/.test(p.evidenceSHA256 ?? "") &&
      p.automaticAttempts === 1 && p.timeoutCauseKnown === true &&
      [failed, published, from].every(Number.isFinite) &&
      failed > 0 && failed < published && published <= from,
    "native_latency_correction_evidence_rejected",
  );
  return structuredClone(p);
}
export function nativeDumpLatencyComparison(comparison, scope) {
  const c = comparison?.commits?.[0], files = comparison?.files;
  return comparison?.status === "ahead" && comparison.behind_by === 0 &&
    comparison.ahead_by === 1 && comparison.total_commits === 1 &&
    comparison.base_commit?.sha === scope.failedHead &&
    comparison.merge_base_commit?.sha === scope.failedHead &&
    comparison.commits?.length === 1 && c.sha === scope.fixedHead &&
    c.parents?.length === 1 && c.parents[0].sha === scope.failedHead &&
    Array.isArray(files) &&
    files.length === NATIVE_DUMP_LATENCY_FIX_FILES.length &&
    new Set(files.map((f) => f.filename)).size === files.length &&
    files.every((f) =>
      NATIVE_DUMP_LATENCY_FIX_FILES.includes(f.filename) &&
      f.status ===
        (f.filename.endsWith("/test/native-dump-latency-bound.test.mjs")
          ? "added"
          : "modified")
    );
}
export const NATIVE_DUMP_TELEMETRY_FILES = Object.freeze([
  "native-dump-telemetry.mjs",
  "native.mjs",
  "database.mjs",
  "operational.mjs",
  "recurring-executor.mjs",
  "recurring-run.mjs",
  "test/native-dump-telemetry.test.mjs",
  "test/native-dump-telemetry-integration.test.mjs",
  "test/native-dump-telemetry-closure.test.mjs",
].map((name) => "scripts/backup/production-candidate/" + name));
export const NATIVE_DUMP_DIAGNOSTIC_REVIEW_FILES = Object.freeze([
  "automatic-failure-review.mjs",
  "native-dump-diagnostic-review.mjs",
  "test/native-dump-diagnostic-review.test.mjs",
].map((name) => "scripts/backup/production-candidate/" + name));
const fields = [
  "format",
  "telemetryCommit",
  "telemetryPublishedAtUTC",
  "failureRecordedAtUTC",
  "deadlineMs",
  "progressIntervalMs",
  "maxEvents",
  "maxEventBytes",
  "automaticAttempts",
  "timeoutCauseKnown",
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

// This is explicitly a diagnostic retry, never evidence that the dump was fixed.
// The scope is an expiring maintenance binding, not untrusted request input.
export function nativeDumpDiagnosticEvidence(scope) {
  if (incrementalBudgetCorrection(scope)) {
    return incrementalBudgetEvidence(scope);
  }
  if (nativeDumpLatencyCorrection(scope)) {
    return nativeDumpLatencyEvidence(scope);
  }
  const p = scope.diagnosticRetry;
  const history = p?.format === "native-dump-instrumented-retry-v2";
  const expectedFields = history ? [...fields, "approvedHistory"] : fields;
  const failed = Date.parse(p?.failureRecordedAtUTC),
    published = Date.parse(p?.telemetryPublishedAtUTC),
    from = Date.parse(scope.fromUTC);
  check(
    scope.reason === NATIVE_DUMP_DIAGNOSTIC_REASON && p &&
      Object.keys(p).length === expectedFields.length &&
      Object.keys(p).every((k) => expectedFields.includes(k)) &&
      (p.format === "native-dump-instrumented-retry-v1" || history) &&
      /^[a-f0-9]{40}$/.test(p.telemetryCommit ?? "") &&
      p.telemetryCommit === scope.evidenceCommit &&
      p.telemetryCommit !== scope.failedHead &&
      p.telemetryCommit !== scope.fixedHead &&
      p.deadlineMs === 600000 && p.progressIntervalMs === 30000 &&
      p.maxEvents === 64 && p.maxEventBytes === 1024 &&
      p.automaticAttempts === 1 && p.timeoutCauseKnown === false &&
      [failed, published, from].every(Number.isFinite) &&
      failed > 0 && failed < published && published <= from,
    "native_diagnostic_evidence_rejected",
  );
  if (history) {
    const proof = approvedHistoryEvidence(scope);
    check(
      proof.telemetryFiles.length === NATIVE_DUMP_TELEMETRY_FILES.length &&
        proof.telemetryFiles.every((f) =>
          NATIVE_DUMP_TELEMETRY_FILES.includes(f.filename) &&
          f.status ===
            (/\/(?:native-dump-telemetry\.mjs|native-dump-telemetry(?:-integration|-closure)?\.test\.mjs)$/
                .test(f.filename)
              ? "added"
              : "modified")
        ),
      "native_approved_history_telemetry_files_rejected",
    );
  }
  return structuredClone(p);
}

export function nativeDumpDiagnosticJobConfirmed(job) {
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
    ) && job.steps.filter((s) => s.conclusion === "failure").length === 1;
}

export function nativeDumpDiagnosticComparison(comparison, scope, part) {
  if (scope.diagnosticRetry?.format === "native-dump-instrumented-retry-v2") {
    return approvedHistoryComparison(comparison, scope, part);
  }
  const telemetry = part === "telemetry";
  if (!telemetry && part !== "review") return false;
  const base = telemetry
    ? scope.failedHead
    : scope.diagnosticRetry.telemetryCommit;
  const head = telemetry
    ? scope.diagnosticRetry.telemetryCommit
    : scope.fixedHead;
  const expected = telemetry
    ? NATIVE_DUMP_TELEMETRY_FILES
    : NATIVE_DUMP_DIAGNOSTIC_REVIEW_FILES;
  const commit = comparison?.commits?.[0], files = comparison?.files;
  return comparison?.status === "ahead" && comparison.behind_by === 0 &&
    comparison.ahead_by === 1 && comparison.total_commits === 1 &&
    comparison.base_commit?.sha === base &&
    comparison.merge_base_commit?.sha === base &&
    comparison.commits?.length === 1 && commit.sha === head &&
    commit.parents?.length === 1 && commit.parents[0].sha === base &&
    Array.isArray(files) && files.length === expected.length &&
    new Set(files.map((f) => f.filename)).size === files.length &&
    files.every((f) =>
      expected.includes(f.filename) &&
      f.status === (telemetry
          ? /\/(?:native-dump-telemetry\.mjs|native-dump-telemetry(?:-integration|-closure)?\.test\.mjs)$/
              .test(f.filename)
            ? "added"
            : "modified"
          : f.filename.endsWith("/automatic-failure-review.mjs")
          ? "modified"
          : "added")
    );
}

function matched(active, operation, last, scope, at) {
  return active?.operationId === scope.operationId &&
    active.phase === "failed" &&
    active.reason === scope.reason &&
    same(active, operation) &&
    operation.projectRef === scope.projectRef &&
    operation.repository === scope.repository &&
    Number.isSafeInteger(operation.sourceRequests) &&
    operation.sourceRequests >= 0 &&
    Number.isSafeInteger(operation.maxSourceRequests) &&
    operation.maxSourceRequests > 0 &&
    operation.maxSourceRequests <= 1024 &&
    operation.sourceRequests <= operation.maxSourceRequests &&
    Number.isSafeInteger(operation.startedAt) && operation.startedAt > 0 &&
    last?.operationId === scope.operationId && last.phase === "failed" &&
    last.reason === scope.reason &&
    Number.isSafeInteger(last.at) &&
    operation.startedAt <= last.at && last.at <= at &&
    last.at === Date.parse(scope.diagnosticRetry.failureRecordedAtUTC);
}
const pendingMatched = (p, scope) =>
  p?.dispatchId === scope.dispatchId && p.operationId === scope.operationId &&
  p.runId === scope.runId && p.phase === "claimed" &&
  Number.isSafeInteger(p.createdAt) && p.createdAt > 0 &&
  Object.keys(p).every((k) =>
    ["dispatchId", "createdAt", "phase", "operationId", "runId"].includes(k)
  );
const retryKey = (scope) =>
  "automatic/native-diagnostic-retry/" + scope.operationId;

export async function nativeDumpDiagnosticStatus(storage, scope, at) {
  const operation = await storage.get("operation/" + scope.operationId),
    active = await storage.get("active-operation"),
    last = await storage.get("last-attempt"),
    pending = await storage.get("automatic/pending");
  const valid = matched(active, operation, last, scope, at);
  return {
    operationId: scope.operationId,
    failedLeaseMatched: valid,
    pendingMatched: pendingMatched(pending, scope),
    sourceRequests: valid ? operation.sourceRequests : null,
    maxSourceRequests: valid ? operation.maxSourceRequests : null,
    diagnosticRetryPreviouslyAuthorized: Boolean(
      await storage.get(retryKey(scope)),
    ),
    timeoutCauseKnown: nativeDumpLatencyCorrection(scope),
    ...(cachedFileSeedCorrection(scope)
      ? {
        cachedFileSeedCorrection: true,
        normalCaptureLimitsChanged: false,
        preDumpFailureConfirmed: true,
      }
      : incrementalBudgetCorrection(scope)
      ? { knownAllowanceMismatch: true, otherBudgetCriteriaUnconfirmed: true }
      : {}),
    providerVerificationRequired: true,
    stateChanged: false,
  };
}

export function nativeDumpDiagnosticReceipt(audit) {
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
    diagnosticRetryOnly: !nativeDumpLatencyCorrection(audit) &&
      !incrementalBudgetCorrection(audit),
    timeoutCauseKnown: nativeDumpLatencyCorrection(audit),
    automaticAttemptsAuthorized: 1,
    ...(cachedFileSeedCorrection(audit)
      ? {
        correctionCommit: audit.diagnosticRetry.correctionCommit,
        cachedFileSeedCorrection: true,
        normalCaptureLimitsChanged: false,
        sourceFileDownloads: 0,
        manualCaptureTriggered: false,
        preDumpFailureConfirmed: true,
        seededFilePacks: audit.diagnosticRetry.seededFilePacks,
        seededCipherBytes: audit.diagnosticRetry.seededCipherBytes,
        seedReceiptSHA256: audit.diagnosticRetry.seedReceiptSHA256,
        evidenceSHA256: audit.diagnosticRetry.evidenceSHA256,
      }
      : incrementalBudgetCorrection(audit)
      ? {
        correctionCommit: audit.diagnosticRetry.correctionCommit,
        knownAllowanceMismatch: true,
        otherBudgetCriteriaUnconfirmed: true,
        previousClassB: 128,
        nextClassB: 512,
        nativeDumpCompleted: true,
        evidenceSHA256: audit.diagnosticRetry.evidenceSHA256,
      }
      : nativeDumpLatencyCorrection(audit)
      ? {
        correctionCommit: audit.diagnosticRetry.correctionCommit,
        cause: audit.diagnosticRetry.cause,
        evidenceSHA256: audit.diagnosticRetry.evidenceSHA256,
        previousDeadlineMs: audit.diagnosticRetry.previousDeadlineMs,
        deadlineMs: audit.diagnosticRetry.deadlineMs,
      }
      : { telemetryCommit: audit.diagnosticRetry.telemetryCommit }),
    ...(audit.diagnosticRetry.format === "native-dump-instrumented-retry-v2"
      ? {
        approvedHistoryConfirmed: audit.provider.approvedHistoryConfirmed,
        approvedHistoryDigest: audit.provider.approvedHistoryDigest,
        approvedHistoryCommitCount:
          audit.diagnosticRetry.approvedHistory.steps.length,
      }
      : {}),
    instrumentedCandidateHead: audit.provider.fixedHead,
    failedOperationPreserved: true,
    budgetReservationsPreserved: true,
    successHealthUnchanged: true,
    monthlyCounterUnchanged: true,
    priorSourceUsagePreserved: true,
    sourceRequests: audit.failedLease.sourceRequests,
    maxSourceRequests: audit.failedLease.maxSourceRequests,
    captureTriggered: false,
    renewalTriggered: false,
  };
}

// Only audit/indexes and the exact pending latch may change. No provider IO,
// finance writer, scheduler or capture callback is available in this transaction.
export async function reviewNativeDumpDiagnostic(
  storage,
  input,
  scope,
  provider,
  { now, assertScope },
) {
  return await storage.transaction(async (tx) => {
    check(same(assertScope(), scope), "native_diagnostic_scope_changed");
    nativeDumpDiagnosticEvidence(scope);
    check(
      input.reviewId === scope.reviewId &&
        ["reconcile", "rollback"].includes(input.action),
      "native_diagnostic_action_rejected",
    );
    const key = "automatic/reconciliation/" + scope.reviewId,
      indexKey = "automatic/reconciliation-by-intent/" + scope.dispatchId,
      oneRetryKey = retryKey(scope),
      prior = await tx.get(key);
    const evidenceMatches = (p) =>
      p?.format === "automatic-native-diagnostic-review-v1" &&
      p.dispatchId === scope.dispatchId &&
      p.operationId === scope.operationId &&
      p.runId === scope.runId && p.reason === scope.reason &&
      p.evidenceCommit === scope.evidenceCommit &&
      p.provider.fixedHead === scope.fixedHead &&
      same(p.diagnosticRetry, scope.diagnosticRetry);
    if (input.action === "reconcile" && prior) {
      check(
        prior.phase === "reviewed" && evidenceMatches(prior) &&
          await tx.get(indexKey) === scope.reviewId &&
          await tx.get(oneRetryKey) === scope.reviewId,
        "native_diagnostic_replay_rejected",
      );
      return {
        status: "automatic_failure_already_reviewed",
        ...nativeDumpDiagnosticReceipt(prior),
      };
    }
    const active = await tx.get("active-operation"),
      operation = await tx.get("operation/" + scope.operationId),
      last = await tx.get("last-attempt"),
      health = await tx.get("success-health");
    check(
      matched(active, operation, last, scope, now()),
      "native_diagnostic_failed_lease_changed",
    );
    check(
      !health || health.operationId !== scope.operationId &&
          Date.parse(health.completedAt) <= last.at,
      "native_diagnostic_new_success_conflict",
    );
    const month = new Date(operation.startedAt).toISOString().slice(0, 7),
      countKey = "automatic/count/" + month,
      renewalCountKey = "automatic-renewal/count/" + month,
      count = await tx.get(countKey),
      pending = await tx.get("automatic/pending"),
      renewalCount = await tx.get(renewalCountKey),
      renewalActive = await tx.get("automatic-renewal/active");
    check(
      Number.isSafeInteger(count) && count > 0 && count <= 62,
      "native_diagnostic_counter_required",
    );
    if (input.action === "rollback") {
      check(
        prior?.phase === "reviewed" && evidenceMatches(prior) && !pending &&
          count === prior.counter && same(renewalCount, prior.renewalCounter) &&
          same(renewalActive, prior.renewalActive) &&
          same(health, prior.successHealth) &&
          same(operation, prior.failedLease) &&
          same(last, prior.failedAttempt) &&
          same(
            await tx.get("automatic/intent/" + scope.dispatchId),
            prior.pending,
          ) &&
          await tx.get(indexKey) === scope.reviewId &&
          await tx.get(oneRetryKey) === scope.reviewId,
        "native_diagnostic_rollback_conflict",
      );
      const audit = {
        ...prior,
        phase: "rolled_back",
        rolledBackAtUTC: new Date(now()).toISOString(),
      };
      await tx.put("automatic/pending", structuredClone(prior.pending));
      await tx.put(key, audit);
      // The one-retry index stays consumed even after rollback.
      return {
        status: "automatic_failure_review_rolled_back",
        ...nativeDumpDiagnosticReceipt(audit),
      };
    }
    check(
      (incrementalBudgetCorrection(scope)
        ? provider?.budgetCorrectionConfirmed === true &&
          provider.correctionCommit === scope.diagnosticRetry.correctionCommit
        : nativeDumpLatencyCorrection(scope)
        ? provider?.deadlineCorrectionConfirmed === true &&
          provider.correctionCommit === scope.diagnosticRetry.correctionCommit
        : provider?.telemetryPublicationConfirmed === true &&
          provider.diagnosticAncestorConfirmed === true &&
          provider.telemetryCommit === scope.diagnosticRetry.telemetryCommit) &&
        provider.fixedHead === scope.fixedHead,
      "native_diagnostic_provider_proof_required",
    );
    if (scope.diagnosticRetry.format === "native-dump-instrumented-retry-v2") {
      check(
        provider.approvedHistoryConfirmed === true &&
          provider.approvedHistoryDigest === approvedHistoryDigest(scope),
        "native_approved_history_provider_proof_required",
      );
    }
    check(
      pendingMatched(pending, scope) &&
        pending.createdAt <= operation.startedAt &&
        same(await tx.get("automatic/intent/" + scope.dispatchId), pending),
      "native_diagnostic_pending_changed",
    );
    check(
      !await tx.get(indexKey) && !await tx.get(oneRetryKey),
      "native_diagnostic_retry_already_authorized",
    );
    const audit = {
      format: "automatic-native-diagnostic-review-v1",
      reviewId: scope.reviewId,
      dispatchId: scope.dispatchId,
      operationId: scope.operationId,
      runId: scope.runId,
      phase: "reviewed",
      reviewedAtUTC: new Date(now()).toISOString(),
      reason: scope.reason,
      evidenceCommit: scope.evidenceCommit,
      diagnosticRetry: structuredClone(scope.diagnosticRetry),
      provider,
      pending: structuredClone(pending),
      counter: count,
      countKey,
      renewalCounter: renewalCount,
      renewalActive,
      successHealth: health,
      failedLease: structuredClone(operation),
      failedAttempt: structuredClone(last),
    };
    await tx.put(key, audit);
    await tx.put(indexKey, scope.reviewId);
    await tx.put(oneRetryKey, scope.reviewId);
    await tx.delete("automatic/pending");
    return {
      status: "automatic_failure_reviewed_retry_not_dispatched",
      ...nativeDumpDiagnosticReceipt(audit),
    };
  });
}
