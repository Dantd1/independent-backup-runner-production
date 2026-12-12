import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createHmac } from "node:crypto";
import * as age from "age-encryption";
import { fixture } from "../fixture.mjs";
import {
  createProductionRuntime,
  runProductionOperation,
} from "../operational.mjs";
import { renderProductionDeployment } from "../deployment/render.mjs";
import worker from "../deployment/sites-worker.mjs";
import { handleStorageBackupRequest } from "../deployment/storage-runtime.mjs";
import {
  assertNativeProfile,
  nativeProfileApproved,
} from "../native-profile.mjs";
import { productionContract, validateBindings } from "../policy.mjs";
import {
  restoreDatabase,
  restoreProductionDatabase,
} from "../../database-recovery.mjs";
import { networkFixture } from "./network-fixture.mjs";
import { incrementalFixture } from "./incremental-fixture.mjs";
import { createB2Destination, createB2Reader } from "../b2.mjs";
import {
  openRecoveryCache,
  prepareBatchRecoveryCache,
} from "../recovery-cache.mjs";
import { restoreCachedCompleteProductionArchive } from "../production-complete-recovery.mjs";

test("production B2 refuses an upload that would cross its own partition, counting retained versions before PUT", async () => {
  const f = await networkFixture();
  const c = f.config;
  c.quota.accountPartitions = {
    version: 1,
    buckets: [{ name: c.anchors.production.b2Name, storageCapBytes: 1000 }, {
      name: c.anchors.staging.b2Name,
      storageCapBytes: 1000,
    }],
    otherStorageReservedBytes: 1000,
  };
  let inventories = 0;
  const d = createB2Destination(c, {
    keys: f.keys,
    maxRequests: 100,
    maxBytes: 2 * 1024 * 1024,
    maxUploadBytes: 100000,
    now: () => f.now,
    fetcher: (url, options) => {
      if (url.endsWith("b2_list_file_versions")) {
        inventories++;
        return Response.json({
          files: [{
            action: "upload",
            fileName: "production/old.age",
            contentLength: 999,
          }],
        });
      }
      return f.fetcher(url, options);
    },
  });
  try {
    await assert.rejects(
      d.put(
        "production/new.age",
        Buffer.from("age-encryption.org/v1\nsynthetic"),
        f.now + 86400000,
      ),
      /partition_storage_exhausted/,
    );
    assert.equal(inventories, 1);
    assert.equal(f.state.uploads, 0);
  } finally {
    d.close();
    await f.close();
  }
});

test("production command gates reject missing approvals, stale quotas and unknown commands before runtime creation", async () => {
  const config = fixture();
  config.quota.accountPartitions = {
    version: 1,
    buckets: [{
      name: config.anchors.production.b2Name,
      storageCapBytes: 4000000000,
    }, { name: config.anchors.staging.b2Name, storageCapBytes: 4000000000 }],
    otherStorageReservedBytes: 1000000000,
  };
  let opened = 0;
  const options = {
    runtimeFactory: async () => {
      opened++;
      throw Error();
    },
  };
  assert.equal(
    (await runProductionOperation("plan", config, options)).executableEntry,
    true,
  );
  await assert.rejects(
    runProductionOperation("capture", config, options),
    /approval_required/,
  );
  await assert.rejects(
    runProductionOperation("deploy", config, options),
    /operation_rejected/,
  );
  config.quota.b2.observedAt = "2000-01-01T00:00:00Z";
  await assert.rejects(
    runProductionOperation("seed", config, options),
    /preflight_rejected/,
  );
  assert.equal(opened, 0);
});

