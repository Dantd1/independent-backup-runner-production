import test from "node:test";
import assert from "node:assert/strict";
import {
  requireRetentionFits,
  RETENTION_BUCKETS,
  retentionSummaryFromError,
  reviewRetentionProjection,
  summarizeRetentionInventory,
} from "../retention-review.mjs";
import { retentionFixture } from "./retention-fixture.mjs";
const at = Date.parse("2026-12-05T19:00:00Z");
test("3/5 envelope fits the illustrative 2.9GB staging inventory without increasing the global guard", () => {
  const f = retentionFixture(),
    before = structuredClone(f),
    r = reviewRetentionProjection(f.inventory, f.profile, at);
  requireRetentionFits(r);
  assert.equal(r.fits, true);
  assert.equal(r.accountGuardBytes, 9000000000);
  assert.equal(r.capacityAdmitted, false);
  assert.deepEqual(f, before);
});
test("4/4 refusal includes precise safe bytes and does not admit or expose catalogs", () => {
  const f = retentionFixture();
  f.profile.accountPartitions.buckets.forEach((b) =>
    b.storageCapBytes = 4000000000
  );
  f.inventory.secret = "must_not_appear";
  f.inventory.buckets[1].files = ["private-path"];
  const r = reviewRetentionProjection(f.inventory, f.profile, at);
  let e;
  try {
    requireRetentionFits(r);
  } catch (x) {
    e = x;
  }
  assert.equal(e.safeCode, "capacity_environment_retention_exceeds_guard");
  const s = retentionSummaryFromError(e);
  assert.equal(s.buckets[1].headroomBytes, -7296256);
  assert(!JSON.stringify(s).includes("must_not_appear"));
  assert(!JSON.stringify(s).includes("private-path"));
  s.buckets[1].totalStoredBytes = 0;
  assert.equal(
    retentionSummaryFromError(e).buckets[1].totalStoredBytes,
    2900000000,
  );
});
test("forged error payload is never promoted to a trusted retention summary", () => {
  assert.equal(
    retentionSummaryFromError({
      safeCode: "capacity_environment_retention_exceeds_guard",
      retentionSummary: { secret: "untrusted" },
    }),
    undefined,
  );
  assert.throws(() => requireRetentionFits({ fits: true }));
});
test("stale cache stays dated and diagnostic instead of becoming a current admission", () => {
  const f = retentionFixture();
  f.inventory.observedAt = new Date(at - 86400000).toISOString();
  const s = summarizeRetentionInventory(f.inventory, at);
  assert.equal(s.observationCurrent, false);
  assert.equal(s.observedAt, f.inventory.observedAt);
});
for (
  const [name, edit] of [
    ["missing policy", (f) => delete f.profile.accountPartitions],
    [
      "oversized combined partitions",
      (f) =>
        f.profile.accountPartitions.buckets[0].storageCapBytes = 4000000000,
    ],
    [
      "third bucket",
      (f) =>
        f.inventory.buckets.push({
          bucketName: "foreign",
          totalStoredBytes: 1,
        }),
    ],
    [
      "duplicate bucket",
      (f) => f.inventory.buckets[1].bucketName = RETENTION_BUCKETS[0],
    ],
    ["total mismatch", (f) => f.inventory.totalStoredBytes++],
    ["growth mismatch", (f) => f.profile.futureRetentionBytes++],
    ["unaccounted growth", (f) => f.profile.environmentGrowthBytes.other = 0],
    ["file bodies", (f) => f.inventory.fileBodiesRead = true],
    [
      "non-string observation",
      (f) => f.inventory.observedAt = 0,
    ],
    [
      "future observation",
      (f) => f.inventory.observedAt = new Date(at + 1).toISOString(),
    ],
  ]
) {
  test(`invalid projection rejects ${name}`, () => {
    const f = retentionFixture();
    edit(f);
    assert.throws(() => reviewRetentionProjection(f.inventory, f.profile, at));
  });
}
test("exact partition boundary admits and one byte beyond refuses", () => {
  const f = retentionFixture();
  const cap = f.profile.accountPartitions.buckets[1].storageCapBytes,
    n = cap - f.profile.environmentGrowthBytes[RETENTION_BUCKETS[1]] -
      f.profile.uploadBytesPerAttempt;
  f.inventory.buckets[1].totalStoredBytes = n;
  f.inventory.totalStoredBytes = n + 850000000;
  requireRetentionFits(reviewRetentionProjection(f.inventory, f.profile, at));
  f.inventory.buckets[1].totalStoredBytes++;
  f.inventory.totalStoredBytes++;
  assert.throws(() =>
    requireRetentionFits(reviewRetentionProjection(f.inventory, f.profile, at))
  );
});
