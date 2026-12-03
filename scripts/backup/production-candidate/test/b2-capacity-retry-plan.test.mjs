import { test } from "node:test";
import assert from "node:assert/strict";
import { planB2CapacityRetry } from "../b2-capacity-retry-plan.mjs";
const at = Date.parse("2026-11-30T11:40:00Z");
const receipt = () => ({
  status: "pending_inspect_before_retry",
  phase: "escrow_and_recovery",
  rollback: { newKeyRevoked: true, installed: false },
  inventory: {
    observedAt: "2026-11-30T11:22:12.328Z",
    inventoryComplete: true,
    fileBodiesRead: false,
  },
  b2Requests: 34,
  sessionReservedUpperMicroUSD: 898,
  expiresAt: "2027-02-28T11:21:12.014Z",
});
test("receipt fixes cumulative budget/calls/expiry without using registry query rows", () => {
  const r = receipt(),
    registryRows = [{ id: "central", provider_credential_id: null }];
  const p = planB2CapacityRetry(r, at);
  assert.equal(p.reservation, 226);
  assert.equal(p.accumulatedReservation, 1124);
  assert.equal(p.maxRequests, 66);
  assert.equal(p.maximumExpiryUTC, r.expiresAt);
  assert.equal(p.inventory.observedAt, r.inventory.observedAt);
  assert.throws(
    () => planB2CapacityRetry(registryRows, at),
    /b2_capacity_retry_receipt_required/,
  );
});
test("unknown, used, unrevoked or future receipts cannot be retried", () => {
  for (
    const change of [
      { rollback: { newKeyRevoked: false, installed: false } },
      { rollback: { newKeyRevoked: true, installed: true } },
      { b2Requests: 35 },
      { sessionReservedUpperMicroUSD: 2000 },
      { phase: "preflight" },
      {
        inventory: {
          observedAt: "2026-11-30T12:00:00Z",
          inventoryComplete: true,
          fileBodiesRead: false,
        },
      },
    ]
  ) assert.throws(() => planB2CapacityRetry({ ...receipt(), ...change }, at));
});

test("expired inventory requires a fresh bounded scan without redating the old receipt", () => {
  const r = receipt(),
    p = planB2CapacityRetry(r, Date.parse("2026-11-30T11:55:00Z"));
  assert.equal(p.requiresFreshInventory, true);
  assert.equal(p.maxDownloadBytes, 32 * 1048576);
  assert.equal(p.reservation, 541);
  assert.equal(p.accumulatedReservation, 1439);
  assert.equal(p.maxRequests, 66);
  assert.equal(p.inventory.observedAt, r.inventory.observedAt);
});