test("production native review is separate, exact, explicit and cannot accept application table writes or drift", () => {
  const c = fixture();
  const profile = {
    approved: false,
    globalReadIncludesVaultAcknowledged: true,
    environment: "production",
    projectRef: c.anchors.production.projectRef,
    approvalReference: "synthetic-review",
    writeObjects: ["net.http_request_queue:r"],
    callableDefiners: ["public.collect_rum(payload jsonb)"],
    nativeFunctions: ["net.http_get(url text)"],
  };
  c.observed.nativeCapabilityReview = profile;
  c.observed.databaseRights.unsafeDefiners = 1;
  c.observed.databaseRights.nativePublicCapabilities = 2;
  c.observed.nativePublicCapabilitiesExplicitlyApproved = true;
  const a = {
    write_grants: 1,
    unsafe_definers: 1,
    write_objects: profile.writeObjects,
    callable_definers: profile.callableDefiners,
    native_functions: profile.nativeFunctions,
  };
  assert.equal(nativeProfileApproved(c), false);
  assert.throws(() =>
    validateBindings(productionContract(c.anchors), c.observed)
  );
  assert.throws(() => assertNativeProfile(c, a), /review_required/);
  profile.approved = true;
  profile.globalReadIncludesVaultAcknowledged = false;
  assert.equal(nativeProfileApproved(c), false);
  profile.globalReadIncludesVaultAcknowledged = true;
  validateBindings(productionContract(c.anchors), c.observed);
  assertNativeProfile(c, a);
  assert.throws(
    () =>
      assertNativeProfile(c, {
        ...a,
        callable_definers: [...a.callable_definers, "public.unreviewed()"],
      }),
    /capability_drift/,
  );
  profile.writeObjects = ["public.customers:r"];
  assert.throws(
    () => assertNativeProfile(c, { ...a, write_objects: profile.writeObjects }),
    /application_write_grants_rejected/,
  );
  profile.projectRef = c.anchors.staging.projectRef;
  assert.equal(nativeProfileApproved(c), false);
});

test("selected global runtime reuses native context format and clears its protected inputs on close", async () => {
  const config = fixture();
  let options, closed = 0;
  const runtime = await createProductionRuntime(config, {
    command: "probe",
    expiresAt: Date.now() + 60000,
    env: {
      PRODUCTION_STORAGE_HMAC_HEX: "11".repeat(32),
      PRODUCTION_SITES_HMAC_HEX: "22".repeat(32),
      PRODUCTION_B2_READER: "synthetic-reader-only-value",
      PRODUCTION_DB_PASSWORD: "synthetic-database-only-value",
      PRODUCTION_DB_HOST: "synthetic.invalid",
      PRODUCTION_DB_USER: "synthetic_reader",
      PRODUCTION_DB_CA_FILE: "/synthetic/ca.crt",
      PRODUCTION_PG_DUMP: "/synthetic/pg_dump",
    },
    limits: {
      maxDestinationRequests: 10,
      maxDestinationBytes: 100000,
      maxUploadBytes: 100000,
      sourceLimits: { maxRequests: 10, maxBytes: 100000 },
    },
    nativeFactory: async (_, input) => {
      options = input;
      return {
        close: async () => {
          closed++;
        },
      };
    },
  });
  try {
    assert.equal(options.dumpProfile, "legacy-v1");
    assert.equal(options.timeoutMs, 900000);
    assert.equal(options.includeRecoveryContext, true);
    assert.equal(options.connection.port, 5432);
    assert(options.connection.password.some((b) => b !== 0));
  } finally {
    await runtime.close();
  }
  assert.equal(closed, 1);
  assert(options.connection.password.every((b) => b === 0));
});

