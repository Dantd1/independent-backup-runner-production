import { requireSafe as check } from "./http.mjs";

export const PRECLAIM_CI_REASON = "production_ci_tests_failed_before_claim";
export const PRECLAIM_CLIENT_REASON =
  "production_native_client_pull_failed_before_claim";
export const isPreclaimCIReason = (reason) =>
  [PRECLAIM_CI_REASON, PRECLAIM_CLIENT_REASON].includes(reason);
const same = (a, b) =>
  JSON.stringify(
    a,
    (_, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => a.localeCompare(b)),
        )
        : v,
  ) === JSON.stringify(b, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
        Object.entries(v).sort(([a], [b]) => a.localeCompare(b)),
      )
      : v);

export function preclaimCIReceipt(audit) {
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
    claimWasAbsent: true,
    noNewOperationCreated: true,
    failedRunPreserved: true,
    budgetReservationsPreserved: true,
    successHealthUnchanged: true,
    monthlyCounterUnchanged: true,
    captureTriggered: false,
  };
}

export function preclaimCIJobConfirmed(job, reason = PRECLAIM_CI_REASON) {
  const step = (name, conclusion) =>
    job.steps?.filter((s) => s.name === name && s.conclusion === conclusion)
      .length === 1;
  const failed = job.steps?.filter((s) => s.conclusion === "failure");
  const number = (name) => job.steps?.find((s) => s.name === name)?.number;
  if (reason === PRECLAIM_CLIENT_REASON) {
    return failed?.length === 1 &&
      failed[0].name === "Prepare pinned read-only native client" &&
      step("Run npm test", "success") &&
      step("Prepare pinned read-only native client", "failure") &&
      step("Prepare protected inputs", "skipped") &&
      step("Claim one coordinator intent and capture", "skipped") &&
      step("Remove private inputs and backup clients", "success") &&
      [
        "Run npm test",
        "Prepare pinned read-only native client",
        "Prepare protected inputs",
        "Claim one coordinator intent and capture",
      ]
        .every((name, i, rows) =>
          Number.isSafeInteger(number(name)) &&
          (i === 0 || number(name) > number(rows[i - 1]))
        );
  }
  if (reason !== PRECLAIM_CI_REASON) return false;
  return failed?.length === 1 && failed[0].name === "Run npm test" &&
    step("Run npm test", "failure") &&
    step("Prepare pinned read-only native client", "skipped") &&
    step("Prepare protected inputs", "skipped") &&
    step("Claim one coordinator intent and capture", "skipped") &&
    step("Remove private inputs and backup clients", "success") &&
    Number.isSafeInteger(number("Run npm test")) &&
    [
      "Prepare pinned read-only native client",
      "Prepare protected inputs",
      "Claim one coordinator intent and capture",
    ]
      .every((name) =>
        Number.isSafeInteger(number(name)) &&
        number(name) > number("Run npm test")
      );
}

export async function preclaimCIStatus(storage, scope) {
  const pending = await storage.get("automatic/pending");
  const active = await storage.get("active-operation");
  return {
    operationId: scope.operationId,
    pendingMatched: pending?.dispatchId === scope.dispatchId &&
      pending.phase === "accepted" && !pending.operationId &&
      (!pending.runId || pending.runId === scope.runId),
    operationAbsent: !await storage.get("operation/" + scope.operationId),
    activeCaptureAbsent: !active ||
      !["active", "closing"].includes(active.phase),
    providerVerificationRequired: true,
    stateChanged: false,
  };
}

