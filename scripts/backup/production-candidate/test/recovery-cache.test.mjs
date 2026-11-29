import { test } from "node:test";
import assert from "node:assert/strict";
import {
  open,
  readdir,
  readFile,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as age from "age-encryption";
import {
  openRecoveryCache,
  prepareBatchRecoveryCache,
  restoreCachedBatchSnapshot,
} from "../recovery-cache.mjs";
import { captureIncrementalArchive } from "../incremental.mjs";
import { createB2Destination, createB2Reader } from "../b2.mjs";
import { networkFixture } from "./network-fixture.mjs";
import { incrementalFixture } from "./incremental-fixture.mjs";

const DAY = 86400000, CONTROL = 65536;
const limits = {
  maxRequests: 1000,
  maxBytes: 8 * 1024 * 1024,
  maxUploadBytes: 8 * 1024 * 1024,
};
async function setup(run) {
  const f = await networkFixture(),
    m = incrementalFixture(f, { storage: 8, r2: 4, kv: 2 });
  const identity = await age.generateX25519Identity(),
    recipient = await age.identityToRecipient(identity);
  const directory = path.join(f.dir, "recovery-cache");
  const reader = () =>
    createB2Reader(m.config(), {
      ...limits,
      keys: { Reader: f.keys.Reader },
      fetcher: f.fetcher,
      now: () => m.clock,
    });
  const cache = () =>
    openRecoveryCache(m.config(), {
      directory,
      maxStoredBytes: 4 * 1024 * 1024,
    });
  const window = (maxBytesForDay = 512 * 1024) => ({
    observedAtUTC: new Date(m.clock).toISOString(),
    zeroSpendCapsVerified: true,
    maxBytesForDay,
    maxRequestsForDay: 100,
  });
  const capture = async () => {
    const d = createB2Destination(m.config(), {
      ...limits,
      keys: f.keys,
      fetcher: f.fetcher,
      now: () => m.clock,
    });
    try {
      return await captureIncrementalArchive(m.config(), {
        native: m.native,
        request: m.request,
        destination: d,
        recipient,
        keyVersion: "v1",
        now: m.clock,
        retainUntil: m.clock + 30 * DAY,
        maxDumpBytes: 1024,
        maxUploadBytes: limits.maxUploadBytes,
        sourceLimits: {
          maxRequests: 1000,
          maxBytes: 1000000,
          maxObjectBytes: 1024,
        },
        batchOptions: { bucketCount: 1 },
      });
    } finally {
      d.close();
    }
  };
  const prepare = async (snapshot, c, win = window(), source) => {
    const r = source || reader();
    try {
      return await prepareBatchRecoveryCache(m.config(), {
        cache: c,
        source: r,
        identities: [identity],
        manifestRef: snapshot.manifestRef,
        maxCipherBytes: limits.maxBytes,
        window: win,
        now: m.clock,
      });
    } finally {
      if (!source) r.close();
    }
  };
  try {
    await run({
      f,
      m,
      identity,
      directory,
      reader,
      cache,
      window,
      capture,
      prepare,
    });
  } finally {
    await f.close();
  }
}

test("paid recovery requires current explicit budget and preserves ciphertext verification", () =>
  setup(async (x) => {
    const snapshot = await x.capture(), cache = await x.cache();
    const win = x.window(), quota = x.m.config().quota;
    win.zeroSpendCapsVerified = false;
    quota.b2.downloadCapUSD = 0.1;
    quota.downloadRemainingBytes = win.maxBytesForDay;
    const day = new Date(x.m.clock).toISOString().slice(0, 10);
    quota.temporaryPaidBudget = {
      approved: true,
      quotaDayUTC: day,
      expiresAt: new Date(Date.parse(day + "T00:00:00Z") + DAY).toISOString(),
      reference: "synthetic explicit paid recovery",
      maxCostUSD: 1,
      authorizedAdditionalBytes: 5000000000,
      remainingAdditionalBytes: 5000000000,
      costUsedUpperUSD: 0,
    };
    win.paidQuota = quota;
    const before = x.f.state.requests;
    await assert.rejects(
      x.prepare(snapshot, cache, {
        ...win,
        paidQuota: { ...quota, downloadRemainingBytes: win.maxBytesForDay - 1 },
      }),
      /recovery_window_not_current/,
    );
    assert.equal(x.f.state.requests, before);
    const result = await x.prepare(snapshot, cache, win);
    assert.equal(result.status, "batch_recovery_cache_ready");
    assert.ok(result.packsVerified > 0);
    assert.equal(result.applicationRestorePerformed, false);
  }));

test("encrypted windows resume after restart and switch to a fresh complete snapshot without redownloading files", () =>
  setup(async (x) => {
    const old = await x.capture(), c = await x.cache();
    const first = await x.prepare(old, c, x.window(140000));
    assert.equal(first.status, "batch_recovery_cache_window_paused");
    assert.equal(first.downloads, 2); // Manifest and immutable file pack.
    assert.equal(first.applicationRestorePerformed, false);
    const beforeRepeat = x.f.state.requests;
    const repeated = await x.prepare(old, await x.cache(), x.window(140000));
    assert.equal(repeated.status, "batch_recovery_cache_window_paused");
    assert.equal(repeated.chargedBytes, first.chargedBytes);
    assert.equal(x.f.state.requests, beforeRepeat);
    let consumed = 0;
    await assert.rejects(
      restoreCachedBatchSnapshot(x.m.config(), {
        cache: c,
        identities: [x.identity],
        manifestRef: old.manifestRef,
        maxCipherBytes: limits.maxBytes,
        now: x.m.clock,
        consume: () => {
          consumed++;
        },
      }),
      /recovery_cache_miss/,
    );
    assert.equal(consumed, 0);
    x.m.advance();
    x.m.advance();
    x.m.change("kv/0");
    const fresh = await x.capture();
    await x.f.restart();
    const complete = await x.prepare(fresh, await x.cache());
    assert.equal(complete.status, "batch_recovery_cache_ready");
    assert.equal(complete.downloads, 3); // New manifest, whole new database and changed KV.
    assert.equal(complete.reused, 1);
    const requests = x.f.state.requests, expected = x.m.expected();
    const result = await restoreCachedBatchSnapshot(x.m.config(), {
      cache: await x.cache(),
      identities: [x.identity],
      manifestRef: fresh.manifestRef,
      maxCipherBytes: limits.maxBytes,
      now: x.m.clock,
      consume: (bytes, meta) => {
        if (meta.kind === "database") {
          assert(bytes.subarray(0, 5).equals(Buffer.from("PGDMP")));
        } else {assert(
            bytes.equals(expected.get(meta.item.key || meta.item.name)),
          );}
        consumed++;
      },
    });
    assert.equal(result.status, "cached_batch_snapshot_restored");
    assert.equal(consumed, fresh.records);
    assert.equal(result.networkRequests, 0);
    assert.equal(x.f.state.requests, requests);
    assert.equal(result.databaseCapturedAt, new Date(x.m.clock).toISOString());
    const child = spawn(process.execPath, [
      fileURLToPath(new URL("./restore-cache-child.mjs", import.meta.url)),
    ], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (b) => output += b);
    child.stderr.resume();
    const exited = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
    child.stdin.end(
      JSON.stringify({
        config: x.m.config(),
        directory: x.directory,
        identities: [x.identity],
        manifestRef: fresh.manifestRef,
        now: x.m.clock,
        expectedRecords: fresh.records,
      }),
    );
    assert.equal(await exited, 0);
    assert.equal(JSON.parse(output).networkRequests, 0);
    assert.equal(x.f.state.requests, requests);
    for (const name of await readdir(x.directory)) {
      assert(!name.endsWith(".part"));
      assert.notEqual(name, "window.lock");
      const b = await readFile(path.join(x.directory, name));
      assert(!b.includes(Buffer.from(x.identity)));
      assert(!b.includes(Buffer.from("PGDMP synthetic")));
    }
    if (process.env.XFINDER_CACHE_EVIDENCE_FILE) {
      await writeFile(
        process.env.XFINDER_CACHE_EVIDENCE_FILE,
        JSON.stringify(
          {
            status:
              "local_resumable_cipher_cache_and_fresh_offline_restore_passed",
            atUTC: new Date().toISOString(),
            firstWindow: first.status,
            firstWindowDownloads: first.downloads,
            sameDayRepeatDownloads: repeated.downloads,
            nextDayDownloads: complete.downloads,
            reusedFilePacks: complete.reused,
            restoredRecords: result.recordsVerified,
            networkRequestsDuringFinalRestore: 0,
            newProcessOfflineRestorePassed: true,
            wholeNewDatabaseUsed: true,
            noApplicationWritesDuringPreparation: true,
            noPlaintextBackupOrIdentityOnDisk: true,
            existingStagingRunnerChanged: false,
            realProviderUsed: false,
            productionChanged: false,
            fullServiceRpoRtoCertified: false,
          },
          null,
          2,
        ) + "\n",
      );
    }
  }));

test("a fresh manifest replaces changed files and omits deletions instead of overlaying the old cached catalog", () =>
  setup(async (x) => {
    const first = await x.capture(), cache = await x.cache();
    await x.prepare(first, cache);
    x.m.advance();
    x.m.advance();
    x.m.change("storage/0");
    x.m.remove("r2/0");
    const fresh = await x.capture(),
      prepared = await x.prepare(fresh, await x.cache());
    assert.equal(prepared.status, "batch_recovery_cache_ready");
    const expected = x.m.expected(), seen = new Set();
    await restoreCachedBatchSnapshot(x.m.config(), {
      cache,
      identities: [x.identity],
      manifestRef: fresh.manifestRef,
      maxCipherBytes: limits.maxBytes,
      now: x.m.clock,
      consume: (bytes, meta) => {
        if (meta.kind !== "database") {
          const name = meta.item.key || meta.item.name;
          seen.add(name);
          assert(bytes.equals(expected.get(name)));
        }
      },
    });
    assert(!seen.has("r2/0"));
    assert.equal(seen.size, expected.size);
  }));

test("a point that expires during consumption cannot return a successful offline restore", () =>
  setup(async (x) => {
    const snapshot = await x.capture(), cache = await x.cache();
    await x.prepare(snapshot, cache);
    let now = x.m.clock, consumed = 0;
    await assert.rejects(
      restoreCachedBatchSnapshot(x.m.config(), {
        cache,
        identities: [x.identity],
        manifestRef: snapshot.manifestRef,
        maxCipherBytes: limits.maxBytes,
        now: () => now,
        consume: () => {
          consumed++;
          now += 25 * 3600000;
        },
      }),
      /recovery_database_point_not_recent/,
    );
    assert(consumed > 0); // A caller's disposable destination must be discarded on failure.
  }));

test("freshness is enforced before any application consumption and cannot be relaxed beyond 24h", () =>
  setup(async (x) => {
    const snapshot = await x.capture(), c = await x.cache();
    await x.prepare(snapshot, c);
    x.m.advance();
    x.m.advance();
    x.m.advance();
    let calls = 0;
    const options = {
      cache: c,
      identities: [x.identity],
      manifestRef: snapshot.manifestRef,
      maxCipherBytes: limits.maxBytes,
      now: x.m.clock,
      consume: () => {
        calls++;
      },
    };
    await assert.rejects(
      restoreCachedBatchSnapshot(x.m.config(), options),
      /recovery_database_point_not_recent/,
    );
    await assert.rejects(
      restoreCachedBatchSnapshot(x.m.config(), {
        ...options,
        maxDatabaseAgeMs: 2 * DAY,
      }),
      /recovery_freshness_inputs_rejected/,
    );
    assert.equal(calls, 0);
  }));

test("same-size cache corruption fails complete verification before side effects and never falls back to a provider", () =>
  setup(async (x) => {
    const snapshot = await x.capture(), c = await x.cache();
    await x.prepare(snapshot, c);
    const file = (await readdir(x.directory)).find((n) => n.endsWith(".age"));
    const fd = await open(path.join(x.directory, file), "r+");
    try {
      const b = Buffer.alloc(1);
      await fd.read(b, 0, 1, 30);
      b[0] ^= 255;
      await fd.write(b, 0, 1, 30);
    } finally {
      await fd.close();
    }
    const before = x.f.state.requests;
    let calls = 0;
    await assert.rejects(
      restoreCachedBatchSnapshot(x.m.config(), {
        cache: c,
        identities: [x.identity],
        manifestRef: snapshot.manifestRef,
        maxCipherBytes: limits.maxBytes,
        now: x.m.clock,
        consume: () => {
          calls++;
        },
      }),
    );
    assert.equal(calls, 0);
    assert.equal(x.f.state.requests, before);
  }));

test("expired observations, changed daily ceilings, scope mismatches and cache misses fail closed", () =>
  setup(async (x) => {
    const snapshot = await x.capture(),
      c = await x.cache(),
      before = x.f.state.requests;
    await assert.rejects(
      x.prepare(snapshot, c, {
        ...x.window(),
        observedAtUTC: new Date(x.m.clock - 1800001).toISOString(),
      }),
      /recovery_window_not_current/,
    );
    assert.equal(x.f.state.requests, before);
    await x.prepare(snapshot, c, x.window(140000));
    await assert.rejects(
      x.prepare(snapshot, c, x.window(512 * 1024)),
      /recovery_window_budget_changed/,
    );
    await assert.rejects(
      c.getVersion(
        { ...snapshot.manifestRef, name: "production/../private" },
        limits.maxBytes,
      ),
      /recovery_cache_reference_rejected/,
    );
    const other = structuredClone(x.m.config());
    other.anchors.production.projectRef = "q".repeat(20);
    other.observed.projectRef = "q".repeat(20);
    other.observed.credentials.database.resource = "q".repeat(20);
    other.observed.credentials.storage.resource = "q".repeat(20);
    await assert.rejects(
      openRecoveryCache(other, {
        directory: x.directory,
        maxStoredBytes: 4 * 1024 * 1024,
      }),
      /recovery_cache_scope_mismatch/,
    );
  }));

test("failed downloads stay charged durably and cannot be retried with a silently renewed allowance", () =>
  setup(async (x) => {
    const snapshot = await x.capture(), c = await x.cache();
    let calls = 0;
    const source = {
      usage: () => ({ bytes: 0, requests: calls }),
      getVersion: async () => {
        calls++;
        throw Error("synthetic_transport_failure");
      },
    };
    const win = x.window(snapshot.manifestRef.size + CONTROL);
    await assert.rejects(
      x.prepare(snapshot, c, win, source),
      /synthetic_transport_failure/,
    );
    assert.equal(calls, 1);
    const repeat = await x.prepare(snapshot, await x.cache(), win, source);
    assert.equal(repeat.status, "batch_recovery_cache_window_paused");
    assert.equal(repeat.chargedBytes, win.maxBytesForDay);
    assert.equal(calls, 1);
  }));

test("an active cache lock rejects concurrent preparation without provider traffic", () =>
  setup(async (x) => {
    const snapshot = await x.capture(), c = await x.cache();
    let release, locked;
    const started = new Promise((resolve) => {
      locked = resolve;
    });
    const held = c.lock(async () => {
      locked();
      await new Promise((resolve) => {
        release = resolve;
      });
    });
    await started;
    const before = x.f.state.requests;
    try {
      await assert.rejects(x.prepare(snapshot, c), /recovery_cache_busy/);
      assert.equal(x.f.state.requests, before);
    } finally {
      release();
      await held;
    }
  }));

test("an observation that expires during a window prevents the next download", () =>
  setup(async (x) => {
    const snapshot = await x.capture(),
      cache = await x.cache(),
      reader = x.reader();
    let now = x.m.clock, gets = 0;
    const source = {
      usage: () => reader.usage(),
      getVersion: async (ref, limit) => {
        gets++;
        const bytes = await reader.getVersion(ref, limit);
        now += 1800001;
        return bytes;
      },
    };
    try {
      await assert.rejects(
        prepareBatchRecoveryCache(x.m.config(), {
          cache,
          source,
          identities: [x.identity],
          manifestRef: snapshot.manifestRef,
          maxCipherBytes: limits.maxBytes,
          window: x.window(),
          now: () => now,
        }),
        /recovery_window_not_current/,
      );
      assert.equal(gets, 1);
      assert.equal(await cache.has(snapshot.manifestRef), true);
    } finally {
      reader.close();
    }
  }));

test("directory links and insufficient local space are refused without modifying the target directory", () =>
  setup(async (x) => {
    const c = await x.cache(), alias = path.join(x.f.dir, "alias");
    await symlink(x.directory, alias, "junction");
    try {
      await assert.rejects(
        openRecoveryCache(x.m.config(), {
          directory: alias,
          maxStoredBytes: 4 * 1024 * 1024,
        }),
        /recovery_cache_root_rejected/,
      );
    } finally {
      await unlink(alias);
    }
    const snapshot = await x.capture();
    const small = await openRecoveryCache(x.m.config(), {
      directory: x.directory,
      maxStoredBytes: 700,
    });
    const before = x.f.state.requests;
    await assert.rejects(
      x.prepare(snapshot, small),
      /recovery_cache_space_limit/,
    );
    assert.equal(x.f.state.requests, before);
    assert.equal((await c.readControl("scope.json")).length > 0, true);
  }));