test("deployment artifacts are disabled, use only a dedicated route and never create resources", async () => {
  const c = fixture(), deployment = renderProductionDeployment(c);
  const wrangler = JSON.parse(deployment.files["wrangler.production.json"]);
  assert.equal(wrangler.vars.BACKUP_EXPORT_ENABLED, "false");
  assert.equal(
    wrangler.routes[0].pattern,
    "xfindersites.fun/internal/production-backup-export",
  );
  assert.equal(deployment.scheduleEnabled, false);
  const request = new Request(
    "https://xfindersites.fun/internal/production-backup-export",
  );
  assert.equal((await worker.fetch(request, {})).status, 503);
  let sqlOpened = 0;
  assert.equal(
    (await handleStorageBackupRequest(request, {}, () => {
      sqlOpened++;
    })).status,
    503,
  );
  assert.equal(
    (await handleStorageBackupRequest(request, {
      BACKUP_EXPORT_ENABLED: "true",
      BACKUP_EXPORT_CONFIG: "{}",
    }, () => {
      sqlOpened++;
    })).status,
    503,
  );
  assert.equal(sqlOpened, 0);
  const inputPolicy = JSON.parse(
    deployment.files["exporter-runtime-inputs.json"],
  );
  assert.equal(inputPolicy.defaultEnabled, false);
  assert.deepEqual(inputPolicy.storage.runtimeKeyAlternatives, [
    "XFINDER_SUPABASE_SERVICE_ROLE_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
  ]);
  assert.equal(inputPolicy.storage.platformInputs[0], "SUPABASE_URL");
  assert(
    !deployment.runtimeInputs.capture.includes("SUPABASE_SERVICE_ROLE_KEY"),
  );
  assert(
    !deployment.runtimeInputs.capture.includes(
      "XFINDER_SUPABASE_SERVICE_ROLE_KEY",
    ),
  );
  assert.equal(
    inputPolicy.sites.bindings.BACKUP_FILES.bucketName,
    c.anchors.production.r2Bucket,
  );
  assert.equal(inputPolicy.sites.plainDefaults.BACKUP_EXPORT_ENABLED, "false");
  assert.equal(
    inputPolicy.storage.plainDefaults.BACKUP_EXPORT_ENABLED,
    "false",
  );
  const exporterConfig = JSON.parse(deployment.files["exporter-config.json"]);
  assert.deepEqual(Object.keys(exporterConfig).sort(), ["anchors", "observed"]);
});

test("production restoration cannot bypass staging source guard or instantiate Docker on invalid contexts", async () => {
  const c = fixture(), dump = Buffer.from("PGDMP synthetic");
  const context = {
    format: "xfinder-postgres-context-v1",
    environment: "production",
    projectRef: c.anchors.production.projectRef,
    roles: [{}],
    counts: [{}],
  };
  await assert.rejects(restoreDatabase(dump, context), /restore_scope_denied/);
  await assert.rejects(
    restoreProductionDatabase(c, dump, { ...context, environment: "staging" }),
    /production_restore_scope_denied/,
  );
});

