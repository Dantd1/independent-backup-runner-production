import { requireSafe as check } from "./http.mjs";

// A settings readback is not proof that an existing DO is serving those bindings.
// Poll only authenticated reads; never repeat writes or the provider probe here.
export async function waitCapacityControl(client, expected, {
  maxReads = 12,
  delayMs = 2000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  check(
    Number.isInteger(maxReads) && maxReads >= 1 && maxReads <= 24,
    "capacity_readiness_limit_invalid",
  );
  let observed;
  for (let reads = 1; reads <= maxReads; reads++) {
    observed = await client.call("/consumer/recovery/capacity/status", {});
    if (Object.entries(expected).every(([k, v]) => observed[k] === v)) {
      return { reads, observed };
    }
    if (reads < maxReads) await sleep(delayMs);
  }
  throw Object.assign(Error("capacity_configuration_not_propagated"), {
    safeCode: "capacity_configuration_not_propagated",
  });
}
