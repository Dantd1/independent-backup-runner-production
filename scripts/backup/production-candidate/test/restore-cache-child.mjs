import {
  openRecoveryCache,
  restoreCachedBatchSnapshot,
} from "../recovery-cache.mjs";
let raw = "", networkCalls = 0;
globalThis.fetch = () => {
  networkCalls++;
  throw Error("offline_network_forbidden");
};
try {
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (raw.length > 65536) throw Error("input_limit");
  }
  const input = JSON.parse(raw);
  raw = "";
  const cache = await openRecoveryCache(input.config, {
    directory: input.directory,
    maxStoredBytes: 4 * 1024 * 1024,
  });
  const restored = await restoreCachedBatchSnapshot(input.config, {
    cache,
    identities: input.identities,
    manifestRef: input.manifestRef,
    maxCipherBytes: 8 * 1024 * 1024,
    now: input.now,
    consume: () => {},
  });
  if (
    restored.recordsVerified !== input.expectedRecords || networkCalls !== 0
  ) throw Error("offline_validation_failed");
  console.log(
    JSON.stringify({
      status: restored.status,
      recordsVerified: restored.recordsVerified,
      networkRequests: networkCalls,
    }),
  );
} catch {
  console.log(
    JSON.stringify({
      status: "offline_cache_child_failed",
      detailsSuppressed: true,
    }),
  );
  process.exitCode = 1;
}
