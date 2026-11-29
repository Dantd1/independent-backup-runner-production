import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import {
  assertMetadataOnly,
  productionContract,
  temporaryPaidBudgetValid,
  validateBindings,
} from "./policy.mjs";
import {
  restoreBatchSnapshot,
  restoreStagingBatchSnapshot,
} from "./batches.mjs";
import { stagingArchiveTarget } from "./staging-target.mjs";
import { requireSafe as check } from "./http.mjs";

const CONTROL_BYTES = 65536, DAY = 86400000;
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const fail = (code) => Object.assign(Error(code), { safeCode: code });

// Only backup ciphertext and nonsecret scope/usage controls are persisted.
// Private identities and source/B2 credentials never enter this object.
export async function openRecoveryCache(
  config,
  { directory, maxStoredBytes } = {},
) {
  const c = productionContract(config.anchors);
  validateBindings(c, config.observed);
  return openCacheForTarget(c.production, { directory, maxStoredBytes });
}

export async function openStagingRecoveryCache(target, options) {
  return openCacheForTarget(stagingArchiveTarget(target), options);
}

async function openCacheForTarget(p, { directory, maxStoredBytes } = {}) {
  check(
    path.isAbsolute(directory || "") && count(maxStoredBytes) &&
      maxStoredBytes > 0 && maxStoredBytes <= 9e9,
    "recovery_cache_inputs_rejected",
  );
  const root = path.resolve(directory);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const safeRoot = async () =>
    check(
      !(await lstat(root)).isSymbolicLink() &&
        await realpath(root) === root,
      "recovery_cache_root_rejected",
    );
  await safeRoot();
  const scope = JSON.stringify({
    environment: p.environment,
    projectRef: p.projectRef,
    cfAccount: p.cfAccount,
    r2Bucket: p.r2Bucket,
    kvNamespace: p.kvNamespace,
    b2BucketId: p.b2BucketId,
    b2Name: p.b2Name,
    prefix: p.prefix,
  });
  function file(name) {
    check(
      /^(?:[a-f0-9]{64}\.age|[a-f0-9-]{36}\.part|scope\.json|window-\d{4}-\d{2}-\d{2}\.json|window\.lock)$/
        .test(name),
      "recovery_cache_filename_rejected",
    );
    return path.join(root, name);
  }
  async function read(name, maximum) {
    await safeRoot();
    let before;
    try {
      before = await lstat(file(name));
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
    check(
      before.isFile() && !before.isSymbolicLink() && before.nlink === 1 &&
        before.size <= maximum,
      "recovery_cache_entry_rejected",
    );
    const fd = await open(
      file(name),
      constants.O_RDONLY | (constants.O_NOFOLLOW || 0),
    );
    try {
      const after = await fd.stat();
      check(
        after.ino === before.ino && after.dev === before.dev &&
          after.size === before.size,
        "recovery_cache_entry_changed",
      );
      return await fd.readFile();
    } finally {
      await fd.close();
    }
  }
  async function used() {
    await safeRoot();
    let total = 0;
    for (const name of await readdir(root)) {
      const entry = await lstat(file(name));
      check(
        entry.isFile() && !entry.isSymbolicLink() && entry.nlink === 1,
        "recovery_cache_entry_rejected",
      );
      total += entry.size;
    }
    return total;
  }
  async function save(name, bytes) {
    const previous = await read(name, maxStoredBytes);
    // Include the temporary file while the old control file still exists.
    check(
      await used() + bytes.length <= maxStoredBytes,
      "recovery_cache_space_limit",
    );
    previous?.fill(0);
    const temp = randomUUID() + ".part",
      fd = await open(file(temp), "wx", 0o600);
    try {
      await fd.writeFile(bytes);
      await fd.sync();
      await fd.close();
      await rename(file(temp), file(name));
    } finally {
      await fd.close().catch(() => {});
      await unlink(file(temp)).catch((e) => {
        if (e.code !== "ENOENT") throw e;
      });
    }
  }
  async function lock(fn) {
    await safeRoot();
    let fd;
    try {
      fd = await open(file("window.lock"), "wx", 0o600);
    } catch (e) {
      if (e.code === "EEXIST") throw fail("recovery_cache_busy");
      throw e;
    }
    try {
      return await fn();
    } finally {
      await fd.close();
      await unlink(file("window.lock"));
    }
  }
  await lock(async () => {
    const value = await read("scope.json", 8192);
    if (value) {
      check(value.toString("utf8") === scope, "recovery_cache_scope_mismatch");
    } else await save("scope.json", Buffer.from(scope));
  });
  function key(ref) {
    check(
      ref && typeof ref.name === "string" && ref.name.startsWith(p.prefix) &&
        /^(?:packs\/[a-zA-Z0-9_-]{1,64}\/[a-f0-9]{64}\.age|snapshots\/[a-f0-9-]{36}\/manifest\.age)$/
          .test(ref.name.slice(p.prefix.length)) &&
        typeof ref.fileId === "string" && ref.fileId.length > 0 &&
        ref.fileId.length <= 512 &&
        !/[\u0000-\u001f]/.test(ref.fileId) && count(ref.size) &&
        ref.size > 0 && ref.size <= 80 * 1024 * 1024,
      "recovery_cache_reference_rejected",
    );
    return createHash("sha256").update(
      JSON.stringify([scope, ref.name, ref.fileId, ref.size]),
    ).digest("hex") + ".age";
  }
  async function getVersion(ref, limit) {
    check(count(limit) && limit >= ref.size, "recovery_cache_read_limit");
    const bytes = await read(key(ref), ref.size);
    check(bytes && bytes.length === ref.size, "recovery_cache_miss");
    return bytes;
  }
  return Object.freeze({
    getVersion,
    async assertSpaceFor(ref) {
      key(ref);
      check(
        await used() + ref.size + 16384 <= maxStoredBytes,
        "recovery_cache_space_limit",
      );
    },
    async has(ref) {
      const bytes = await read(key(ref), ref.size);
      if (!bytes) return false;
      check(bytes.length === ref.size, "recovery_cache_size_changed");
      bytes.fill(0);
      return true;
    },
    async storeVerified(ref, bytes) {
      check(
        Buffer.isBuffer(bytes) && bytes.length === ref.size,
        "recovery_cache_size_changed",
      );
      await save(key(ref), bytes);
    },
    lock,
    readControl: (name) => read(name, 8192),
    writeControl: (name, value) =>
      save(name, Buffer.from(JSON.stringify(value))),
  });
}

function gate(window, now) {
  assertMetadataOnly(window);
  const time = Date.parse(window?.observedAtUTC),
    day = new Date(now).toISOString().slice(0, 10);
  check(
    (window?.zeroSpendCapsVerified === true ||
      temporaryPaidBudgetValid(window?.paidQuota, now) &&
        window.maxBytesForDay <= window.paidQuota.downloadRemainingBytes) &&
      Number.isFinite(time) &&
      time <= now && now - time <= 1800000 &&
      new Date(time).toISOString().slice(0, 10) === day &&
      count(window.maxBytesForDay) && window.maxBytesForDay > CONTROL_BYTES &&
      window.maxBytesForDay <= 1e9 && count(window.maxRequestsForDay) &&
      window.maxRequestsForDay >= 2 && window.maxRequestsForDay <= 2000,
    "recovery_window_not_current",
  );
  return day;
}

// No application writes: restore's consumer is deliberately a no-op. Its normal
// integrity checks validate each pack before ciphertext is committed to cache.
export async function prepareBatchRecoveryCache(
  config,
  options,
) {
  return prepareCache(config, options, restoreBatchSnapshot);
}

export async function prepareStagingBatchRecoveryCache(target, options) {
  return prepareCache(
    stagingArchiveTarget(target),
    options,
    restoreStagingBatchSnapshot,
  );
}

async function prepareCache(
  config,
  {
    cache,
    source,
    identities,
    manifestRef,
    maxCipherBytes,
    window,
    now = Date.now,
  } = {},
  restore,
) {
  const clock = typeof now === "function" ? now : () => now;
  const day = gate(window, clock()), pending = new Map();
  check(
    typeof source?.getVersion === "function" &&
      typeof source?.usage === "function",
    "recovery_reader_required",
  );
  return await cache.lock(async () => {
    const name = "window-" + day + ".json", raw = await cache.readControl(name);
    const ledger = raw ? JSON.parse(raw) : {
      day,
      maxBytes: window.maxBytesForDay,
      maxRequests: window.maxRequestsForDay,
      chargedBytes: 0,
      chargedRequests: 0,
    };
    check(
      ledger.day === day && ledger.maxBytes === window.maxBytesForDay &&
        ledger.maxRequests === window.maxRequestsForDay &&
        count(ledger.chargedBytes) && ledger.chargedBytes <= ledger.maxBytes &&
        count(ledger.chargedRequests) &&
        ledger.chargedRequests <= ledger.maxRequests,
      "recovery_window_budget_changed",
    );
    let downloads = 0, reused = 0, nextCipherBytes;
    const before = source.usage(),
      initialChargedBytes = ledger.chargedBytes,
      initialChargedRequests = ledger.chargedRequests;
    check(
      count(before.bytes) && count(before.requests),
      "recovery_reader_usage_required",
    );
    function transportBudget() {
      const after = source.usage();
      check(
        count(after.bytes) && count(after.requests) &&
          after.bytes >= before.bytes && after.requests >= before.requests &&
          after.bytes - before.bytes <=
            ledger.chargedBytes - initialChargedBytes &&
          after.requests - before.requests <=
            ledger.chargedRequests - initialChargedRequests,
        "recovery_transport_budget_exceeded",
      );
    }
    const destination = {
      async getVersion(ref, limit) {
        if (await cache.has(ref)) {
          reused++;
          return await cache.getVersion(ref, limit);
        }
        check(gate(window, clock()) === day, "recovery_window_not_current");
        nextCipherBytes = ref.size;
        if (
          ledger.chargedBytes + ref.size + CONTROL_BYTES > ledger.maxBytes ||
          ledger.chargedRequests + 2 > ledger.maxRequests
        ) {
          throw fail("recovery_window_exhausted");
        }
        await cache.assertSpaceFor(ref);
        // Reserve before I/O, durably. Failed requests are never refunded and a
        // repeated invocation cannot silently create a new daily allowance.
        ledger.chargedBytes += ref.size + CONTROL_BYTES;
        ledger.chargedRequests += 2;
        await cache.writeControl(name, ledger);
        const bytes = await source.getVersion(ref, limit);
        downloads++;
        try {
          transportBudget();
        } catch (error) {
          bytes.fill(0);
          throw error;
        }
        pending.set(ref.fileId, Buffer.from(bytes));
        return bytes;
      },
    };
    try {
      const result = await restore(config, {
        destination,
        identities,
        manifestRef,
        maxCipherBytes,
        consume: () => {},
        onVerified: async (ref) => {
          const bytes = pending.get(ref.fileId);
          if (!bytes) return;
          try {
            await cache.storeVerified(ref, bytes);
          } finally {
            bytes.fill(0);
            pending.delete(ref.fileId);
          }
        },
      });
      transportBudget();
      return {
        status: "batch_recovery_cache_ready",
        recordsVerified: result.recordsVerified,
        packsVerified: result.packsVerified,
        downloads,
        reused,
        day,
        chargedBytes: ledger.chargedBytes,
        chargedRequests: ledger.chargedRequests,
        applicationRestorePerformed: false,
        productionChanged: false,
        fullServiceRpoRtoCertified: false,
      };
    } catch (error) {
      if (error.safeCode !== "recovery_window_exhausted") throw error;
      transportBudget();
      return {
        status: "batch_recovery_cache_window_paused",
        downloads,
        reused,
        day,
        nextCipherBytes,
        chargedBytes: ledger.chargedBytes,
        chargedRequests: ledger.chargedRequests,
        applicationRestorePerformed: false,
        productionChanged: false,
        fullServiceRpoRtoCertified: false,
      };
    } finally {
      for (const bytes of pending.values()) bytes.fill(0);
      pending.clear();
    }
  });
}

// Deliberately accepts no network destination or live provider. Verify the full
// pinned snapshot and database age before allowing the application's consumer.
export async function restoreCachedBatchSnapshot(
  config,
  options,
) {
  return restoreCache(config, options, restoreBatchSnapshot);
}

export async function restoreCachedStagingBatchSnapshot(target, options) {
  return restoreCache(
    stagingArchiveTarget(target),
    options,
    restoreStagingBatchSnapshot,
  );
}

async function restoreCache(
  config,
  {
    cache,
    identities,
    manifestRef,
    maxCipherBytes,
    consume,
    now = Date.now,
    maxDatabaseAgeMs = DAY,
  } = {},
  restore,
) {
  const clock = typeof now === "function" ? now : () => now;
  check(
    typeof consume === "function" && Number.isFinite(clock()) &&
      count(maxDatabaseAgeMs) && maxDatabaseAgeMs > 0 &&
      maxDatabaseAgeMs <= DAY,
    "recovery_freshness_inputs_rejected",
  );
  return await cache.lock(async () => {
    const databaseTimes = [];
    await restore(config, {
      destination: cache,
      identities,
      manifestRef,
      maxCipherBytes,
      consume: (_bytes, meta) => {
        if (meta.kind === "database") {
          databaseTimes.push(Date.parse(meta.capturedAt));
        }
      },
    });
    const recent = () => {
      const at = clock();
      check(
        databaseTimes.length > 0 &&
          databaseTimes.every((time) =>
            Number.isFinite(time) && time <= at && at - time <= maxDatabaseAgeMs
          ),
        "recovery_database_point_not_recent",
      );
    };
    recent();
    const restored = await restore(config, {
      destination: cache,
      identities,
      manifestRef,
      maxCipherBytes,
      consume,
    });
    recent();
    return {
      ...restored,
      status: "cached_batch_snapshot_restored",
      databaseCapturedAt: new Date(Math.min(...databaseTimes)).toISOString(),
      freshnessCheckedAtUTC: new Date(clock()).toISOString(),
      networkRequests: 0,
      consumerInvoked: true,
      productionChanged: false,
      fullServiceRpoRtoCertified: false,
    };
  });
}
