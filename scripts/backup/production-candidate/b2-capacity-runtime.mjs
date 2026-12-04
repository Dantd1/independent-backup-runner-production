import { Buffer } from "node:buffer";
import { requireSafe as check } from "./http.mjs";
import { runBudgetedB2CapacityReader } from "./b2-capacity-reader.mjs";
import { createSharedConsumptionAuthority } from "./shared-consumption.mjs";

const operation = (v) => typeof v === "string" && /^[a-z0-9-]{1,100}$/.test(v);
const safeCode = (e) =>
  /^[a-z0-9_]{1,100}$/.test(e?.safeCode ?? "")
    ? e.safeCode
    : "b2_capacity_collection_failed";

// Network stays outside transactions; the existing account ledger meters every call.
export function createB2CapacityRuntime(storage, env, {
  now = Date.now,
  fetcher = fetch,
} = {}) {
  const authority = createSharedConsumptionAuthority(storage, {
    accountReference: env.BILLING_ACCOUNT_REFERENCE,
    requireMonthlyAdmission: true,
    now,
  });
  function gate(input, automatic = false) {
    const at = now();
    check(operation(input?.operationId), "b2_capacity_operation_required");
    check(
      Object.keys(input).every((k) =>
        ["operationId", "participant", "accountReference"].includes(k)
      ),
      "b2_capacity_input_scope_rejected",
    );
    check(
      input.participant === "recovery" &&
        input.accountReference === env.BILLING_ACCOUNT_REFERENCE,
      "b2_capacity_identity_rejected",
    );
    if (automatic) {
      check(
        env.B2_CAPACITY_COLLECTION_ENABLED === "true" &&
          env.B2_CAPACITY_PROBE_ENABLED === "false" &&
          env.AUTOMATIC_CAPACITY_RENEWAL_ENABLED === "true" &&
          env.CAPACITY_FEED_ENABLED === "true" &&
          env.CAPTURE_ENABLED === "true" &&
          env.AUTOMATIC_DISPATCH_ENABLED === "true" &&
          /^capacity-auto-[0-9]{1,16}-b2$/.test(input.operationId),
        "b2_capacity_automatic_collection_disabled",
      );
    } else {check(
        env.B2_CAPACITY_PROBE_ENABLED === "true" &&
          env.B2_CAPACITY_COLLECTION_ENABLED === "false" &&
          env.CAPTURE_ENABLED === "false" &&
          env.AUTOMATIC_DISPATCH_ENABLED === "false" &&
          input.operationId === env.B2_CAPACITY_PROBE_ID &&
          Date.parse(env.B2_CAPACITY_PROBE_EXPIRES_AT) > at &&
          Date.parse(env.B2_CAPACITY_PROBE_EXPIRES_AT) - at <= 600000,
        "b2_capacity_probe_disabled",
      );}
    check(
      typeof env.B2_CAPACITY_READER_KEY === "string" &&
        env.B2_CAPACITY_READER_KEY.length > 0 &&
        typeof env.B2_CAPACITY_READER_ID === "string" &&
        Date.parse(env.B2_CAPACITY_READER_EXPIRES_AT) > at,
      "b2_capacity_reader_unavailable",
    );
  }
  async function latest() {
    check(!await storage.get("b2-capacity/blocked"), "b2_capacity_blocked");
    const value = await storage.get("b2-capacity/latest");
    const at = Date.parse(value?.observedAt);
    check(
      value?.inventoryComplete === true && Number.isFinite(at) &&
        at <= now() && now() - at <= 1800000,
      "b2_capacity_observation_expired",
    );
    return value;
  }
  async function collect(input, automatic = false) {
    gate(input, automatic);
    const key = "b2-capacity/operation/" + input.operationId;
    await storage.transaction(async (tx) => {
      check(!await tx.get(key), "b2_capacity_operation_already_recorded");
      check(
        !await tx.get("b2-capacity/active"),
        "b2_capacity_requires_reconciliation",
      );
      await tx.put(key, {
        phase: "running",
        startedAtUTC: new Date(now()).toISOString(),
      });
      await tx.put("b2-capacity/active", input.operationId);
    });
    const secret = Buffer.from(env.B2_CAPACITY_READER_KEY);
    try {
      const result = await runBudgetedB2CapacityReader({
        accountReference: env.BILLING_ACCOUNT_REFERENCE,
        keyId: env.B2_CAPACITY_READER_ID,
        key: secret,
        expiresAt: env.B2_CAPACITY_READER_EXPIRES_AT,
        expectedBuckets: JSON.parse(env.B2_CAPACITY_BUCKETS_JSON ?? "null"),
      }, {
        authority,
        operationId: input.operationId,
        now,
        otherCostUpperMicroUSD: 100,
        fetcher: (url, options) => {
          gate(input, automatic);
          return fetcher(url, options);
        },
      });
      check(
        result.executed === true && result.value?.inventoryComplete === true,
        "b2_capacity_inventory_incomplete",
      );
      gate(input, automatic);
      await storage.transaction(async (tx) => {
        await tx.put("b2-capacity/latest", result.value);
        await tx.delete("b2-capacity/blocked");
        await tx.put(key, {
          phase: "complete",
          completedAtUTC: new Date(now()).toISOString(),
          usage: result.usage,
        });
        await tx.delete("b2-capacity/active");
      });
      return {
        status: automatic
          ? "b2_capacity_automatic_refresh_complete"
          : "b2_capacity_probe_complete",
        observation: result.value,
        usage: result.usage,
        capacityAdmitted: false,
      };
    } catch (error) {
      const code = safeCode(error);
      await storage.transaction(async (tx) => {
        const blocked = { code, operationId: input.operationId, at: now() };
        await tx.put(key, { phase: "failed", ...blocked });
        await tx.put("b2-capacity/blocked", blocked);
        await tx.put("capacity/blocked", blocked);
        await tx.delete("b2-capacity/active");
      });
      throw Object.assign(Error(code), { safeCode: code });
    } finally {
      secret.fill(0);
    }
  }
  return {
    probe: (input) => collect(input, false),
    refresh: (input) => collect(input, true),
    latest,
    async status(input = {}) {
      check(
        input.operationId === undefined || operation(input.operationId),
        "b2_capacity_operation_required",
      );
      const observation = await latest().catch(() => null);
      return {
        status: "b2_capacity_runtime_status",
        probeEnabled: env.B2_CAPACITY_PROBE_ENABLED === "true",
        collectionEnabled: env.B2_CAPACITY_COLLECTION_ENABLED === "true",
        captureEnabled: env.CAPTURE_ENABLED === "true",
        dispatchEnabled: env.AUTOMATIC_DISPATCH_ENABLED === "true",
        readerInstalled: typeof env.B2_CAPACITY_READER_KEY === "string",
        issuerId: env.B2_CAPACITY_READER_ID,
        expiresAt: env.B2_CAPACITY_READER_EXPIRES_AT,
        observationCurrent: observation !== null,
        observedAt: observation?.observedAt ?? null,
        activeOperation: await storage.get("b2-capacity/active") ?? null,
        recordedOperation: input.operationId === undefined
          ? null
          : await storage.get("b2-capacity/operation/" + input.operationId) ??
            null,
      };
    },
  };
}
