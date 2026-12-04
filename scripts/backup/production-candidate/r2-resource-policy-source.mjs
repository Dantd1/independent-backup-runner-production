import { CAPACITY_ACCOUNT } from "./cloudflare-capacity-reader.mjs";
import { R2_METADATA_PURPOSE } from "./r2-metadata-protocol.mjs";
import { requireSafe as check } from "./http.mjs";
import {
  capacityExecutionEnabled,
  capacityOperationEnabled,
} from "./capacity-validation-scope.mjs";

const fresh = (stamp, at) =>
  Number.isFinite(Date.parse(stamp)) &&
  Date.parse(stamp) <= at && at - Date.parse(stamp) <= 1800000;
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const slotFor = (id) =>
  /^capacity-auto-([0-9]{1,16})-cloudflare-resources$/.exec(id ?? "")?.[1];

// A trusted automatic collector must attest scope and closure. R7's historical
// manual proof, a panel snapshot or a request body cannot supply this port.
export function r2ResourcePolicyFromTraversal(
  value,
  operationId,
  at = Date.now(),
) {
  const slot = slotFor(operationId);
  check(
    slot && value?.automaticOperationId === operationId &&
      value.accountId === CAPACITY_ACCOUNT &&
      value.purpose === R2_METADATA_PURPOSE &&
      value.status === "r2_metadata_probe_complete" &&
      value.fileBodiesRead === false &&
      value.objectNamesReturned === false && value.policyAdmitted === false &&
      Array.isArray(value.summaries) && value.summaries.length === 2 &&
      Array.isArray(value.closures) && value.closures.length === 2,
    "r2_resource_automatic_scope_required",
  );
  const resources = [];
  for (const role of ["production", "staging"]) {
    const resourceId = role + "-sites",
      summaries = value.summaries.filter((r) => r.resourceId === resourceId),
      closures = value.closures.filter((r) => r.resourceId === resourceId);
    check(
      summaries.length === 1 && closures.length === 1 &&
        closures[0].closed === true,
      "r2_resource_complete_closed_pair_required",
    );
    const s = summaries[0],
      standard = s.classes?.Standard,
      ia = s.classes?.InfrequentAccess;
    check(
      s.operationId === "capacity-r2-auto-" + slot + "-" + role &&
        fresh(s.observedAt, at) && s.nonAtomicPagination === true &&
        count(s.objects) && s.objects <= 2000 && Number.isInteger(s.pages) &&
        s.pages >= 1 && s.pages <= 2 &&
        s.classes && Object.keys(s.classes).length === 2 &&
        Object.keys(s.classes).every((k) =>
          ["Standard", "InfrequentAccess"].includes(k)
        ) &&
        [standard?.objects, standard?.bytes, ia?.objects, ia?.bytes].every(
          count,
        ) &&
        standard.objects + ia.objects === s.objects,
      "r2_resource_summary_required",
    );
    // A zero-byte IA object still invalidates a Standard-only forecast.
    check(ia.objects === 0 && ia.bytes === 0, "r2_resource_nonstandard_class");
    resources.push({
      resourceId,
      objects: s.objects,
      pages: s.pages,
      standardBytes: standard.bytes,
      observedAt: s.observedAt,
    });
  }
  const observedAt = new Date(
    Math.min(...resources.map((r) => Date.parse(r.observedAt))),
  ).toISOString();
  return {
    verified: true,
    allParticipantsIncluded: true,
    observedAt,
    panel: {
      accountId: CAPACITY_ACCOUNT,
      observedAt,
      r2StorageClass: "standard",
    },
    resources,
    policyAdmitted: false,
    nonAtomicPagination: true,
  };
}

export function createR2ResourcePolicySource(
  env,
  { metadata, now = Date.now } = {},
) {
  const enabled = () =>
    [
      "R2_RESOURCE_POLICY_COLLECTION_ENABLED",
      "R2_METADATA_COORDINATION_ENABLED",
    ]
      .every((name) => env[name] === "true") &&
    capacityExecutionEnabled(env, now()) &&
    metadata?.supported === true && typeof metadata.collect === "function";
  return {
    get supported() {
      return enabled();
    },
    async collect({ operationId }) {
      check(
        enabled() && slotFor(operationId) &&
          capacityOperationEnabled(env, operationId, now()),
        "r2_resource_collection_disabled",
      );
      let value;
      try {
        value = await metadata.collect({ operationId });
      } catch {
        check(false, "r2_resource_metadata_collection_failed");
      }
      check(
        enabled() && capacityOperationEnabled(env, operationId, now()),
        "r2_resource_collection_disabled",
      );
      return r2ResourcePolicyFromTraversal(value, operationId, now());
    },
  };
}
