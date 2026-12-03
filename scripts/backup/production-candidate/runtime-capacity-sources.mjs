import { requireSafe as check } from "./http.mjs";
import {
  FINANCIAL_INVENTORY_MODE,
  financialInventoryPolicy,
} from "./financial-inventory-basis.mjs";

const fresh = (stamp, at) =>
  Number.isFinite(Date.parse(stamp)) && Date.parse(stamp) <= at &&
  at - Date.parse(stamp) <= 1800000;
const usable = (port) =>
  port?.supported === true && typeof port.collect === "function";

// Only code supplies provider adapters. Installed credentials or cached panels alone
// cannot assert that a supported source of limits/current usage exists.
export function createRuntimeCapacitySources(env, {
  b2Capacity,
  providers = {},
  now = Date.now,
  financialPolicy,
} = {}) {
  async function readPanel(port, operationId) {
    check(usable(port), "capacity_supported_panel_source_required");
    const value = await port.collect({ operationId });
    check(
      value?.verified === true && value.allParticipantsIncluded === true &&
        fresh(value.observedAt, now()) && fresh(value.panel?.observedAt, now()),
      "capacity_panel_source_not_current",
    );
    return value;
  }
  const wrap = (port) => ({
    get supported() {
      return usable(port);
    },
    collect: (input) => readPanel(port, input.operationId),
  });
  return {
    b2: {
      get supported() {
        return typeof b2Capacity?.refresh === "function" &&
          (env.CAPACITY_ADMISSION_MODE === FINANCIAL_INVENTORY_MODE ||
            usable(providers.b2Limits)) &&
          typeof env.B2_CAPACITY_READER_KEY === "string" &&
          env.B2_CAPACITY_READER_KEY.length > 16 &&
          Date.parse(env.B2_CAPACITY_READER_EXPIRES_AT) > now();
      },
      async collect({ operationId }) {
        check(this.supported, "capacity_b2_source_unavailable");
        const funded = financialInventoryPolicy(env, financialPolicy, now());
        const limits = funded ? undefined : await readPanel(
          providers.b2Limits,
          operationId + "-limits",
        );
        const result = await b2Capacity.refresh({
          operationId,
          participant: "recovery",
          accountReference: env.BILLING_ACCOUNT_REFERENCE,
        });
        const inventory = result?.observation;
        check(
          result?.status === "b2_capacity_automatic_refresh_complete" &&
            inventory?.inventoryComplete === true &&
            inventory.fileBodiesRead === false &&
            fresh(inventory.observedAt, now()),
          "capacity_native_inventory_required",
        );
        if (funded) {
          return {
            verified: true,
            allParticipantsIncluded: true,
            observedAt: inventory.observedAt,
            inventory,
            basis: "native-inventory-and-ledger",
          };
        }
        return {
          verified: true,
          allParticipantsIncluded: true,
          observedAt: new Date(
            Math.min(
              Date.parse(limits.observedAt),
              Date.parse(limits.panel.observedAt),
              Date.parse(inventory.observedAt),
            ),
          ).toISOString(),
          panel: limits.panel,
          inventory,
        };
      },
    },
    supabase: wrap(providers.supabase),
    github: {
      ...wrap(providers.github),
      get supported() {
        return usable(providers.github);
      },
      async collect({ operationId }) {
        const value = await readPanel(providers.github, operationId);
        check(
          fresh(value.github?.observedAt, now()),
          "capacity_github_source_not_current",
        );
        return value;
      },
    },
    cloudflare: {
      get supported() {
        return usable(providers.cloudflarePolicy) &&
          typeof env.CLOUDFLARE_CAPACITY_READER === "string" &&
          env.CLOUDFLARE_CAPACITY_READER.length > 16 &&
          Date.parse(env.CAPACITY_READER_EXPIRES_AT) > now();
      },
      async collect({ operationId }) {
        check(this.supported, "capacity_cloudflare_source_unavailable");
        // Usage is collected once by the existing metered admission runtime.
        return await readPanel(providers.cloudflarePolicy, operationId);
      },
    },
  };
}
