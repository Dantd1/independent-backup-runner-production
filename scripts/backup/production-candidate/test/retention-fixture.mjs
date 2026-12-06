import { RETENTION_BUCKETS } from "../retention-review.mjs";
export function retentionFixture(at = Date.parse("2026-12-05T19:00:00Z")) {
  const inventory = {
    observedAt: new Date(at).toISOString(),
    inventoryComplete: true,
    fileBodiesRead: false,
    totalStoredBytes: 3750000000,
    buckets: [
      { bucketName: RETENTION_BUCKETS[0], totalStoredBytes: 850000000 },
      { bucketName: RETENTION_BUCKETS[1], totalStoredBytes: 2900000000 },
    ],
  };
  const profile = {
    accountPartitions: {
      version: 1,
      otherStorageReservedBytes: 1000000000,
      buckets: [{ name: RETENTION_BUCKETS[0], storageCapBytes: 3000000000 }, {
        name: RETENTION_BUCKETS[1],
        storageCapBytes: 5000000000,
      }],
    },
    uploadBytesPerAttempt: 67108864,
    futureRetentionBytes: 2080374784,
    environmentGrowthBytes: Object.fromEntries(
      RETENTION_BUCKETS.map((n) => [n, 1040187392]),
    ),
  };
  return { inventory, profile };
}
