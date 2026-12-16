import { capacityValidationActive } from "./capacity-validation-scope.mjs";

// Operator-installed, expiring scope only. Uses the same one-attempt validator;
// this path has no capture/dispatch port and does not alter the regular cadence.
export async function runScheduledCapacityValidation(env, stub, {
  now = Date.now,
  log = () => {},
} = {}) {
  if (
    env.CAPACITY_VALIDATION_SCHEDULED_ENABLED !== "true" ||
    !capacityValidationActive(env, now())
  ) return undefined;
  let result;
  try {
    result = await stub.validateCapacityRenewal({
      operationId: env.CAPACITY_VALIDATION_ID,
    });
  } catch {
    result = { status: "scheduled_capacity_validation_failed", ready: false };
  }
  const ready = result?.ready === true &&
    result.operationId === env.CAPACITY_VALIDATION_ID &&
    result.capacityOnlyValidation === true && result.captureEnabled === false &&
    result.dispatchEnabled === false && result.scheduleEnabled === false;
  const safe = {
    event: "production_capacity_validation",
    operationId: env.CAPACITY_VALIDATION_ID,
    status: /^[a-z0-9_]{1,100}$/.test(result?.status ?? "")
      ? result.status
      : "scheduled_capacity_validation_unconfirmed",
    ready,
    capacityOnlyValidation: true,
    captureEnabled: false,
    dispatchEnabled: false,
    scheduleEnabled: false,
    ...(/^[a-z0-9_]{1,100}$/.test(result?.code ?? "")
      ? { code: result.code }
      : {}),
  };
  log(safe);
  return safe;
}
