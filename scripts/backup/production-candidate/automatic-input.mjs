import { requireSafe as check } from "./http.mjs";
import { validateAutomaticCapacity } from "./automatic-dispatch.mjs";
import { CAPTURE_PAYLOAD_UPLOAD_BYTES } from "./capture-limits.mjs";

// Provider observations come from the authority, never from re-dating E1 input.
export function prepareAutomaticInput(input, capacity, at = Date.now()) {
  validateAutomaticCapacity(capacity, at);
  check(
    input?.config && input?.execution?.limits && !input.syntheticConfiguration,
    "automatic_input_required",
  );
  const result = structuredClone(input);
  result.config.quota = structuredClone(capacity.quota);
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