test("runtime exporter wiring verifies HMAC and production marker while SQL stays TLS/read-only", async () => {
  const c = fixture(), p = c.anchors.production, key = "ab".repeat(32);
  const makeRequest = (kind, valid = true) => {
    const body = JSON.stringify({ operation: "metadata" }),
      time = String(Date.now());
    const signature = createHmac("sha256", Buffer.from(key, "hex")).update(
      time + "\n" + body,
    ).digest("hex");
    return new Request(
      kind === "sites"
        ? "https://xfindersites.fun/internal/production-backup-export"
        : `https://${p.projectRef}.supabase.co/functions/v1/production-backup-export`,
      {
        method: "POST",
        body,
        headers: {
          "x-backup-key-id": c.observed.credentials[kind].issuerId,
          "x-backup-time": time,
          "x-backup-signature": valid ? signature : "00".repeat(32),
        },
      },
    );
  };
  const env = {
    BACKUP_EXPORT_ENABLED: "true",
    BACKUP_EXPORT_CONFIG: JSON.stringify(c),
    BACKUP_EXPORT_HMAC_HEX: key,
    BACKUP_EXPORT_EXPIRES_AT: new Date(Date.now() + 600000).toISOString(),
    BACKUP_R2_BUCKET_NAME: p.r2Bucket,
    BACKUP_KV_NAMESPACE_ID: p.kvNamespace,
    BACKUP_FILES: {},
    BACKUP_STATE: {
      get: async () => ({
        environment: "production",
        r2Bucket: p.r2Bucket,
        kvNamespace: p.kvNamespace,
      }),
    },
  };
  assert.equal((await worker.fetch(makeRequest("sites"), env)).status, 200);
  assert.equal(
    (await worker.fetch(makeRequest("sites", false), env)).status,
    403,
  );
  let closed = 0, reads = 0;
  const sqlFactory = (options) => {
    assert.equal(options.ssl.rejectUnauthorized, true);
    assert.equal(options.connection.default_transaction_read_only, "on");
    return {
      begin: async (mode, callback) => {
        assert.equal(mode, "isolation level repeatable read read only");
        return callback({
          unsafe: async (query) => {
            if (query.startsWith("set local")) return [];
            reads++;
            return [{ environment: "production", project_ref: p.projectRef }];
          },
        });
      },
      end: async () => {
        closed++;
      },
    };
  };
  const storageEnv = {
    ...env,
    BACKUP_EXPORT_DB_ROLE: "xfinder_backup_export_synthetic",
    BACKUP_EXPORT_DB_HOST: `db.${p.projectRef}.supabase.co`,
    BACKUP_EXPORT_DB_PASSWORD: "synthetic-only-password",
    BACKUP_EXPORT_DB_CA: "-----BEGIN CERTIFICATE-----synthetic",
    SUPABASE_SERVICE_ROLE_KEY: "synthetic-runtime-only",
    SUPABASE_URL: `https://${p.projectRef}.supabase.co`,
  };
  assert.equal(
    (await handleStorageBackupRequest(
      makeRequest("storage"),
      storageEnv,
      sqlFactory,
    )).status,
    200,
  );
  assert.equal(reads, 1);
  assert.equal(closed, 1);
  const functionId = "11111111-2222-4333-8444-555555555555";
  const boundStorageEnv = {
    ...storageEnv,
    BACKUP_EXPORT_CONFIG: JSON.stringify({
      ...c,
      observed: { ...c.observed, storageFunctionId: functionId },
    }),
    DENO_DEPLOYMENT_ID: `${p.projectRef}_${functionId}_1`,
  };
  const internal = (valid = true) =>
    new Request(
      "http://opaque-runtime.invalid:9000/production-backup-export",
      makeRequest("storage", valid),
    );
  assert.equal(
    (await handleStorageBackupRequest(internal(), boundStorageEnv, sqlFactory))
      .status,
    200,
  );
  assert.equal(reads, 2);
  assert.equal(
    (await handleStorageBackupRequest(
      internal(false),
      boundStorageEnv,
      sqlFactory,
    ))
      .status,
    403,
  );
  assert.equal(
    (await handleStorageBackupRequest(internal(), {
      ...boundStorageEnv,
      DENO_DEPLOYMENT_ID: `${"s".repeat(20)}_${functionId}_1`,
    }, sqlFactory)).status,
    403,
  );
  assert.equal(reads, 2);
  assert.equal(closed, 4);
});

