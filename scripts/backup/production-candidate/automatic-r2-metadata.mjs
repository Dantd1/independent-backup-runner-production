import { Buffer } from "node:buffer";
import { CAPACITY_ACCOUNT } from "./cloudflare-capacity-reader.mjs";
import {
  createR2MetadataLeaseAuthority,
  R2_METADATA_PURPOSE,
} from "./r2-metadata-lease.mjs";
import { createR2MetadataExportClient } from "./r2-metadata-client.mjs";
import {
  R2_METADATA_ENDPOINTS,
  R2_METADATA_SELECTOR,
  R2_METADATA_SELECTOR_HEADER,
} from "./r2-metadata-endpoints.mjs";
import { requireSafe as check } from "./http.mjs";
import {
  capacityExecutionEnabled,
  capacityOperationEnabled,
  capacityValidationActive,
} from "./capacity-validation-scope.mjs";

const gates = [
  "R2_RESOURCE_POLICY_COLLECTION_ENABLED",
  "R2_METADATA_COORDINATION_ENABLED",
];
const enabled = (env, at = Date.now()) =>
  gates.every((name) => env[name] === "true") &&
  capacityExecutionEnabled(env, at);
export const AUTOMATIC_R2_EXPORT_BINDINGS = Object.freeze({
  production: "BACKUP_R2_PRODUCTION_EXPORT_SERVICE",
  staging: "BACKUP_R2_STAGING_EXPORT_SERVICE",
});
export const isAutomaticR2Operation = (id) =>
  typeof id === "string" && id.startsWith("capacity-r2-auto-");
function scopeOf(input) {
  const m = /^capacity-r2-auto-([0-9]{1,16})-(production|staging)$/.exec(
    input?.operationId ?? "",
  );
  check(
    m && input.resourceId === m[2] + "-sites" &&
      input.purpose === R2_METADATA_PURPOSE,
    "r2_auto_scope_rejected",
  );
  return { slot: m[1], role: m[2], parent: "capacity-auto-" + m[1] };
}
async function current(tx, env, parent, now) {
  check(
    enabled(env, now()) && capacityOperationEnabled(env, parent, now()),
    "r2_auto_disabled",
  );
  const op = await tx.get("automatic-renewal/operation/" + parent);
  check(
    await tx.get("automatic-renewal/active") === parent &&
      op?.phase === "running" && op.source === "cloudflare" &&
      Number.isSafeInteger(op.at) && op.at <= now() &&
      now() - op.at <= 1800000 &&
      (capacityValidationActive(env, now())
        ? op.capacityOnlyValidation === true &&
          parent === env.CAPACITY_VALIDATION_ID
        : parent === "capacity-auto-" + Math.floor(op.at / 900000)),
    "r2_auto_active_operation_required",
  );
}

// Scope validation and ledger reservation share the same storage transaction.
// No network is performed under this transaction and no manual JSON is changed.
export function createAutomaticR2MetadataAuthority(
  storage,
  env,
  { now = Date.now } = {},
) {
  async function call(method, input) {
    const scope = scopeOf(input), closing = method === "close";
    const guarded = {
      transaction: (fn) =>
        storage.transaction(async (tx) => {
          if (!closing) await current(tx, env, scope.parent, now);
          return await fn(tx);
        }),
    };
    const authority = createR2MetadataLeaseAuthority(guarded, {
      accountReference: env.BILLING_ACCOUNT_REFERENCE,
      now,
      enabled: () => enabled(env, now()),
      resources: {
        [input.resourceId]: {
          environment: scope.role,
          bucketName: "xfinder-sites-" + scope.role,
          maxPages: 2,
          maxObjects: 2000,
          leaseMs: 120000,
          costUpperMicroUSD: 1000,
          allowedOperationId: input.operationId,
          notAfterUTC: new Date(now() + 120000).toISOString(),
        },
      },
    });
    return await authority[method](input);
  }
  return Object.fromEntries(
    ["reserve", "consume", "assert", "close"].map(
      (method) => [method, (input) => call(method, input)],
    ),
  );
}

function credentialsReady(env, at) {
  return /^[a-f0-9]{64}$/.test(env.COORDINATOR_SITES_KEY ?? "") &&
    typeof env.COORDINATOR_STAGING_KEY === "string" &&
    new TextEncoder().encode(env.COORDINATOR_STAGING_KEY).length === 43 &&
    [env.COORDINATOR_SITES_EXPIRES_AT, env.COORDINATOR_STAGING_EXPIRES_AT]
      .every((stamp) =>
        Date.parse(stamp) > at && Date.parse(stamp) - at <= 90 * 86400000
      );
}

