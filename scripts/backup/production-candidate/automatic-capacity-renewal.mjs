import { requireSafe as check, safeHttpDiagnostic } from "./http.mjs";
import { safeGitHubResponseDiagnostic } from "./github-response-diagnostic.mjs";
import { retentionSummaryFromError } from "./retention-review.mjs";
import { dispatchAutomaticTick } from "./automatic-dispatch.mjs";
import { financialInventoryPolicy } from "./financial-inventory-basis.mjs";
import {
  capacityOperationEnabled,
  requireCapacityValidation,
  reviewFailedCapacityValidation,
} from "./capacity-validation-scope.mjs";

const names = ["b2", "supabase", "github", "cloudflare"];
const safe = (e) =>
  /^[a-z0-9_]{1,100}$/.test(e?.safeCode ?? "")
    ? e.safeCode
    : "automatic_capacity_source_failed";
const fresh = (s, at) =>
  Number.isFinite(Date.parse(s)) &&
  Date.parse(s) <= at && at - Date.parse(s) <= 1800000;

// Adapters are trusted program dependencies, never request bodies or stored snapshots.
// Missing adapters deliberately prevent IO; installing readers is not installing sources.
export function createAutomaticCapacityRenewal(storage, env, {
  automatic,
  sources = {},
  admit,
  now = Date.now,
  financialPolicy,
} = {}) {
  async function blocked(
    code,
    operationId,
    acquired = false,
    retentionSummary,
    sourceDiagnostic,
  ) {
    await storage.transaction(async (tx) => {
      const previous = await tx.get("capacity/blocked");
      const refusal = {
        code,
        at: now(),
        ...(operationId ? { operationId } : {}),
        ...(sourceDiagnostic ? { sourceDiagnostic } : {}),
      };
      if (acquired || !previous) {
        await tx.put("capacity/blocked", refusal);
      } else {
        // A rejected claim must not destroy the failure it was asked to review.
        await tx.put("automatic-renewal/last-refusal", refusal);
      }
    });
    return {
      ready: false,
      status: "automatic_capacity_renewal_blocked",
      code,
      ...(retentionSummary ? { retentionSummary } : {}),
      ...(sourceDiagnostic ? { sourceDiagnostic } : {}),
    };
  }
  async function run(validation) {
    let validationId;
    if (validation !== undefined) {
      try {
        validationId = requireCapacityValidation(env, validation, now());
      } catch (e) {
        return {
          ready: false,
          status: "capacity_validation_disabled",
          code: safe(e),
        };
      }
    }
    if (
      !validationId && (
        env.AUTOMATIC_CAPACITY_RENEWAL_ENABLED !== "true" ||
        env.CAPTURE_ENABLED !== "true" ||
        env.AUTOMATIC_DISPATCH_ENABLED !== "true"
      )
    ) {
      return { ready: false, status: "automatic_capacity_renewal_disabled" };
    }
    let operationId, acquired = false, collectingSource = null;
    try {
      const funded = financialInventoryPolicy(env, financialPolicy, now());
      const requiredSources = funded
        ? names.filter((n) => n !== "supabase")
        : names;
      check(
        typeof automatic?.inspectForRenewal === "function" &&
          typeof admit === "function",
        "automatic_capacity_runtime_incomplete",
      );
      const due = await automatic.inspectForRenewal();
      if (due.execute !== true) return { ...due, ready: false };
      const missing = requiredSources.filter((n) =>
        sources[n]?.supported !== true ||
        typeof sources[n]?.collect !== "function"
      );
      if (missing.length) {
        return {
          ...await blocked("automatic_capacity_sources_unavailable"),
          missing,
        };
      }
      // A cron slot gets one attempt. Failures/crashes require explicit reconciliation.
      const at = now(), month = new Date(at).toISOString().slice(0, 7);
      operationId = validationId ?? "capacity-auto-" + Math.floor(at / 900000);
      await storage.transaction(async (tx) => {
        if (await tx.get("automatic-renewal/active")) {
          check(
            Boolean(validationId),
            "automatic_capacity_renewal_requires_reconciliation",
          );
          await reviewFailedCapacityValidation(tx, env, validationId, at);
        } else {
          check(
            !validationId || !env.CAPACITY_VALIDATION_RECONCILE_FAILED_ID,
            "capacity_validation_prior_state_changed",
          );
        }
        check(
          !await tx.get("automatic-renewal/operation/" + operationId),
          "automatic_capacity_renewal_already_recorded",
        );
        const countKey = validationId
          ? "capacity-validation/count/" + validationId
          : "automatic-renewal/count/" + month;
        const limit = validationId ? 1 : 62;
        const count = await tx.get(countKey) ?? 0;
        check(
          Number.isSafeInteger(count) && count >= 0 && count < limit,
          "automatic_capacity_renewal_attempt_limit",
        );
        await tx.put(countKey, count + 1);
        await tx.put("automatic-renewal/active", operationId);
        await tx.put("automatic-renewal/operation/" + operationId, {
          phase: "running",
          at,
          capacityOnlyValidation: Boolean(validationId),
        });
      });
      acquired = true;
      const observations = {};
      for (const name of requiredSources) {
        collectingSource = name;
        check(
          capacityOperationEnabled(env, operationId, now()),
          "automatic_capacity_renewal_disabled",
        );
        await storage.transaction(async (tx) => {
          const state = await tx.get(
            "automatic-renewal/operation/" + operationId,
          );
          check(
            await tx.get("automatic-renewal/active") === operationId &&
              state?.phase === "running",
            "automatic_capacity_renewal_identity_changed",
          );
          await tx.put("automatic-renewal/operation/" + operationId, {
            ...state,
            source: name,
          });
        });
        const value = await sources[name].collect({
          operationId: operationId + "-" + name,
        });
        check(
          value?.verified === true &&
            value.allParticipantsIncluded === true &&
            fresh(value.observedAt, now()),
          "automatic_capacity_source_not_current",
        );
        observations[name] = value;
      }
      collectingSource = null;
      // Recheck the oldest observation after the last source; never redates a snapshot.
      check(
        requiredSources.every((n) => fresh(observations[n].observedAt, now())),
        "automatic_capacity_source_not_current",
      );
      check(
        capacityOperationEnabled(env, operationId, now()),
        "automatic_capacity_renewal_disabled",
      );
      check(
        (await automatic.inspectForRenewal()).execute === true,
        "automatic_capacity_eligibility_changed",
      );
      const result = await admit({ operationId, observations });
      check(
        result?.status === "capacity_admitted" &&
          fresh(result.observedAt, now()),
        "automatic_capacity_admission_failed",
      );
      await storage.transaction(async (tx) => {
        check(
          await tx.get("automatic-renewal/active") === operationId,
          "automatic_capacity_renewal_identity_changed",
        );
        await tx.put("automatic-renewal/operation/" + operationId, {
          phase: "complete",
          observedAt: result.observedAt,
          completedAt: now(),
        });
        await tx.delete("automatic-renewal/active");
      });
      return {
        ready: true,
        status: "automatic_capacity_renewed",
        operationId,
        capacityOnlyValidation: Boolean(validationId),
        ...(validationId
          ? {
            captureEnabled: false,
            dispatchEnabled: false,
            scheduleEnabled: false,
          }
          : {}),
      };
    } catch (e) {
      const code = safe(e);
      const retentionSummary = retentionSummaryFromError(e);
      const http = safeHttpDiagnostic(e?.httpDiagnostic);
      const sourceDiagnostic = names.includes(collectingSource)
        ? {
          source: collectingSource,
          httpStatus: http?.status ?? null,
          operation: http?.operation ?? null,
          ...(collectingSource === "github" &&
              safeGitHubResponseDiagnostic(e.githubDiagnostic)
            ? { github: safeGitHubResponseDiagnostic(e.githubDiagnostic) }
            : {}),
        }
        : undefined;
      if (acquired) {
        await storage.put(
          "automatic-renewal/operation/" + operationId,
          {
            phase: "failed",
            code,
            at: now(),
            ...(retentionSummary ? { retentionSummary } : {}),
            ...(sourceDiagnostic ? { sourceDiagnostic } : {}),
          },
        );
      }
      return await blocked(
        code,
        operationId,
        acquired,
        retentionSummary,
        sourceDiagnostic,
      );
    }
  }
  return {
    renew: () => run(),
    validate: (input) => run(input),
  };
}

export async function dispatchWithCapacityRenewal(env, stub, options) {
  if (
    env.CAPTURE_ENABLED !== "true" ||
    env.AUTOMATIC_DISPATCH_ENABLED !== "true" ||
    env.AUTOMATIC_CAPACITY_RENEWAL_ENABLED !== "true"
  ) {
    return { status: "automatic_capacity_renewal_disabled" };
  }
  try {
    const renewal = await stub.renewAutomaticCapacity();
    if (renewal?.ready !== true) return renewal;
    if (env.AUTOMATIC_CAPACITY_RENEWAL_ENABLED !== "true") {
      return { status: "automatic_capacity_renewal_disabled" };
    }
    return await dispatchAutomaticTick(env, stub, options);
  } catch (e) {
    const code = safe(e);
    await stub.recordAutomaticProblem({ code });
    return { status: "automatic_capacity_renewal_blocked", code };
  }
}
