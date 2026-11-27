import { createB2Reader } from "../b2.mjs";
import { restoreEncryptedArchive } from "../archive.mjs";
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
try {
  const input = JSON.parse(raw);
  raw = "";
  const destination = createB2Reader(input.config, {
    keys: {
      Reader: Buffer.from(input.reader, "base64"),
    },
    maxRequests: 30,
    maxBytes: 1000000,
    maxUploadBytes: 1000000,
    now: () => input.now,
    fetcher: (url, options) => {
      const u = new URL(url);
      return fetch(input.base + u.pathname + u.search, options);
    },
  });
  let count = 0;
  try {
    const result = await restoreEncryptedArchive(input.config, {
      destination,
      identity: input.identity,
      manifestName: input.manifestName,
      maxCipherBytes: 1000000,
      maxObjects: 10,
      consume: (bytes, metadata) => {
        const valid = metadata.kind === "database"
          ? bytes.subarray(0, 5).toString() === "PGDMP"
          : metadata.kind === "kv" &&
              metadata.item?.name === "backup:environment"
          ? JSON.parse(bytes).environment === "production"
          : bytes.equals(Buffer.from("abc"));
        if (!valid) {
          throw Error("synthetic_content_mismatch");
        }
        count++;
      },
    });
    console.log(
      JSON.stringify({
        status: result.status,
        recordsVerified: count,
        sourceRequests: 0,
      }),
    );
  } finally {
    destination.close();
  }
} catch {
  console.log(
    JSON.stringify({
      status: "synthetic_child_restore_failed",
      detailsSuppressed: true,
    }),
  );
  process.exitCode = 1;
}
