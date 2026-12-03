import { requireSafe as check } from "./http.mjs";
import { readMonthlyAdmission } from "./monthly-admission.mjs";
import {
  monthlyBackupBudgetAt,
  readMonthlyBackupBudget,
} from "./monthly-budget.mjs";
import { limitedBody } from "./limited-body.mjs";
import { capacityDecision } from "./policy.mjs";
import { TOTAL_CAPTURE_UPLOAD_BYTES } from "./capture-limits.mjs";
import { validateFinancialInventoryQuota } from "./financial-inventory-basis.mjs";

export const AUTOMATIC_CRON = "7,22,37,52 * * * *";
export const AUTOMATIC_INTERVAL_MS = 12 * 3600000;
const uuid = (v) =>
  typeof v === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
    v,
  );
const fresh = (record, at) =>
  Number.isFinite(Date.parse(record?.observedAt)) &&
  Date.parse(record.observedAt) <= at &&
  at - Date.parse(record.observedAt) <= 1800000;

export function validateAutomaticCapacity(record, at = Date.now()) {
  check(
    [1, 2].includes(record?.version) &&
      record.allParticipantsIncluded === true &&
      record.allProvidersIncluded === true && fresh(record, at),
    "automatic_current_shared_capacity_required",
  );
  if (record.version === 2) {
    validateFinancialInventoryQuota(record.quota, at);
  } else {
    for (const provider of ["b2", "supabase", "cloudflare", "github"]) {
      check(
        record.quota?.[provider]?.verified === true &&
          fresh(record.quota[provider], at),
        "automatic_provider_observation_expired",
      );
    }
    // Paid caps are admitted by the shared ledger later, never by this snapshot.
    check(
      capacityDecision(record.quota, at).reasons.every((reason) =>
        reason === "zero_spend_caps_required"
      ),
      "automatic_capacity_headroom_rejected",
    );
  }
  check(
    Number.isSafeInteger(record.otherCostUpperMicroUSD) &&
      record.otherCostUpperMicroUSD >= 0,
    "automatic_all_provider_forecast_required",
  );
  return record;
}