test("executable restricted capture separates large context from manifest and restores all files from cache", async () => {
  const f = await networkFixture(),
    m = incrementalFixture(f, { storage: 3, r2: 2, kv: 2 });
  const identity = await age.generateX25519Identity(),
    recipient = await age.identityToRecipient(identity);
  const config = m.config(), now = m.clock;
  config.quota.accountPartitions = {
    version: 1,
    buckets: [{
      name: config.anchors.production.b2Name,
      storageCapBytes: 4000000000,
    }, { name: config.anchors.staging.b2Name, storageCapBytes: 4000000000 }],
    otherStorageReservedBytes: 1000000000,
  };
  const limits = {
    manifestPlainLimit: 16384,
    maxDestinationRequests: 1000,
    maxDestinationBytes: 8 * 1024 * 1024,
    maxUploadBytes: 8 * 1024 * 1024,
    maxDumpBytes: 32 * 1024 * 1024,
    sourceLimits: {
      maxRequests: 100,
      maxBytes: 64 * 1024 * 1024,
      maxObjectBytes: 1024,
      maxKvCacheBytes: 4096,
    },
  };
  const destination = createB2Destination(config, {
    keys: f.keys,
    fetcher: f.fetcher,
    maxRequests: 1000,
    maxBytes: limits.maxDestinationBytes,
    maxUploadBytes: limits.maxUploadBytes,
    now: () => now,
  });
  let closed = false, reader;
  try {
    const native = {
      ...m.native,
      dumpProfile: "restricted-v1",
      contextReader: async () => ({
        format: "xfinder-postgres-context-v1",
        dumpProfile: "restricted-v1",
        managed: { syntheticPadding: "x".repeat(200000) },
        environment: "production",
        projectRef: config.anchors.production.projectRef,
        counts: [{ schema: "public", name: "fixture", rows: "1" }],
        roles: [{ rolname: "synthetic" }],
        memberships: [],
        catalog: {},
      }),
    };
    const result = await runProductionOperation("capture", config, {
      now,
      execution: {
        approval: {
          approved: true,
          environment: "production",
          projectRef: config.anchors.production.projectRef,
          repository: config.anchors.production.repository,
          operation: "capture",
          expiresAt: new Date(now + 600000).toISOString(),
        },
        limits,
        recipient,
        keyVersion: "operational-test-v1",
        retainUntil: new Date(now + 86400000).toISOString(),
      },
      runtimeFactory: async () => ({
        native,
        request: m.request,
        destination,
        close: () => {
          closed = true;
          destination.close();
        },
      }),
    });
    assert.equal(result.status, "production_archive_captured");
    assert(closed);
    const cache = await openRecoveryCache(config, {
      directory: path.join(f.dir, "production-complete-cache"),
      maxStoredBytes: 4 * 1024 * 1024,
    });
    reader = createB2Reader(config, {
      keys: { Reader: f.keys.Reader },
      fetcher: f.fetcher,
      maxRequests: 1000,
      maxBytes: 8 * 1024 * 1024,
      maxUploadBytes: 1,
      now: () => now,
    });
    const receipts = await reader.listRecoveryReceipts();
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].fileId, result.encryptedReceiptRef.fileId);
    await prepareBatchRecoveryCache(config, {
      cache,
      source: reader,
      identities: [identity],
      manifestRef: result.manifestRef,
      maxCipherBytes: 4 * 1024 * 1024,
      now,
      window: {
        observedAtUTC: new Date(now).toISOString(),
        zeroSpendCapsVerified: true,
        maxBytesForDay: 4 * 1024 * 1024,
        maxRequestsForDay: 100,
      },
    });
    const before = reader.usage().requests;
    let transferred = 0, savedDump;
    const restored = await restoreCachedCompleteProductionArchive(config, {
      cache,
      identities: [identity],
      manifestRef: result.manifestRef,
      maxCipherBytes: 4 * 1024 * 1024,
      now,
      restoreNative: async (_config, dump, context, transfer) => {
        savedDump = dump;
        assert.equal(context.projectRef, config.anchors.production.projectRef);
        assert.equal(context.dumpProfile, "restricted-v1");
        assert.equal(context.managed.syntheticPadding.length, 200000);
        await transfer(async () => {
          transferred++;
          return true;
        });
        return {
          destinationNetwork: "none",
          destinationRemoved: true,
          tablesVerified: 1,
          rolesRestoredWithoutPasswords: 1,
        };
      },
    });
    assert.equal(restored.filesVerified, 7);
    assert.equal(transferred, 7);
    assert.equal(reader.usage().requests, before);
    assert(savedDump.every((b) => b === 0));
    assert.equal(restored.essentialApplicationFlowsVerified, false);
  } finally {
    destination.close();
    reader?.close();
    await f.close();
  }
});
