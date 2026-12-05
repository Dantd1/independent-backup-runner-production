import { requireSafe as check } from "./http.mjs";
import { validateAutomaticCapacity } from "./automatic-dispatch.mjs";
import { CAPTURE_PAYLOAD_UPLOAD_BYTES } from "./capture-limits.mjs";
import { productionContract } from "./policy.mjs";
import { storagePartitionCap } from "../account-partitions.mjs";

const partitionView = (policy) =>
  JSON.stringify({
    version: policy.version,
    otherStorageReservedBytes: policy.otherStorageReservedBytes,
    buckets: policy.buckets.map(({ name, storageCapBytes }) => ({
      name,
      storageCapBytes,
    })).sort((a, b) => a.name.localeCompare(b.name)),
  });

// Provider observations come from the authority, never from re-dating E1 input.
export function prepareAutomaticInput(input, capacity, at = Date.now()) {
  validateAutomaticCapacity(capacity, at);
  check(
    input?.config && input?.execution?.limits && !input.syntheticConfiguration,
    "automatic_input_required",
  );
  // Account partitions are installed static bounds, not a provider observation.
  // Validate them before any recurring claim; never replace them with a quota
  // snapshot that intentionally carries only current inventory and allowances.
  const contract = productionContract(input.config.anchors);
  const names = [contract.production.b2Name, contract.staging.b2Name];
  const partitions = input.config.quota?.accountPartitions;
  storagePartitionCap(partitions, contract.production.b2Name, names);
  if (capacity.quota.accountPartitions !== undefined) {
    storagePartitionCap(
      capacity.quota.accountPartitions,
      contract.production.b2Name,
      names,
    );
    check(
      partitionView(partitions) ===
        partitionView(capacity.quota.accountPartitions),
      "automatic_partition_policy_drift",
    );
  }
  const result = structuredClone(input);
  result.config.quota = {
    ...structuredClone(capacity.quota),
    accountPartitions: structuredClone(partitions),
  };
  result.execution.retainUntil = new Date(at + 30 * 86400000).toISOString();
  const limits = result.execution.limits;
  limits.maxUploadBytes = Math.min(
    limits.maxUploadBytes,
    CAPTURE_PAYLOAD_UPLOAD_BYTES,
  );
  limits.maxDestinationBytes = Math.min(
    limits.maxDestinationBytes,
    872 * 1048576,
  );
  check(limits.sourceLimits, "automatic_source_limits_required");
  limits.sourceLimits.maxBytes = Math.min(
    limits.sourceLimits.maxBytes,
    64 * 1048576,
  );
  limits.sourceLimits.maxRequests = Math.min(
    limits.sourceLimits.maxRequests,
    1024,
  );
  // Validate actual native dump setting before claiming; no unbounded fallback.
  check(
    Number.isSafeInteger(limits.maxDumpBytes) && limits.maxDumpBytes > 0,
    "automatic_dump_limit_required",
  );
  limits.maxDumpBytes = Math.min(limits.maxDumpBytes, 64 * 1048576);
  for (
    const n of [
      limits.maxUploadBytes,
      limits.maxDestinationBytes,
      limits.sourceLimits.maxBytes,
      limits.sourceLimits.maxRequests,
    ]
  ) {
    check(Number.isSafeInteger(n) && n > 0, "automatic_profile_invalid");
  }
  return result;
}
