import { readReviewScope } from "./automatic-review-scope-transport.mjs";
import { CATALOG_FAILURE, validateCatalogReview, catalogLeaseConfirmed } from "./catalog-failure-review.mjs";
import { approvedHistoryDigest } from "./native-dump-approved-history.mjs";
import { requireSafe as check } from "./http.mjs";
import { readReviewGithubJSON } from "./automatic-review-github-body.mjs";
import { reviewGithubFailure } from "./automatic-review-github-diagnostic.mjs";
import { nativeProfileFailureEvidence } from "./native-profile-failure-evidence.mjs";
import {
  incrementalBudgetComparison,
  incrementalBudgetCorrection,
  NATIVE_DUMP_DIAGNOSTIC_REASON,
  nativeDumpDiagnosticComparison,
  nativeDumpDiagnosticEvidence,
  nativeDumpDiagnosticJobConfirmed,
  nativeDumpDiagnosticReceipt,
  nativeDumpDiagnosticStatus,
  nativeDumpLatencyComparison,
  nativeDumpLatencyCorrection,
  nativeDumpReviewReason,
  reviewNativeDumpDiagnostic,
} from "./native-dump-diagnostic-review.mjs";
import {
  DATABASE_CONTEXT_FAILURE,
  databaseContextComparisonConfirmed,
  databaseContextFailureEvidence,
  databaseContextJobConfirmed,
  databaseContextReviewReceipt,
  databaseContextReviewStatus,
  reviewDatabaseContextFailure,
} from "./database-context-failure-review.mjs";
import {
  isPreclaimCIReason,
  preclaimCIJobConfirmed,
  preclaimCIReceipt,
  preclaimCIStatus,
  reviewPreclaimCI,
} from "./preclaim-ci-failure-review.mjs";

const uuid = (s) =>
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s ?? "");
const sha = (s) => /^[a-f0-9]{40}$/.test(s ?? "");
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
const fields = [
  "version",
  "reviewId",
  "dispatchId",
  "operationId",
  "runId",
  "jobId",
  "workflowId",
  "repository",
  "projectRef",
  "failedHead",
  "fixedHead",
  "reason",
  "fromUTC",
  "untilUTC",
  "evidenceCommit",
];

export function automaticFailureReviewScope(env, at = Date.now()) {
  check(
    env.AUTOMATIC_FAILURE_REVIEW_ENABLED === "true",
    "automatic_review_disabled",
  );
  const scope = readReviewScope(env);
  const native = scope?.reason === "production_native_capability_drift";
  const context = scope?.reason === DATABASE_CONTEXT_FAILURE;
  const diagnostic = nativeDumpReviewReason(scope?.reason);
  const catalog = scope?.reason === CATALOG_FAILURE;
  const acceptedFields = catalog ? [...fields, "catalogReview"] : native
    ? [...fields, "configurationFix"]
    : context
    ? [...fields, "packagingFix"]
    : diagnostic
    ? [...fields, "diagnosticRetry"]
    : fields;
  check(
    scope && Object.keys(scope).length === acceptedFields.length &&
      Object.keys(scope).every((k) => acceptedFields.includes(k)) &&
      scope.version === 1 &&
      uuid(scope.reviewId) && uuid(scope.dispatchId) &&
      /^\d{1,20}$/.test(scope.runId) && /^\d{1,20}$/.test(scope.jobId) &&
      /^\d{1,20}$/.test(scope.workflowId) &&
      scope.operationId === "gha-" + scope.runId + "-1-capture" &&
      scope.repository === env.BACKUP_REPOSITORY &&
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(scope.repository) &&
      scope.projectRef === env.PROJECT_REF &&
      /^[a-z]{20}$/.test(scope.projectRef) &&
      sha(scope.failedHead) && sha(scope.fixedHead) &&
      scope.failedHead !== scope.fixedHead && sha(scope.evidenceCommit) &&
      (scope.reason === "account_partition_policy_required" || native || catalog ||
        context || diagnostic ||
        isPreclaimCIReason(scope.reason)),
    "automatic_review_scope_rejected",
  );
  const from = Date.parse(scope.fromUTC), until = Date.parse(scope.untilUTC);
  check(
    Number.isFinite(from) && Number.isFinite(until) && from <= at &&
      at < until &&
      until - from > 0 && until - from <= 25 * 60000,
    "automatic_review_window_expired",
  );
  if (native) nativeProfileFailureEvidence(scope);
  if (catalog) {
    validateCatalogReview(scope);
    check(env.CAPACITY_VALIDATION_ENABLED === "false", "catalog_review_requires_closed_capacity");
  }
  if (diagnostic) {
    nativeDumpDiagnosticEvidence(scope);
    check(
      env.CAPACITY_VALIDATION_ENABLED === "false",
      "native_diagnostic_requires_closed_capacity",
    );
  }
  if (context) {
    databaseContextFailureEvidence(scope);
    check(
      env.CAPACITY_VALIDATION_ENABLED === "false",
      "database_context_review_requires_closed_capacity",
    );
  }
  check(
    [
      "CAPTURE_ENABLED",
      "AUTOMATIC_DISPATCH_ENABLED",
      "AUTOMATIC_CAPACITY_RENEWAL_ENABLED",
    ]
      .every((k) => env[k] === "false"),
    "automatic_review_requires_closed_dispatch",
  );
  return scope;
}

