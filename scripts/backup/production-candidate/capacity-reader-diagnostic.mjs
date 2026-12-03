import {
  normalizeCloudflareCapacityToken,
  verifyCloudflareCapacityReader,
} from "./cloudflare-capacity-reader.mjs";
import { requireSafe as check } from "./http.mjs";

// A provider failure must not force another paste of an unstored credential.
// The caller seals to the existing recipient; never to plaintext/DPAPI alone.
export async function diagnoseCapacityReader(value, {
  sealPending,
  onProgress = () => {},
  ...options
} = {}) {
  const token = normalizeCloudflareCapacityToken(value);
  check(typeof sealPending === "function", "capacity_pending_cipher_required");
  await sealPending(token);
  try {
    const verified = await verifyCloudflareCapacityReader(token, {
      ...options,
      onProgress,
    });
    return {
      status: "reader_checks_passed",
      pendingCipherStored: true,
      verified,
    };
  } catch (error) {
    const code = /^[a-z_]{1,100}$/.test(error.safeCode ?? "")
      ? error.safeCode
      : "capacity_reader_diagnostic_failed";
    return {
      status: "reader_diagnostic_pending",
      pendingCipherStored: true,
      code,
      ...(error.diagnostic ? { diagnostic: error.diagnostic } : {}),
    };
  }
}
