import { createB2Reader } from "../b2.mjs";
import { restoreBatchSnapshot } from "../batches.mjs";
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
try {
  const input = JSON.parse(raw);
  raw = "";
  const destination = createB2Reader(input.config, {
    keys: { Reader: Buffer.from(input.reader, "base64") },
    maxRequests: 4000,
    maxBytes: 256 * 1024 * 1024,
    maxUploadBytes: 1,
    now: () => input.now,
    fetcher: (url, options) => {
      const u = new URL(url);
      return fetch(input.base + u.pathname + u.search, options);
    },
  });
  try {
    const proof = await restoreBatchSnapshot(input.config, {
      destination,
      identities: input.identities,
      manifestRef: input.manifestRef,
      maxCipherBytes: 128 * 1024 * 1024,
      consume: () => {},
    });
    if (proof.recordsVerified !== input.expectedRecords) {
      throw Error("record_count");
    }
    console.log(
      JSON.stringify({
        status: proof.status,
        recordsVerified: proof.recordsVerified,
        packsVerified: proof.packsVerified,
        sourceRequests: 0,
      }),
    );
  } finally {
    destination.close();
  }
} catch {
  console.log(
    JSON.stringify({
      status: "batch_child_restore_failed",
      detailsSuppressed: true,
    }),
  );
  process.exitCode = 1;
}