export function automaticFailureReviewStatus(env, at = Date.now()) {
  try {
    const s = automaticFailureReviewScope(env, at);
    return { enabled: true, reviewId: s.reviewId, untilUTC: s.untilUTC };
  } catch {
    return { enabled: false };
  }
}

function receipt(audit) {
  if (audit.format === "automatic-native-diagnostic-review-v1") {
    return nativeDumpDiagnosticReceipt(audit);
  }
  if (audit.format === "automatic-database-context-review-v1") {
    return databaseContextReviewReceipt(audit);
  }
  if (audit.format === "automatic-preclaim-ci-review-v1") {
    return preclaimCIReceipt(audit);
  }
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
    captureTriggered: false,
    ...(audit.catalogReview ? {catalogDiagnosticRetryReviewed: true, maximumAdditionalAutomaticAttempts: 1} : {}),
    ...(audit.configurationFix
      ? {
        nativeConfigurationReductionReviewed: true,
        configurationUpdatedAtUTC: audit.configurationFix.updatedAtUTC,
        secretContentsReadBack: false,
      }
      : {}),
  };
}

export function createAutomaticFailureReview(
  storage,
  env,
  { fetcher = fetch, now = Date.now } = {},
) {
  async function github(scope, diagnosticReads) {
    check(
      typeof env.GITHUB_DISPATCH_TOKEN === "string" &&
        env.GITHUB_DISPATCH_TOKEN.length >= 16 &&
        Date.parse(env.GITHUB_DISPATCH_EXPIRES_AT) > now(),
      "automatic_review_github_identity_unavailable",
    );
    let requests = 0, receivedBytes = 0;
    async function get(suffix, stage, publicRead = false) {
      check(
        ++requests <=
          (nativeDumpReviewReason(scope.reason)
            ? 5
            : scope.reason === DATABASE_CONTEXT_FAILURE
            ? 4
            : 3),
        "automatic_review_github_limit",
      );
      let r;
      try {
        r = await fetcher(
          "https://api.github.com/repos/" + scope.repository + "/" + suffix,
          {
            method: "GET",
            redirect: "manual",
            signal: AbortSignal.timeout(15000),
            headers: {
              ...(publicRead
                ? {}
                : { Authorization: "Bearer " + env.GITHUB_DISPATCH_TOKEN }),
              Accept: "application/vnd.github+json",
              "User-Agent": "xfinder-backup-review",
              "X-GitHub-Api-Version": "2022-11-28",
            },
          },
        );
      } catch {
        throw reviewGithubFailure(
          stage,
          requests,
          publicRead,
          null,
          "transport_failed",
        );
      }
      if (!r.ok || r.redirected) {
        // Discard the body without parsing prose, Location or rate-limit headers.
        await r.body?.cancel().catch(() => {});
        throw reviewGithubFailure(
          stage,
          requests,
          publicRead,
          r.status,
          r.redirected ? "redirect_refused" : "http_refused",
        );
      }
      diagnosticReads?.push({
        method: "GET",
        stage,
        ordinal: requests,
        credentialMode: publicRead
          ? "public_unauthenticated"
          : "dedicated_token",
        http: r.status,
      });
      const parsed = await readReviewGithubJSON(r, {
        scope,
        stage,
        ordinal: requests,
        publicRead,
        receivedBytes,
      });
      receivedBytes = parsed.receivedBytes;
      return parsed.value;
    }
    const run = await get("actions/runs/" + scope.runId, "failed_run");
    check(
      String(run.id) === scope.runId && run.run_attempt === 1 &&
        String(run.workflow_id) === scope.workflowId &&
        run.head_branch === "automation" &&
        run.head_sha === scope.failedHead &&
        run.event === "workflow_dispatch" &&
        run.status === "completed" && run.conclusion === "failure" &&
        run.display_title === "Production E2 " + scope.dispatchId &&
        run.repository?.full_name === scope.repository &&
        Date.parse(run.updated_at) <= now(),
      "automatic_review_failed_run_unconfirmed",
    );
    if (scope.reason === "production_native_capability_drift") {
      check(
        Date.parse(run.updated_at) <=
          Date.parse(scope.configurationFix.updatedAtUTC),
        "automatic_review_configuration_predates_failure",
      );
    }
    const jobs = await get(
      "actions/runs/" + scope.runId + "/jobs?filter=latest&per_page=5",
      "failed_run_jobs",
    );
    const job = jobs.jobs?.[0];
    check(
      jobs.total_count === 1 && jobs.jobs.length === 1 &&
        String(job.id) === scope.jobId && job.name === "capture" &&
        job.status === "completed" && job.conclusion === "failure" &&
        job.steps?.filter((s) => s.conclusion === "failure").length === 1 &&
        (isPreclaimCIReason(scope.reason)
          ? preclaimCIJobConfirmed(job, scope.reason)
          : [DATABASE_CONTEXT_FAILURE, CATALOG_FAILURE].includes(scope.reason)
          ? databaseContextJobConfirmed(job)
          : nativeDumpReviewReason(scope.reason)
          ? nativeDumpDiagnosticJobConfirmed(job)
          : job.steps.some((s) =>
            s.name === "Claim one coordinator intent and capture" &&
            s.conclusion === "failure"
          )) &&
        job.steps.some((s) =>
          s.name === "Remove private inputs and backup clients" &&
          s.conclusion === "success"
        ),
      "automatic_review_job_cleanup_unconfirmed",
    );
    const ref = await get("git/ref/heads/automation", "automation_ref");
    check(
      ref.object?.sha === scope.fixedHead,
      "automatic_review_fixed_head_drift",
    );
    if (scope.reason === DATABASE_CONTEXT_FAILURE) {
      check(
        Date.parse(run.updated_at) <=
          Date.parse(scope.packagingFix.deployedAtUTC),
        "database_context_review_fix_predates_failure",
      );
      const comparison = await get(
        "compare/" + scope.packagingFix.commit + "..." + scope.fixedHead +
          "?per_page=1",
        "database_context_compare",
        true,
      );
      check(
        databaseContextComparisonConfirmed(comparison, scope),
        "database_context_review_ancestry_or_delta_rejected",
      );
    }
    if (incrementalBudgetCorrection(scope)) {
      check(
        Date.parse(run.updated_at) >=
            Date.parse(scope.diagnosticRetry.failureRecordedAtUTC) &&
          Date.parse(run.updated_at) <=
            Date.parse(scope.diagnosticRetry.correctionPublishedAtUTC),
        "incremental_budget_correction_predates_failure",
      );
      const authenticated = scope.diagnosticRetry.format !==
        "incremental-class-allowance-correction-v1";
      const twoCommits = scope.diagnosticRetry.format ===
        "incremental-class-allowance-correction-v2";
      const correction = await get(
        "compare/" + scope.failedHead + "..." + scope.fixedHead +
          (twoCommits ? "?per_page=2" : "?per_page=1"),
        authenticated
          ? "budget_correction_compare_authenticated"
          : "budget_correction_compare",
        !authenticated,
      );
      check(
        incrementalBudgetComparison(correction, scope),
        "incremental_budget_correction_ancestry_or_delta_rejected",
      );
    } else if (
      nativeDumpReviewReason(scope.reason) && nativeDumpLatencyCorrection(scope)
    ) {
      check(
        Date.parse(run.updated_at) >=
            Date.parse(scope.diagnosticRetry.failureRecordedAtUTC) &&
          Date.parse(run.updated_at) <=
            Date.parse(scope.diagnosticRetry.correctionPublishedAtUTC),
        "native_latency_correction_predates_failure",
      );
      const correction = await get(
        "compare/" + scope.failedHead + "..." + scope.fixedHead + "?per_page=1",
        "deadline_correction_compare",
        true,
      );
      check(
        nativeDumpLatencyComparison(correction, scope),
        "native_latency_correction_ancestry_or_delta_rejected",
      );
    } else if (nativeDumpReviewReason(scope.reason)) {
      check(
        Date.parse(run.updated_at) >=
            Date.parse(scope.diagnosticRetry.failureRecordedAtUTC) &&
          Date.parse(run.updated_at) <=
            Date.parse(scope.diagnosticRetry.telemetryPublishedAtUTC),
        "native_diagnostic_publication_predates_failure",
      );
      const telemetry = await get(
        "compare/" + scope.failedHead + "..." +
          scope.diagnosticRetry.telemetryCommit + "?per_page=1",
        "telemetry_compare",
        true,
      );
      const review = await get(
        "compare/" + scope.diagnosticRetry.telemetryCommit + "..." +
          scope.fixedHead +
          (scope.diagnosticRetry.format === "native-dump-instrumented-retry-v2"
            ? "?per_page=100"
            : "?per_page=1"),
        "review_compare",
        true,
      );
      check(
        nativeDumpDiagnosticComparison(telemetry, scope, "telemetry") &&
          nativeDumpDiagnosticComparison(review, scope, "review"),
        "native_diagnostic_ancestry_or_delta_rejected",
      );
    }
    return {
      requests,
      receivedBytes,
      runCompletedAtUTC: run.updated_at,
      fixedHead: scope.fixedHead,
      ...(incrementalBudgetCorrection(scope)
        ? { budgetCorrectionConfirmed: true, correctionCommit: scope.fixedHead }
        : nativeDumpReviewReason(scope.reason) &&
            nativeDumpLatencyCorrection(scope)
        ? {
          deadlineCorrectionConfirmed: true,
          correctionCommit: scope.fixedHead,
        }
        : nativeDumpReviewReason(scope.reason)
        ? {
          telemetryPublicationConfirmed: true,
          diagnosticAncestorConfirmed: true,
          ...(scope.diagnosticRetry.format ===
              "native-dump-instrumented-retry-v2"
            ? {
              approvedHistoryConfirmed: true,
              approvedHistoryDigest: approvedHistoryDigest(scope),
            }
            : {}),
          telemetryCommit: scope.diagnosticRetry.telemetryCommit,
        }
        : {}),
      ...(scope.reason === DATABASE_CONTEXT_FAILURE
        ? {
          packagingAncestorConfirmed: true,
          packagingFixCommit: scope.packagingFix.commit,
        }
        : {}),
      ...(isPreclaimCIReason(scope.reason)
        ? { preclaimConfirmed: true, runCreatedAtUTC: run.created_at }
        : {}),
    };
  }
  return {
    async execute(input) {
      check(
        input && Object.keys(input).length === 2 && uuid(input.reviewId) &&
          ["status", "reconcile", "rollback", "diagnose"].includes(
            input.action,
          ),
        "automatic_review_input_rejected",
      );
      const diagnosticOnly = env.AUTOMATIC_GITHUB_DIAGNOSTIC_ONLY === "true";
      check(
        !diagnosticOnly || ["status", "diagnose"].includes(input.action),
        "automatic_diagnostic_mutation_forbidden",
      );
      if (
        input.action === "diagnose" ||
        input.action === "status" && diagnosticOnly
      ) {
        const diagnosticEnvironment = () => {
          check(
            diagnosticOnly &&
              [
                "CAPTURE_ENABLED",
                "AUTOMATIC_DISPATCH_ENABLED",
                "AUTOMATIC_CAPACITY_RENEWAL_ENABLED",
                "AUTOMATIC_FAILURE_REVIEW_ENABLED",
                "CAPACITY_VALIDATION_ENABLED",
              ].every((k) => env[k] === "false"),
            "automatic_diagnostic_closed_controls_required",
          );
          return { ...env, AUTOMATIC_FAILURE_REVIEW_ENABLED: "true" };
        };
        // Validation uses the existing bounded scope. No review gate is opened.
        const scope = automaticFailureReviewScope(
          diagnosticEnvironment(),
          now(),
        );
        check(
          scope.reviewId === input.reviewId &&
            nativeDumpReviewReason(scope.reason),
          "automatic_diagnostic_identity_rejected",
        );
        if (input.action === "status") {
          return {
            status: "automatic_github_diagnostic_ready",
            contract: 1,
            reviewId: scope.reviewId,
            untilUTC: scope.untilUTC,
            providerRequests: 0,
            stateChanged: false,
          };
        }
        const reads = [];
        let providerProofPassed = false, criterion = null;
        try {
          await github(scope, reads);
          providerProofPassed = true;
        } catch (error) {
          // Installed GitHub failure serialization remains the sole HTTP-error path.
          if (error.githubReadDiagnostic) throw error;
          const criteria = [
            "automatic_review_github_identity_unavailable",
            "automatic_review_github_limit",
            "automatic_review_github_byte_limit",
            "automatic_review_github_json_required",
            "automatic_review_failed_run_unconfirmed",
            "automatic_review_job_cleanup_unconfirmed",
            "automatic_review_fixed_head_drift",
            "native_diagnostic_publication_predates_failure",
            "native_diagnostic_ancestry_or_delta_rejected",
          ];
          criterion = criteria.includes(error.safeCode)
            ? error.safeCode
            : "automatic_diagnostic_details_suppressed";
        }
        check(
          same(
            scope,
            automaticFailureReviewScope(diagnosticEnvironment(), now()),
          ),
          "automatic_diagnostic_scope_changed",
        );
        // Return unconditionally: never enter a storage transaction or release pending.
        return {
          status: "automatic_github_diagnostic_complete",
          reads,
          providerProofPassed,
          criterion,
          stateChanged: false,
          reviewApplied: false,
          captureTriggered: false,
          renewalTriggered: false,
          retryAuthorized: false,
        };
      }
      const key = "automatic/reconciliation/" + input.reviewId;
      if (input.action === "status") {
        const audit = await storage.get(key);
        if (audit) {
          return {
            status: "automatic_failure_review_observed",
            found: true,
            ...receipt(audit),
          };
        }
        const summary = automaticFailureReviewStatus(env, now());
        let target;
        if (summary.enabled && summary.reviewId === input.reviewId) {
          const s = automaticFailureReviewScope(env, now());
          if (nativeDumpReviewReason(s.reason)) {
            return {
              status: "automatic_failure_review_observed",
              found: false,
              reviewId: input.reviewId,
              target: await nativeDumpDiagnosticStatus(storage, s, now()),
            };
          }
          if (s.reason === DATABASE_CONTEXT_FAILURE) {
            return {
              status: "automatic_failure_review_observed",
              found: false,
              reviewId: input.reviewId,
              target: await databaseContextReviewStatus(storage, s, now()),
            };
          }
          if (isPreclaimCIReason(s.reason)) {
            return {
              status: "automatic_failure_review_observed",
              found: false,
              reviewId: input.reviewId,
              target: await preclaimCIStatus(storage, s),
            };
          }
          const op = await storage.get("operation/" + s.operationId);
          const active = await storage.get("active-operation");
          const pending = await storage.get("automatic/pending");
          target = {
            operationId: s.operationId,
            failedOperationMatched: op?.phase === "failed" &&
              op.reason === s.reason,
            failedActiveMatched: active?.operationId === s.operationId &&
              active.phase === "failed",
            noSourceRequests: op?.sourceRequests === 0 &&
              active?.sourceRequests === 0,
            pendingMatched: pending?.dispatchId === s.dispatchId &&
              pending.operationId === s.operationId &&
              pending.runId === s.runId,
            providerVerificationRequired: true,
          };
        }
        return {
          status: "automatic_failure_review_observed",
          found: false,
          reviewId: input.reviewId,
          ...(target ? { target } : {}),
        };
      }
      const scope = automaticFailureReviewScope(env, now());
      check(
        scope.reviewId === input.reviewId,
        "automatic_review_identity_rejected",
      );
      const provider = input.action === "reconcile"
        ? await github(scope)
        : undefined;
      if (nativeDumpReviewReason(scope.reason)) {
        return await reviewNativeDumpDiagnostic(
          storage,
          input,
          scope,
          provider,
          {
            now,
            assertScope: () => automaticFailureReviewScope(env, now()),
          },
        );
      }
      if (isPreclaimCIReason(scope.reason)) {
        return await reviewPreclaimCI(storage, input, scope, provider, {
          now,
          assertScope: () => automaticFailureReviewScope(env, now()),
        });
      }
      if (scope.reason === DATABASE_CONTEXT_FAILURE) {
        return await reviewDatabaseContextFailure(
          storage,
          input,
          scope,
          provider,
          {
            now,
            assertScope: () => automaticFailureReviewScope(env, now()),
          },
        );
      }
      // Network reads finish before the transaction. Revalidate the window and
      // every storage predicate inside it; no await of external IO in the atom.
      return storage.transaction(async (tx) => {
        automaticFailureReviewScope(env, now());
        const prior = await tx.get(key);
        if (input.action === "reconcile" && prior) {
          check(
            prior.phase === "reviewed" &&
              prior.dispatchId === scope.dispatchId &&
              prior.operationId === scope.operationId &&
              prior.reason === scope.reason &&
              prior.evidenceCommit === scope.evidenceCommit &&
              same(prior.configurationFix, scope.configurationFix) && same(prior.catalogReview, scope.catalogReview),
            "automatic_review_already_rolled_back",
          );
          return {
            status: "automatic_failure_already_reviewed",
            ...receipt(prior),
          };
        }
        const active = await tx.get("active-operation"),
          operation = await tx.get("operation/" + scope.operationId);
        check(
          active?.operationId === scope.operationId &&
            active.phase === "failed" &&
            active.reason === scope.reason && operation?.phase === "failed" &&
            operation.operationId === scope.operationId &&
            operation.reason === scope.reason &&
            operation.projectRef === scope.projectRef &&
            operation.repository === scope.repository &&
            (scope.reason === CATALOG_FAILURE
              ? catalogLeaseConfirmed(active, operation, scope)
              : active.sourceRequests === 0 && operation.sourceRequests === 0),
          "automatic_review_failed_lease_unconfirmed",
        );
        const last = await tx.get("last-attempt");
        check(
          last?.operationId === scope.operationId && last.phase === "failed" &&
            last.reason === scope.reason && Number.isSafeInteger(last.at) &&
            Number.isSafeInteger(operation.startedAt) &&
            operation.startedAt > 0 &&
            operation.startedAt <= last.at && last.at <= now(),
          "automatic_review_last_attempt_changed",
        );
        if (scope.reason === CATALOG_FAILURE) check(
          Date.parse(scope.catalogReview.sourceChangeUTC) <= last.at &&
          Date.parse(scope.catalogReview.observedAtUTC) > Date.parse(provider?.runCompletedAtUTC ?? prior?.provider?.runCompletedAtUTC),
          "catalog_review_observation_predates_failure");
        const health = await tx.get("success-health");
        check(
          !health ||
            health.operationId !== scope.operationId &&
              Date.parse(health.completedAt) <= last.at,
          "automatic_review_new_success_conflict",
        );
        const month = new Date(operation.startedAt).toISOString().slice(0, 7),
          countKey = "automatic/count/" + month,
          count = await tx.get(countKey);
        check(
          Number.isSafeInteger(count) && count > 0 && count <= 62,
          "automatic_review_counter_required",
        );
        const pending = await tx.get("automatic/pending");
        if (input.action === "rollback") {
          check(
            prior?.phase === "reviewed" &&
              prior.operationId === scope.operationId &&
              prior.dispatchId === scope.dispatchId && !pending &&
              prior.evidenceCommit === scope.evidenceCommit &&
              prior.provider.fixedHead === scope.fixedHead &&
              same(prior.configurationFix, scope.configurationFix) && same(prior.catalogReview, scope.catalogReview) &&
              count === prior.counter && same(health, prior.successHealth),
            "automatic_review_rollback_conflict",
          );
          const audit = {
            ...prior,
            phase: "rolled_back",
            rolledBackAtUTC: new Date(now()).toISOString(),
          };
          await tx.put("automatic/pending", prior.pending);
          await tx.put(key, audit);
          return {
            status: "automatic_failure_review_rolled_back",
            ...receipt(audit),
          };
        }
        check(
          pending?.dispatchId === scope.dispatchId &&
            pending.operationId === scope.operationId &&
            pending.runId === scope.runId && pending.phase === "claimed" &&
            Object.keys(pending).every((k) =>
              ["dispatchId", "createdAt", "phase", "operationId", "runId"]
                .includes(k)
            ) &&
            same(await tx.get("automatic/intent/" + scope.dispatchId), pending),
          "automatic_review_pending_intent_changed",
        );
        const indexKey = "automatic/reconciliation-by-intent/" +
            scope.dispatchId,
          previousId = await tx.get(indexKey);
        if (previousId) {
          check(
            (await tx.get("automatic/reconciliation/" + previousId))?.phase ===
              "rolled_back",
            "automatic_review_intent_already_reviewed",
          );
        }
        const audit = {
          format: "automatic-failure-review-v1",
          reviewId: scope.reviewId,
          dispatchId: scope.dispatchId,
          operationId: scope.operationId,
          runId: scope.runId,
          phase: "reviewed",
          reviewedAtUTC: new Date(now()).toISOString(),
          reason: scope.reason,
          evidenceCommit: scope.evidenceCommit,
          provider,
          ...(scope.catalogReview ? {catalogReview: structuredClone(scope.catalogReview)} : {}),
          ...(scope.configurationFix
            ? { configurationFix: structuredClone(scope.configurationFix) }
            : {}),
          pending,
          counter: count,
          countKey,
          successHealth: health,
          ...(previousId ? { previousReviewId: previousId } : {}),
        };
        // Do not edit operation/active-operation/last-attempt/health, the monthly
        // counter or any ledger/reservation key. Only archive and unlatch intent.
        await tx.put(key, audit);
        await tx.put(indexKey, scope.reviewId);
        await tx.delete("automatic/pending");
        return {
          status: "automatic_failure_reviewed_retry_not_dispatched",
          ...receipt(audit),
        };
      });
    },
  };
}