// Uses only the fixed R7 export routes. Cleanup is a direct authority call, not
// a global Worker fetch back into this DO. Existing key encodings remain distinct.
export function createAutomaticR2MetadataPort(storage, env, {
  authority,
  exportClient = createR2MetadataExportClient,
  now = Date.now,
} = {}) {
  const leases = authority ??
    createAutomaticR2MetadataAuthority(storage, env, { now });
  const ready = () =>
    enabled(env, now()) && credentialsReady(env, now()) &&
    typeof leases?.close === "function" &&
    Object.values(AUTOMATIC_R2_EXPORT_BINDINGS).every((name) =>
      typeof env[name]?.fetch === "function"
    );
  return {
    get supported() {
      return ready();
    },
    async collect({ operationId }) {
      const m = /^capacity-auto-([0-9]{1,16})-cloudflare-resources$/.exec(
        operationId ?? "",
      );
      check(m && ready(), "r2_auto_disabled");
      const parent = "capacity-auto-" + m[1];
      const assertCurrent = () =>
        storage.transaction((tx) => current(tx, env, parent, now));
      await assertCurrent();
      const proof = {
        automaticOperationId: operationId,
        accountId: CAPACITY_ACCOUNT,
        purpose: R2_METADATA_PURPOSE,
        status: "r2_metadata_probe_complete",
        summaries: [],
        closures: [],
        fileBodiesRead: false,
        objectNamesReturned: false,
        policyAdmitted: false,
      };
      for (const role of ["production", "staging"]) {
        await assertCurrent();
        check(ready(), "r2_auto_disabled");
        const resourceId = role + "-sites",
          scope = {
            operationId: "capacity-r2-auto-" + m[1] + "-" + role,
            resourceId,
            purpose: R2_METADATA_PURPOSE,
          };
        let client,
          attempted = false,
          failed = false,
          closed = false,
          failureCode = "r2_auto_source_failed";
        const key = Buffer.from(
          role === "production"
            ? env.COORDINATOR_SITES_KEY
            : env.COORDINATOR_STAGING_KEY,
          role === "production" ? "hex" : "utf8",
        );
        try {
          client = exportClient({
            url: R2_METADATA_ENDPOINTS[role].origin,
            endpointPath: R2_METADATA_ENDPOINTS[role].path,
            resourceId,
            issuerId: role === "production" ? "sites" : "staging",
            key,
            now,
            fetcher: async (url, options) => {
              await assertCurrent();
              check(ready(), "r2_auto_disabled");
              const endpoint = R2_METADATA_ENDPOINTS[role],
                headers = new Headers(options.headers);
              check(
                url === endpoint.origin + endpoint.path &&
                  options.method === "POST" && !headers.has("cookie") &&
                  !headers.has("origin") &&
                  (role !== "production" ||
                    headers.get(R2_METADATA_SELECTOR_HEADER) ===
                      R2_METADATA_SELECTOR),
                "r2_auto_export_scope_rejected",
              );
              const binding = env[AUTOMATIC_R2_EXPORT_BINDINGS[role]];
              return await binding.fetch(
                new Request(url, { ...options, redirect: "manual" }),
              );
            },
          });
          attempted = true;
          const value = await client.scan({ operationId: scope.operationId });
          check(
            value?.executed === true &&
              value.status === "r2_metadata_traversal_complete" &&
              value.resourceId === resourceId &&
              value.bucketName === "xfinder-sites-" + role &&
              value.environment === role &&
              value.listTraversalComplete === true &&
              value.fileBodiesRead === false &&
              value.objectNamesReturned === false &&
              value.policyAdmitted === false && value.classes &&
              Object.keys(value.classes).length === 2 &&
              Object.keys(value.classes).every((name) =>
                ["Standard", "InfrequentAccess"].includes(name)
              ),
            "r2_auto_summary_rejected",
          );
          // Preserve the source's time, including future/stale values for rejection
          // by the policy validator; never replace it with collector completion time.
          proof.summaries.push({
            resourceId,
            operationId: scope.operationId,
            objects: value.objects,
            pages: value.pages,
            observedAt: value.observedAt,
            nonAtomicPagination: value.nonAtomicPagination,
            classes: {
              Standard: {
                objects: value.classes?.Standard?.objects,
                bytes: value.classes?.Standard?.bytes,
              },
              InfrequentAccess: {
                objects: value.classes?.InfrequentAccess?.objects,
                bytes: value.classes?.InfrequentAccess?.bytes,
              },
            },
          });
        } catch (error) {
          failed = true;
          if (
            [
              "r2_auto_summary_rejected",
              "r2_metadata_authority_denied",
              "r2_metadata_result_rejected",
              "r2_metadata_transport_failed",
              "r2_metadata_response_rejected",
              "r2_auto_disabled",
              "r2_auto_active_operation_required",
              "r2_auto_export_scope_rejected",
            ].includes(error?.safeCode)
          ) failureCode = error.safeCode;
        } finally {
          if (attempted) {
            try {
              closed = (await leases.close(scope)).closed === true;
            } catch { /* Retain closure failure. */ }
            proof.closures.push({ resourceId, closed });
          }
          client?.dispose();
          key.fill(0);
        }
        check(
          !failed && closed,
          closed ? failureCode : "r2_auto_closure_pending",
        );
      }
      await assertCurrent();
      check(ready(), "r2_auto_disabled");
      return proof;
    },
  };
}