// All dispatch decisions share the existing account transaction. No HTTP inside it.
export function createAutomaticDispatch(storage, {
  now = Date.now,
  randomUUID = () => crypto.randomUUID(),
  initialDatabaseCapturedAt,
} = {}) {
  return {
    async inspectForRenewal() {
      const at = now();
      return await storage.transaction(async (tx) => {
        const active = await tx.get("active-operation");
        if (active && ["active", "closing"].includes(active.phase)) {
          return {
            execute: false,
            status: "automatic_operation_requires_closure",
          };
        }
        const pending = await tx.get("automatic/pending");
        if (
          pending &&
          (await tx.get("operation/" + pending.operationId))?.phase !==
            "complete"
        ) {
          return {
            execute: false,
            status: "automatic_dispatch_requires_reconciliation",
          };
        }
        const health = await tx.get("success-health");
        const baseline = Date.parse(
          health?.completedAt ?? initialDatabaseCapturedAt,
        );
        check(
          Number.isFinite(baseline) && baseline <= at,
          "automatic_previous_success_required",
        );
        if (at - baseline < AUTOMATIC_INTERVAL_MS) {
          return { execute: false, status: "twelve_hour_interval_not_elapsed" };
        }
        const admission = await readMonthlyAdmission(tx, at);
        if (!admission.ready) {
          return { execute: false, status: admission.status };
        }
        if (
          (await readMonthlyBackupBudget(tx, at)).projectedUpperMicroUSD >=
            monthlyBackupBudgetAt(at).stopMicroUSD
        ) {
          return { execute: false, status: "blocked_before_ceiling" };
        }
        const count = await tx.get(
          "automatic/count/" + new Date(at).toISOString().slice(0, 7),
        ) ?? 0;
        check(
          Number.isSafeInteger(count) && count >= 0,
          "automatic_counter_invalid",
        );
        return count >= 62
          ? { execute: false, status: "automatic_month_attempt_limit" }
          : { execute: true, status: "automatic_capacity_renewal_due" };
      });
    },
    async prepare() {
      const at = now();
      return await storage.transaction(async (tx) => {
        const pending = await tx.get("automatic/pending");
        const active = await tx.get("active-operation");
        if (active && ["active", "closing"].includes(active.phase)) {
          return {
            execute: false,
            status: "automatic_operation_requires_closure",
          };
        }
        if (pending) {
          const operation = pending.operationId &&
            await tx.get("operation/" + pending.operationId);
          // Missing, failed and uncertain runs latch until explicit operator review.
          if (operation?.phase !== "complete") {
            return {
              execute: false,
              status: "automatic_dispatch_requires_reconciliation",
            };
          }
        }
        const health = await tx.get("success-health");
        const baseline = Date.parse(
          health?.completedAt ?? initialDatabaseCapturedAt,
        );
        check(
          Number.isFinite(baseline) && baseline <= at,
          "automatic_previous_success_required",
        );
        if (at - baseline < AUTOMATIC_INTERVAL_MS) {
          return { execute: false, status: "twelve_hour_interval_not_elapsed" };
        }
        const admission = await readMonthlyAdmission(tx, at);
        if (!admission.ready) {
          return { execute: false, status: admission.status };
        }
        check(
          !await tx.get("capacity/blocked"),
          "automatic_capacity_refresh_failed",
        );
        const budget = await readMonthlyBackupBudget(tx, at);
        if (
          budget.projectedUpperMicroUSD >=
            monthlyBackupBudgetAt(at).stopMicroUSD
        ) {
          return { execute: false, status: "blocked_before_ceiling" };
        }
        validateAutomaticCapacity(await tx.get("automatic/capacity"), at);
        const month = new Date(at).toISOString().slice(0, 7);
        const count = await tx.get("automatic/count/" + month) ?? 0;
        check(
          Number.isSafeInteger(count) && count >= 0,
          "automatic_counter_invalid",
        );
        if (count >= 62) {
          return { execute: false, status: "automatic_month_attempt_limit" };
        }
        const dispatchId = randomUUID();
        check(uuid(dispatchId), "automatic_dispatch_identity_required");
        const intent = { dispatchId, createdAt: at, phase: "intent" };
        await tx.put("automatic/pending", intent);
        await tx.put("automatic/intent/" + dispatchId, intent);
        await tx.put("automatic/count/" + month, count + 1);
        return {
          execute: true,
          status: "automatic_intent_persisted",
          dispatchId,
        };
      });
    },
    async dispatched({ dispatchId, runId, outcome }) {
      check(
        uuid(dispatchId) &&
          ["accepted", "uncertain", "denied"].includes(outcome) &&
          (runId === undefined || /^\d{1,20}$/.test(runId)),
        "automatic_dispatch_result_rejected",
      );
      return await storage.transaction(async (tx) => {
        const intent = await tx.get("automatic/pending");
        check(intent?.dispatchId === dispatchId, "automatic_intent_required");
        // A fast runner may have claimed before the GitHub POST response returned.
        if (intent.runId && runId) {
          check(intent.runId === runId, "automatic_run_mismatch");
        }
        const next = {
          ...intent,
          phase: intent.operationId ? "claimed" : outcome,
          ...(runId ? { runId } : {}),
        };
        await tx.put("automatic/pending", next);
        await tx.put("automatic/intent/" + dispatchId, next);
        return { status: "automatic_dispatch_recorded" };
      });
    },
  };
}

export async function bindAutomaticClaim(
  tx,
  request,
  at,
  { validateOnly = false } = {},
) {
  check(!await tx.get("capacity/blocked"), "automatic_capacity_refresh_failed");
  const match = /^gha-(\d{1,20})-1-capture$/.exec(request.operationId ?? "");
  check(uuid(request.dispatchId) && match, "automatic_claim_identity_required");
  const intent = await tx.get("automatic/pending");
  check(
    intent?.dispatchId === request.dispatchId &&
      ["intent", "accepted", "uncertain"].includes(intent.phase) &&
      !intent.operationId && at >= intent.createdAt &&
      at - intent.createdAt <= 1800000 &&
      (!intent.runId || intent.runId === match[1]),
    "automatic_intent_not_claimable",
  );
  const capacity = validateAutomaticCapacity(
    await tx.get("automatic/capacity"),
    at,
  );
  check(
    request.maxUploadBytes <= TOTAL_CAPTURE_UPLOAD_BYTES &&
      request.maxDestinationBytes <= 872 * 1048576 &&
      request.maxSourceRequests <= 1024,
    "automatic_capture_profile_exceeded",
  );
  if (validateOnly) return capacity;
  const next = {
    ...intent,
    phase: "claimed",
    operationId: request.operationId,
    runId: match[1],
  };
  await tx.put("automatic/pending", next);
  await tx.put("automatic/intent/" + request.dispatchId, next);
  return capacity;
}

