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