// Existing recovery identity and explicitly installed, closed review scope only.
// No provider IO or capture/renewal/dispatch calls are available in this module.
export async function reviewPreclaimCI(storage, input, scope, provider, {
  now,
  assertScope,
}) {
  return await storage.transaction(async (tx) => {
    assertScope();
    check(isPreclaimCIReason(scope.reason), "preclaim_ci_scope_required");
    const key = "automatic/reconciliation/" + input.reviewId;
    const prior = await tx.get(key);
    const pending = await tx.get("automatic/pending");
    const active = await tx.get("active-operation");
    const last = await tx.get("last-attempt");
    const health = await tx.get("success-health");
    const operation = await tx.get("operation/" + scope.operationId);
    check(
      !operation && last?.operationId !== scope.operationId &&
        health?.operationId !== scope.operationId &&
        (!active || !["active", "closing"].includes(active.phase)),
      "preclaim_ci_capture_or_active_operation_present",
    );
    const indexKey = "automatic/reconciliation-by-intent/" + scope.dispatchId;
    if (input.action === "rollback" || prior?.phase === "reviewed") {
      check(
        prior?.format === "automatic-preclaim-ci-review-v1" &&
          prior.phase === "reviewed" && prior.reviewId === scope.reviewId &&
          prior.dispatchId === scope.dispatchId &&
          prior.runId === scope.runId &&
          prior.operationId === scope.operationId &&
          prior.evidenceCommit === scope.evidenceCommit &&
          prior.provider.fixedHead === scope.fixedHead && !pending &&
          same(active, prior.active) && same(last, prior.last) &&
          same(health, prior.health) &&
          await tx.get(prior.countKey) === prior.counter &&
          same(
            await tx.get("automatic/intent/" + scope.dispatchId),
            prior.pending,
          ) &&
          await tx.get(indexKey) === scope.reviewId,
        "preclaim_ci_rollback_or_idempotency_conflict",
      );
      if (input.action === "reconcile") {
        return {
          status: "preclaim_ci_failure_reviewed_no_dispatch",
          ...preclaimCIReceipt(prior),
        };
      }
      const audit = {
        ...prior,
        phase: "rolled_back",
        rolledBackAtUTC: new Date(now()).toISOString(),
      };
      await tx.put("automatic/pending", prior.pending);
      await tx.put(key, audit);
      return {
        status: "preclaim_ci_failure_review_rolled_back",
        ...preclaimCIReceipt(audit),
      };
    }
    check(
      !prior && input.action === "reconcile" &&
        provider?.preclaimConfirmed === true &&
        provider.fixedHead === scope.fixedHead &&
        scope.evidenceCommit === scope.fixedHead,
      "preclaim_ci_provider_or_audit_required",
    );
    const created = Date.parse(provider.runCreatedAtUTC),
      completed = Date.parse(provider.runCompletedAtUTC);
    check(
      pending?.dispatchId === scope.dispatchId &&
        pending.phase === "accepted" &&
        !pending.operationId &&
        (!pending.runId || pending.runId === scope.runId) &&
        Object.keys(pending).every((k) =>
          ["dispatchId", "createdAt", "phase", "runId"].includes(k)
        ) &&
        Number.isSafeInteger(pending.createdAt) && pending.createdAt > 0 &&
        pending.createdAt <= created && created <= completed &&
        completed <= now() &&
        (!health || Date.parse(health.completedAt) <= created) &&
        same(await tx.get("automatic/intent/" + scope.dispatchId), pending),
      "preclaim_ci_pending_intent_changed",
    );
    const countKey = "automatic/count/" +
      new Date(pending.createdAt).toISOString().slice(0, 7);
    const counter = await tx.get(countKey);
    check(
      Number.isSafeInteger(counter) && counter > 0 && counter <= 62,
      "preclaim_ci_counter_required",
    );
    const previousId = await tx.get(indexKey);
    check(
      !previousId ||
        (await tx.get("automatic/reconciliation/" + previousId))?.phase ===
          "rolled_back",
      "preclaim_ci_intent_already_reviewed",
    );
    const audit = {
      format: "automatic-preclaim-ci-review-v1",
      reviewId: scope.reviewId,
      dispatchId: scope.dispatchId,
      operationId: scope.operationId,
      runId: scope.runId,
      phase: "reviewed",
      reviewedAtUTC: new Date(now()).toISOString(),
      reason: scope.reason,
      evidenceCommit: scope.evidenceCommit,
      provider,
      pending,
      active,
      last,
      health,
      countKey,
      counter,
      ...(previousId ? { previousReviewId: previousId } : {}),
    };
    // Preserve all operations, health, counters and financial keys; only unlatch
    // the exact accepted intent whose completed CI failure was proved upstream.
    await tx.put(key, audit);
    await tx.put(indexKey, scope.reviewId);
    await tx.delete("automatic/pending");
    return {
      status: "preclaim_ci_failure_reviewed_no_dispatch",
      ...preclaimCIReceipt(audit),
    };
  });
}