export async function readAutomaticInput(
  storage,
  { dispatchId, operationId },
  at = Date.now(),
) {
  check(
    !await storage.get("capacity/blocked"),
    "automatic_capacity_refresh_failed",
  );
  const match = /^gha-(\d{1,20})-1-capture$/.exec(operationId ?? "");
  check(uuid(dispatchId) && match, "automatic_claim_identity_required");
  const intent = await storage.get("automatic/pending");
  check(
    intent?.dispatchId === dispatchId && !intent.operationId &&
      ["intent", "accepted", "uncertain"].includes(intent.phase) &&
      at >= intent.createdAt && at - intent.createdAt <= 1800000 &&
      (!intent.runId || intent.runId === match[1]),
    "automatic_intent_not_claimable",
  );
  return validateAutomaticCapacity(await storage.get("automatic/capacity"), at);
}

export async function dispatchAutomaticTick(
  env,
  stub,
  { fetcher = fetch, now = Date.now } = {},
) {
  if (
    env.AUTOMATIC_DISPATCH_ENABLED !== "true" || env.CAPTURE_ENABLED !== "true"
  ) {
    return { status: "automatic_dispatch_disabled" };
  }
  check(
    env.BACKUP_REPOSITORY === "Dantd1/independent-backup-runner-production" &&
      env.AUTOMATIC_WORKFLOW_REF === "automation" &&
      typeof env.GITHUB_DISPATCH_TOKEN === "string" &&
      env.GITHUB_DISPATCH_TOKEN.length >= 20 &&
      Date.parse(env.GITHUB_DISPATCH_EXPIRES_AT) > now() &&
      Date.parse(env.GITHUB_DISPATCH_EXPIRES_AT) - now() <= 90 * 86400000,
    "automatic_dispatch_binding_or_credential_rejected",
  );
  let intent;
  try {
    intent = await stub.prepareAutomatic();
  } catch (error) {
    const code = /^[a-z_]{1,100}$/.test(error.safeCode ?? "")
      ? error.safeCode
      : "automatic_preflight_failed";
    await stub.recordAutomaticProblem({ code });
    return { status: "automatic_preflight_blocked", code };
  }
  if (!intent.execute) return intent;
  let result = { dispatchId: intent.dispatchId, outcome: "uncertain" };
  try {
    const response = await fetcher(
      "https://api.github.com/repos/" + env.BACKUP_REPOSITORY +
        "/actions/workflows/production-recurring.yml/dispatches",
      {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
        headers: {
          Authorization: "Bearer " + env.GITHUB_DISPATCH_TOKEN,
          Accept: "application/vnd.github+json",
          "content-type": "application/json",
          "user-agent": "xfinder-production-backup",
          "x-github-api-version": "2026-03-10",
        },
        body: JSON.stringify({
          ref: "automation",
          inputs: { dispatch_id: intent.dispatchId },
        }),
      },
    );
    if (response.status === 204) result.outcome = "accepted";
    else if (response.status === 200) {
      const body = JSON.parse(
        new TextDecoder().decode(await limitedBody(response, 16384)),
      );
      check(
        Number.isSafeInteger(body.workflow_run_id) && body.workflow_run_id > 0,
        "automatic_dispatch_run_id_missing",
      );
      result = {
        ...result,
        outcome: "accepted",
        runId: String(body.workflow_run_id),
      };
    } else {
      await response.body?.cancel();
      // Even denial is latched; never retry a POST on the next cron invocation.
      result.outcome = "denied";
    }
  } catch {
    // A lost response may still have launched a run. Preserve intent for reconciliation.
  }
  await stub.recordAutomaticDispatch(result);
  return {
    status: "automatic_dispatch_" + result.outcome,
    dispatchId: intent.dispatchId,
    ...(result.runId ? { runId: result.runId } : {}),
  };
}
