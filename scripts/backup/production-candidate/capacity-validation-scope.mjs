import { requireSafe as check } from "./http.mjs";

// A short-lived deployment scope, never a request-selected capture bypass.
export function capacityValidationActive(env, at = Date.now()) {
  const from = Date.parse(env.CAPACITY_VALIDATION_FROM_UTC);
  const until = Date.parse(env.CAPACITY_VALIDATION_UNTIL_UTC);
  return env.CAPACITY_VALIDATION_ENABLED === "true" &&
    env.CAPTURE_ENABLED === "false" &&
    env.AUTOMATIC_DISPATCH_ENABLED === "false" &&
    env.AUTOMATIC_CAPACITY_RENEWAL_ENABLED === "false" &&
    env.CAPACITY_ADMISSION_MODE === "financial-inventory-v1" &&
    env.FINANCIAL_CONTROL_ENABLED === "true" &&
    /^capacity-auto-[0-9]{1,16}$/.test(env.CAPACITY_VALIDATION_ID ?? "") &&
    Number.isFinite(from) && from <= at && until > at &&
    until - from > 0 && until - from <= 20 * 60000;
}

export function capacityExecutionEnabled(env, at = Date.now()) {
  return env.AUTOMATIC_CAPACITY_RENEWAL_ENABLED === "true" &&
      env.CAPTURE_ENABLED === "true" &&
      env.AUTOMATIC_DISPATCH_ENABLED === "true" ||
    capacityValidationActive(env, at);
}

export function capacityOperationEnabled(env, id, at = Date.now()) {
  if (!capacityExecutionEnabled(env, at)) return false;
  if (!capacityValidationActive(env, at)) return true;
  const root =
    /^capacity-auto-([0-9]{1,16})(?:-b2|-github|-cloudflare(?:-resources)?)?$/
      .exec(id ?? "");
  return root && "capacity-auto-" + root[1] === env.CAPACITY_VALIDATION_ID;
}

export function requireCapacityValidation(env, input, at = Date.now()) {
  check(
    input && Object.keys(input).length === 1 &&
      input.operationId === env.CAPACITY_VALIDATION_ID &&
      capacityValidationActive(env, at),
    "capacity_validation_scope_closed",
  );
  return input.operationId;
}

// Called inside the next validation's claim transaction, before provider IO.
// Preserve the failed operation, its block and all reservations; record review
// before the caller replaces only the active pointer with the new operation.
export async function reviewFailedCapacityValidation(tx, env, nextId, at) {
  const priorId = env.CAPACITY_VALIDATION_RECONCILE_FAILED_ID;
  const match = /^capacity-auto-([0-9]{13})$/.exec(priorId ?? "");
  check(
    capacityValidationActive(env, at) &&
      nextId === env.CAPACITY_VALIDATION_ID &&
      priorId !== nextId && match &&
      at - Number(match[1]) >= 20 * 60000 &&
      await tx.get("automatic-renewal/active") === priorId,
    "capacity_validation_prior_review_required",
  );
  const renewal = await tx.get("automatic-renewal/operation/" + priorId);
  const admission = await tx.get("capacity/operation/" + priorId);
  const block = await tx.get("capacity/blocked");
  const reviewKey = "capacity-validation/review/" + priorId;
  check(
    renewal?.phase === "failed" &&
      renewal.code === "capacity_metric_limit_required" &&
      admission?.phase === "failed" && admission.admit === true &&
      admission.code === renewal.code && block?.operationId === priorId &&
      block.code === renewal.code &&
      await tx.get("capacity-validation/count/" + priorId) === 1 &&
      !await tx.get("capacity/active-operation") && !await tx.get(reviewKey),
    "capacity_validation_prior_failure_not_reconciled",
  );
  await tx.put(reviewKey, {
    status: "failed_capacity_validation_reviewed",
    priorOperationId: priorId,
    nextOperationId: nextId,
    code: renewal.code,
    reviewedAtUTC: new Date(at).toISOString(),
    priorFailureAndBlockPreserved: true,
    reservationsPreserved: true,
  });
}
