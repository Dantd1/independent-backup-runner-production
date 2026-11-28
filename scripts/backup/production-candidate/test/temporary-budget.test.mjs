import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "../fixture.mjs";
import { capacityDecision } from "../policy.mjs";
const now = Date.parse("2026-11-28T10:00:00Z");
function paid() {
  const q = fixture(now).quota;
  q.b2.downloadCapUSD = 1;
  q.temporaryPaidBudget = {
    approved: true,
    quotaDayUTC: "2026-11-28",
    expiresAt: "2026-11-29T00:00:00Z",
    reference: "explicit one-day recovery authorization",
    authorizedAdditionalBytes: 5000000000,
    remainingAdditionalBytes: 5000000000,
    maxCostUSD: 1,
    costUsedUpperUSD: 0,
  };
  return q;
}
test("zero-spend default stays closed to unapproved paid caps", () => {
  const q = fixture(now).quota;
  assert.equal(capacityDecision(q, now).allowed, true);
  assert.equal(capacityDecision(q, now).paidUsageAuthorized, false);
  q.b2.downloadCapUSD = 1;
  assert.ok(
    capacityDecision(q, now).reasons.includes("zero_spend_caps_required"),
  );
});
test("explicit day-scoped budget permits bounded paid download only", () => {
  const q = paid();
  assert.equal(capacityDecision(q, now).allowed, true);
  assert.equal(capacityDecision(q, now).paidUsageAuthorized, true);
  for (
    const patch of [
      { approved: false },
      { quotaDayUTC: "2026-11-27" },
      { expiresAt: "2026-11-28T09:59:59Z" },
      { expiresAt: "2026-11-29T00:00:01Z" },
      { expiresAt: "invalid" },
      { maxCostUSD: 1.01 },
      { maxCostUSD: 0 },
      { costUsedUpperUSD: 0.99 },
      { authorizedAdditionalBytes: 5000000001 },
      { authorizedAdditionalBytes: 4000000000 },
      { remainingAdditionalBytes: 99999 },
      { reference: "" },
    ]
  ) {
    const bad = paid();
    Object.assign(bad.temporaryPaidBudget, patch);
    assert.equal(capacityDecision(bad, now).allowed, false);
  }
  for (const patch of [{ storageCapUSD: 0.01 }, { downloadCapUSD: 1.01 }]) {
    const bad = paid();
    Object.assign(bad.b2, patch);
    assert.equal(capacityDecision(bad, now).allowed, false);
  }
});
test("paid allowance cannot bypass other resource guards or rollover", () => {
  const q = paid();
  q.storedBytes = 9000000000;
  assert.ok(
    capacityDecision(q, now).reasons.includes(
      "retention_exceeds_capacity_guard",
    ),
  );
  const stale = paid();
  assert.equal(
    capacityDecision(stale, Date.parse("2026-11-29T00:00:00Z")).allowed,
    false,
  );
  const missing = { temporaryPaidBudget: paid().temporaryPaidBudget };
  assert.equal(capacityDecision(missing, now).allowed, false);
});
