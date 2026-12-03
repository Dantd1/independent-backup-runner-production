import { createSharedConsumptionAuthority } from "./shared-consumption.mjs";
import { requireSafe as check } from "./http.mjs";

import { R2_METADATA_PURPOSE } from "./r2-metadata-protocol.mjs";
export { R2_METADATA_PURPOSE } from "./r2-metadata-protocol.mjs";
const id = (v) => typeof v === "string" && /^[a-z0-9-]{1,80}$/.test(v);

// Local candidate only. No HTTP route or runtime binding is installed here.
export function createR2MetadataLeaseAuthority(storage, {
  accountReference,
  resources,
  enabled = () => false,
  now = Date.now,
} = {}) {
  check(
    id(accountReference) && typeof storage?.transaction === "function" &&
      typeof enabled === "function" && resources &&
      Object.keys(resources).length > 0 && Object.keys(resources).length <= 8,
    "r2_metadata_authority_configuration_required",
  );
  const reviewed = structuredClone(resources);
  for (const [resourceId, r] of Object.entries(reviewed)) {
    check(
      id(resourceId) && ["production", "staging"].includes(r.environment) &&
        /^[a-z0-9][a-z0-9.-]{0,62}$/.test(r.bucketName ?? "") &&
        Number.isSafeInteger(r.maxPages) && r.maxPages > 0 &&
        r.maxPages <= 32 &&
        Number.isSafeInteger(r.maxObjects) && r.maxObjects > 0 &&
        r.maxObjects <= 20000 && Number.isSafeInteger(r.leaseMs) &&
        r.leaseMs > 0 && r.leaseMs <= 300000 &&
        Number.isSafeInteger(r.costUpperMicroUSD) && r.costUpperMicroUSD > 0 &&
        r.costUpperMicroUSD <= 100000,
      "r2_metadata_resource_review_required",
    );
    check(
      (r.allowedOperationId === undefined && r.notAfterUTC === undefined) ||
        (/^capacity-r2-[a-z0-9-]{1,65}$/.test(r.allowedOperationId ?? "") &&
          Number.isFinite(Date.parse(r.notAfterUTC))),
      "r2_metadata_probe_scope_required",
    );
  }
  const shared = (store) =>
    createSharedConsumptionAuthority(store, {
      accountReference,
      now,
      requireMonthlyAdmission: true,
    });
  const atomicStore = (tx) => ({
    get: (key) => tx.get(key),
    put: (key, value) => tx.put(key, value),
    transaction: (fn) => fn(tx),
  });
  const binding = (input, { closing = false } = {}) => {
    check(
      /^capacity-r2-[a-z0-9-]{1,65}$/.test(input?.operationId ?? "") &&
        Object.hasOwn(reviewed, input?.resourceId ?? "") &&
        input.purpose === R2_METADATA_PURPOSE,
      "r2_metadata_scope_rejected",
    );
    const resource = reviewed[input.resourceId];
    check(
      !resource.allowedOperationId ||
        (input.operationId === resource.allowedOperationId &&
          (closing || Date.parse(resource.notAfterUTC) > now())),
      "r2_metadata_probe_closed_or_mismatched",
    );
    return resource;
  };
  const sharedBinding = (operationId) => ({
    operationId,
    participant: "recovery",
    accountReference,
  });
  async function live(tx, input) {
    check(enabled() === true, "r2_metadata_disabled");
    binding(input);
    const state = await tx.get("r2-metadata/" + input.operationId);
    check(
      state?.resourceId === input.resourceId &&
        state.purpose === R2_METADATA_PURPOSE && !state.closed &&
        state.expiresAt > now(),
      "r2_metadata_lease_closed_or_expired",
    );
    await shared(atomicStore(tx)).assertLive(sharedBinding(input.operationId));
    return state;
  }
  return {
    async reserve(input) {
      const resource = binding(input);
      check(enabled() === true, "r2_metadata_disabled");
      return await storage.transaction(async (tx) => {
        check(enabled() === true, "r2_metadata_disabled");
        const atomic = atomicStore(tx);
        const result = await shared(atomic).reserve({
          ...sharedBinding(input.operationId),
          maxRequests: resource.maxPages + 1,
          maxDownloadBytes: 16384,
          maxUploadBytes: 0,
          leaseMs: resource.leaseMs,
          otherCostUpperMicroUSD: resource.costUpperMicroUSD,
          budget: {
            source: "account_ledger",
            monthUTC: new Date(now()).toISOString().slice(0, 7),
          },
        });
        if (!result.execute) return result;
        const state = {
          ...result.grant,
          expiresAt: Math.min(
            result.grant.expiresAt,
            Date.parse(resource.notAfterUTC ?? "") || Infinity,
          ),
          purpose: R2_METADATA_PURPOSE,
          resourceId: input.resourceId,
          bucketName: resource.bucketName,
          environment: resource.environment,
          maxPages: resource.maxPages,
          maxObjects: resource.maxObjects,
          calls: 0,
          closed: false,
        };
        await tx.put("r2-metadata/" + input.operationId, state);
        return { execute: true, grant: state };
      });
    },
    async assert(input) {
      return await storage.transaction(async (tx) => ({
        allowed: true,
        ...(await live(tx, input)),
      }));
    },
    async consume(input) {
      return await storage.transaction(async (tx) => {
        const state = await live(tx, input);
        check(
          input.sequence === state.calls &&
            input.action === (state.calls === 0 ? "marker" : "list") &&
            state.calls < state.maxRequests,
          "r2_metadata_call_rejected",
        );
        state.calls++;
        await tx.put("r2-metadata/" + input.operationId, state);
        return { allowed: true, expiresAt: state.expiresAt };
      });
    },
    async close(input) {
      binding(input, { closing: true });
      return await storage.transaction(async (tx) => {
        const state = await tx.get("r2-metadata/" + input.operationId);
        check(
          state?.resourceId === input.resourceId &&
            state.purpose === R2_METADATA_PURPOSE,
          "r2_metadata_scope_rejected",
        );
        const atomic = atomicStore(tx);
        await shared(atomic).close(sharedBinding(input.operationId));
        await tx.put("r2-metadata/" + input.operationId, {
          ...state,
          closed: true,
        });
        return { closed: true };
      });
    },
  };
}
