import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeR2ClassObservation } from "../r2-class-observation.mjs";

const at = Date.parse("2026-11-30T15:15:47.558Z");
const row = (storageClass = "Standard", extra = {}) => ({
  bucketName: "synthetic-bucket",
  storageClass,
  windowStartUTC: "2026-11-30T14:50:00Z",
  maxPayloadBytes: 100,
  maxMetadataBytes: 2,
  maxObjectCount: 1,
  ...extra,
});
const fixture = (storage = [row()], operations = []) => ({
  status: "r2_class_analytics_observed",
  observedAt: new Date(at).toISOString(),
  sinceUTC: "2026-11-30T14:15:42.007Z",
  untilUTC: "2026-11-30T15:15:42.007Z",
  storage,
  operations,
});

test("zero IA rows do not imply non-standard storage or complete coverage", () => {
  const result = summarizeR2ClassObservation(
    fixture([
      row(),
      row("InfrequentAccess", {
        maxPayloadBytes: 0,
        maxMetadataBytes: 0,
        maxObjectCount: 0,
      }),
    ]),
    at,
  );
  assert.equal(result.zeroOnlyNonStandardRows.length, 1);
  assert.equal(result.nonStandardUsageObserved, false);
  assert.equal(result.operationsEvidenceAbsent, true);
  assert.equal(result.objectInventoryComplete, false);
  assert.equal(result.policyAdmitted, false);
});
for (
  const metric of ["maxPayloadBytes", "maxMetadataBytes", "maxObjectCount"]
) {
  test("non-standard " + metric + " cannot disappear behind zero bytes", () => {
    const result = summarizeR2ClassObservation(
      fixture([
        row("InfrequentAccess", {
          maxPayloadBytes: 0,
          maxMetadataBytes: 0,
          maxObjectCount: 0,
          [metric]: 1,
        }),
      ]),
      at,
    );
    assert.equal(result.nonStandardUsageObserved, true);
  });
}
test("old samples remain old and duplicate windows are not summed", () => {
  const result = summarizeR2ClassObservation(
    fixture([
      row("Standard", { windowStartUTC: "2026-11-30T14:20:00Z" }),
      row("Standard", { windowStartUTC: "2026-11-30T14:30:00Z" }),
    ]),
    at,
  );
  assert.deepEqual(result.bucketsWithOldSamples, ["synthetic-bucket"]);
  assert.equal(result.buckets.length, 1);
  assert.equal(result.buckets[0].latestSampleWindowUTC, "2026-11-30T14:30:00Z");
});
test("empty and saturated analytics never become a live inventory", () => {
  for (const storage of [[], Array.from({ length: 128 }, () => row())]) {
    const result = summarizeR2ClassObservation(fixture(storage), at);
    assert.equal(result.emptyStorage, storage.length === 0);
    assert.equal(result.saturated, storage.length === 128);
    assert.equal(result.allParticipantsVerified, false);
    assert.equal(result.policyAdmitted, false);
  }
});
test("new zero IA sample cannot refresh older nonempty Standard storage", () => {
  const result = summarizeR2ClassObservation(
    fixture([
      row("Standard", { windowStartUTC: "2026-11-30T14:30:00Z" }),
      row("InfrequentAccess", {
        windowStartUTC: "2026-11-30T15:10:00Z",
        maxPayloadBytes: 0,
        maxMetadataBytes: 0,
        maxObjectCount: 0,
      }),
    ]),
    at,
  );
  assert.deepEqual(result.bucketsWithOldSamples, ["synthetic-bucket"]);
  assert.equal(result.buckets[0].latestSampleWindowUTC, "2026-11-30T14:30:00Z");
});
test("positive non-standard requests remain a warning with empty storage", () => {
  const result = summarizeR2ClassObservation(
    fixture([], [{
      bucketName: "synthetic-bucket",
      storageClass: "InfrequentAccess",
      requests: 1,
    }]),
    at,
  );
  assert.equal(result.nonStandardUsageObserved, true);
});
test("invalid or stale observations are rejected without date renewal", () => {
  for (
    const value of [
      { ...fixture(), observedAt: "2026-11-30T14:00:00Z" },
      { ...fixture(), observedAt: "2026-11-30T16:00:00Z" },
      fixture([row("Standard", { maxObjectCount: -1 })]),
      fixture([row("Standard", { windowStartUTC: "2026-11-30T16:00:00Z" })]),
    ]
  ) assert.throws(() => summarizeR2ClassObservation(value, at));
});
