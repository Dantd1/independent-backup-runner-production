import { requireSafe as check } from "./http.mjs";
import {
  downloadCostUpperMicroUSD,
  uploadStorageReserveMicroUSD,
} from "./monthly-budget.mjs";

// Public receipt planning happens before protected input, not after decryption.
export function planB2CapacityRetry(receipt, at = Date.now()) {
  const seen = Date.parse(receipt?.inventory?.observedAt),
    expiry = Date.parse(receipt?.expiresAt);
  check(
    receipt?.status === "pending_inspect_before_retry" &&
      receipt.phase === "escrow_and_recovery" &&
      receipt.rollback?.newKeyRevoked === true &&
      receipt.rollback.installed === false &&
      receipt.inventory?.inventoryComplete === true &&
      receipt.inventory.fileBodiesRead === false &&
      receipt.b2Requests === 34 &&
      receipt.sessionReservedUpperMicroUSD === 898 &&
      Number.isFinite(seen) && seen <= at &&
      Number.isFinite(expiry) && expiry > at,
    "b2_capacity_retry_receipt_required",
  );
  const requiresFreshInventory = at - seen >= 1800000;
  const maxDownloadBytes = (requiresFreshInventory ? 32 : 2) * 1048576,
    maxUploadBytes = 1048576;
  const reservation = downloadCostUpperMicroUSD(maxDownloadBytes) +
    uploadStorageReserveMicroUSD(maxUploadBytes) + 100;
  const priorReserved = receipt.sessionReservedUpperMicroUSD;
  check(
    Number.isSafeInteger(reservation) && reservation + priorReserved <= 2000,
    "b2_capacity_retry_budget_rejected",
  );
  return {
    priorCalls: receipt.b2Requests,
    maxRequests: 100 - receipt.b2Requests,
    priorReserved,
    reservation,
    accumulatedReservation: priorReserved + reservation,
    maxDownloadBytes,
    requiresFreshInventory,
    maxUploadBytes,
    maximumExpiryUTC: receipt.expiresAt,
    inventory: receipt.inventory,
    inventoryValidUntilUTC: new Date(seen + 1800000).toISOString(),
  };
}
