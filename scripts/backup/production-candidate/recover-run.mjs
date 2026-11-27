import { open, readFile } from "node:fs/promises";
import { preflightCandidate } from "./policy.mjs";
import { requireSafe as check } from "./http.mjs";
import { createB2Reader } from "./b2.mjs";
import {
  openRecoveryCache,
  prepareBatchRecoveryCache,
} from "./recovery-cache.mjs";
import { restoreCachedCompleteProductionArchive } from "./production-complete-recovery.mjs";

const [command, input, receipt] = process.argv.slice(2);
let output, reader, key;
try {
  check(
    ["prepare-cache", "restore-cache"].includes(command) && input && receipt,
    "production_recovery_arguments_required",
  );
  const { config, recovery, execution } = JSON.parse(
    await readFile(input, "utf8"),
  );
  output = await open(receipt, "wx", 0o600);
  await output.writeFile(
    JSON.stringify({ status: "recovery_started", command }) + "\n",
  );
  await output.sync();
  check(
    /^AGE-SECRET-KEY-/.test(process.env.PRODUCTION_RECOVERY_IDENTITY || ""),
    "production_recovery_identity_required",
  );
  const cache = await openRecoveryCache(config, {
    directory: recovery.directory,
    maxStoredBytes: recovery.maxStoredBytes,
  });
  const options = {
    cache,
    identities: [process.env.PRODUCTION_RECOVERY_IDENTITY],
    manifestRef: recovery.manifestRef,
    maxCipherBytes: recovery.maxCipherBytes,
  };
  let result;
  if (command === "prepare-cache") {
    check(
      preflightCandidate(config).status === "preparation_contract_verified",
      "production_recovery_capacity_required",
    );
    const a = execution?.approval;
    check(
      a?.approved === true && a.environment === "production" &&
        a.operation === command &&
        a.projectRef === config.anchors.production.projectRef &&
        Date.parse(a.expiresAt) > Date.now() &&
        Date.parse(a.expiresAt) - Date.now() <= 1800000,
      "production_recovery_read_approval_required",
    );
    check(
      typeof process.env.PRODUCTION_B2_READER === "string",
      "production_recovery_reader_required",
    );
    key = Buffer.from(process.env.PRODUCTION_B2_READER);
    reader = createB2Reader(config, {
      keys: { Reader: key },
      maxRequests: recovery.window.maxRequestsForDay,
      maxBytes: recovery.window.maxBytesForDay,
      maxUploadBytes: 1,
      timeoutMs: 45000,
    });
    result = await prepareBatchRecoveryCache(config, {
      ...options,
      source: reader,
      window: recovery.window,
    });
  } else {
    // The final pass cannot recover a missing byte from any remote origin.
    globalThis.fetch = async () => {
      throw Error("offline_recovery_network_denied");
    };
    result = await restoreCachedCompleteProductionArchive(config, options);
  }
  await output.writeFile(JSON.stringify(result) + "\n");
  await output.sync();
  console.log(
    JSON.stringify({
      status: result.status,
      networkRequests: result.networkRequests,
      fullServiceRpoRtoCertified: false,
    }),
  );
} catch (error) {
  const code = /^[a-z_]{1,96}$/.test(error.safeCode || "")
    ? error.safeCode
    : "production_recovery_failed_details_suppressed";
  console.log(
    JSON.stringify({
      status: "blocked",
      code,
      fullServiceRpoRtoCertified: false,
    }),
  );
  process.exitCode = 1;
} finally {
  reader?.close();
  key?.fill(0);
  await output?.close();
}
