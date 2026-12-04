export function validationEnv(env, at, id = "capacity-auto-123456789") {
  Object.assign(env, {
    CAPACITY_VALIDATION_ENABLED: "true",
    CAPACITY_VALIDATION_ID: id,
    CAPACITY_VALIDATION_FROM_UTC: new Date(at).toISOString(),
    CAPACITY_VALIDATION_UNTIL_UTC: new Date(at + 10 * 60000).toISOString(),
    CAPACITY_ADMISSION_MODE: "financial-inventory-v1",
    FINANCIAL_CONTROL_ENABLED: "true",
    CAPTURE_ENABLED: "false",
    AUTOMATIC_DISPATCH_ENABLED: "false",
    AUTOMATIC_CAPACITY_RENEWAL_ENABLED: "false",
  });
  return id;
}
