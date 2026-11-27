import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import * as age from "age-encryption";
import {
  createReadExporter,
  createSitesExportSource,
  createStorageExportSource,
  STORAGE_CATALOG_SQL,
} from "../exporters.mjs";
import { createNativeDatabase } from "../native.mjs";
import { INSPECT_DATABASE_SQL } from "../database.mjs";
import { capturePreparedArchive } from "../capture.mjs";
import { createAuthenticatedReadTransport } from "../http.mjs";
import { createB2Destination, createB2Reader } from "../b2.mjs";
import { restoreEncryptedArchive } from "../archive.mjs";
import { networkFixture } from "./network-fixture.mjs";
import { createHmac } from "node:crypto";
function sqlFixture(f) {
  const p = f.config.anchors.production;
  const state = { denied: false, queries: [], mode: [] };
  const sql = {
    async begin(mode, fn) {
      state.mode.push(mode);
      assert.equal(mode, "isolation level repeatable read read only");
      return fn({
        async unsafe(q) {
          state.queries.push(q);
          if (q.startsWith("set local")) return [];
          if (q === INSPECT_DATABASE_SQL) {
            return [{
              role: f.config.observed.credentials.database.issuerId,
              marker: { environment: "production", project_ref: p.projectRef },
              privileges: {
                super: false,
                bypass: true,
                createRole: false,
                createDb: false,
                replication: false,
                expires: true,
              },
              write_grants: 0,
              unsafe_definers: 0,
              unexpected_memberships: 0,
              version: 170006,
              isolation: "repeatable read",
              read_only: "on",
            }];
          }
          if (q.includes("pg_export_snapshot")) {
            return [{
              snapshot: "00000003-0000001A-1",
              captured_at: new Date(f.now).toISOString(),
            }];
          }
          if (q.startsWith("select rolname")) {
            return [{
              rolname: "app-reader",
              rolsuper: false,
              rolbypassrls: false,
            }];
          }
          if (q.includes("pg_auth_members m join")) return [];
          if (q === STORAGE_CATALOG_SQL) {
            return [{
              catalog: {
                buckets: [{ id: "private", public: false }],
                objects: [{
                  id: "synthetic",
                  bucket: "private",
                  name: "a",
                  size: 3,
                  etag: "v1",
                }],
              },
            }];
          }
          if (q.includes("private.xfinder_environment")) {
            return [{
              environment: state.denied ? "staging" : "production",
              project_ref: p.projectRef,
            }];
          }
          throw Error("unexpected synthetic query");
        },
      });
    },
    async end() {},
  };
  return { sql, state };
}
function sources(f) {
  const db = sqlFixture(f), p = f.config.anchors.production;
  let reads = 0, loop = false;
  const marker = {
    environment: "production",
    r2Bucket: p.r2Bucket,
    kvNamespace: p.kvNamespace,
  };
  const storage = createStorageExportSource(f.config, {
    sql: db.sql,
    runtimeKey: Buffer.from("synthetic-runtime-key-for-local-tests-only"),
    fetcher: async (url, options) => {
      assert(
        url.startsWith(
          `https://${p.projectRef}.supabase.co/storage/v1/object/private/`,
        ),
      );
      assert.equal(options.redirect, "error");
      reads++;
      return new Response("abc", {
        headers: { etag: '"v1"', "content-length": "3" },
      });
    },
  });
  const r2 = {
    async list({ cursor }) {
      if (!cursor) return { objects: [], truncated: true, cursor: "page2" };
      return {
        objects: [{
          key: "site/a",
          size: 3,
          httpEtag: '"v1"',
          storageClass: "Standard",
          uploaded: new Date(f.now),
          httpMetadata: {
            contentType: "text/plain",
            cacheExpiry: new Date(f.now),
          },
          customMetadata: { purpose: "synthetic" },
        }],
        truncated: loop,
        cursor: "page2",
      };
    },
    async get() {
      reads++;
      return {
        size: 3,
        httpEtag: '"v1"',
        storageClass: "Standard",
        body: new Response("abc").body,
      };
    },
  };
  const kv = {
    async get(name, { type }) {
      if (name === "backup:environment") {
        return type === "json"
          ? marker
          : new TextEncoder().encode(JSON.stringify(marker)).buffer;
      }
      return new TextEncoder().encode("abc").buffer;
    },
    async list({ cursor }) {
      return !cursor ? { keys: [], list_complete: false, cursor: "page2" } : {
        keys: [{ name: "host:a", metadata: { purpose: "synthetic" } }, {
          name: "backup:environment",
        }],
        list_complete: true,
        cursor: "",
      };
    },
  };
  const sites = createSitesExportSource(f.config, { r2, kv });
  const handlers = {
    storage: createReadExporter(f.config, {
      kind: "storage",
      key: f.keys.storage,
      expiresAt: new Date(f.now + 60000).toISOString(),
      source: storage,
      now: () => f.now,
    }),
    sites: createReadExporter(f.config, {
      kind: "sites",
      key: f.keys.sites,
      expiresAt: new Date(f.now + 60000).toISOString(),
      source: sites,
      now: () => f.now,
    }),
  };
  return {
    db,
    marker,
    storage,
    sites,
    handlers,
    get reads() {
      return reads;
    },
    set loop(v) {
      loop = v;
    },
  };
}
async function nativeFixture(
  f,
  { output = Buffer.from("PGDMPsynthetic"), hang = false, version = "17.6" } =
    {},
) {
  const caFile = path.join(f.dir, "synthetic-ca.pem");
  await writeFile(
    caFile,
    "-----BEGIN CERTIFICATE-----\nSYNTHETIC ONLY\n-----END CERTIFICATE-----",
  );
  const db = sqlFixture(f), calls = [];
  let killed = false;
  const options = {
    connection: {
      host: `db.${f.config.anchors.production.projectRef}.supabase.co`,
      port: 5432,
      user: f.config.observed.credentials.database.issuerId,
      database: "postgres",
      password: Buffer.from("synthetic-only-not-a-real-credential"),
    },
    caFile,
    binary: path.resolve(f.dir, "pg_dump"),
    timeoutMs: 1000,
    sqlFactory: (opts) => {
      assert.equal(opts.ssl.rejectUnauthorized, true);
      assert.equal(opts.connection.default_transaction_read_only, "on");
      return db.sql;
    },
    spawnProcess: (binary, args, opts) => {
      calls.push({ binary, args, opts });
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {
        killed = true;
        queueMicrotask(() => child.emit("close", 137));
      };
      queueMicrotask(() => {
        if (args[0] === "--version") {
          child.stdout.write(`pg_dump (PostgreSQL) ${version}\n`);
          child.emit("close", 0);
        } else if (!hang) {
          child.stdout.write(output);
          child.emit("close", 0);
        }
      });
      return child;
    },
  };
  return {
    options,
    db,
    calls,
    get killed() {
      return killed;
    },
  };
}
test("prepared exporters authenticate real signed requests, paginate empty pages and recheck markers before bytes", async () => {
  const f = await networkFixture();
  const s = sources(f);
  f.state.handlers = s.handlers;
  const t = createAuthenticatedReadTransport(f.config, {
    keys: f.keys,
    fetcher: f.fetcher,
    maxRequests: 20,
    maxBytes: 100000,
    now: () => f.now,
  });
  try {
    const catalog =
      await (await t.request({ source: "sites", operation: "sites.catalog" }))
        .json();
    assert.equal(catalog.objects.length, 1);
    assert.equal(catalog.keys.length, 2);
    assert.equal(
      catalog.objects[0].httpMetadata.cacheExpiry,
      new Date(f.now).toISOString(),
    );
    const before = s.reads;
    s.db.state.denied = true;
    await assert.rejects(
      t.request({
        source: "storage",
        operation: "storage.get",
        bucket: "private",
        name: "a",
      }),
    );
    assert.equal(s.reads, before);
    const request = new Request(
      `https://${f.config.anchors.production.projectRef}.supabase.co/functions/v1/production-backup-export`,
      { method: "POST", body: "{}" },
    );
    assert.equal((await s.handlers.storage(request)).status, 403);
  } finally {
    t.close();
    await f.close();
  }
});
test("exporter refuses write operations, invalid paths, origin, stale signature and bounded bodies", async () => {
  const f = await networkFixture();
  const s = sources(f);
  f.state.handlers = s.handlers;
  const t = createAuthenticatedReadTransport(f.config, {
    keys: f.keys,
    fetcher: f.fetcher,
    maxRequests: 20,
    maxBytes: 100000,
    now: () => f.now,
  });
  try {
    await assert.rejects(
      t.request({
        source: "storage",
        operation: "storage.get",
        bucket: "private",
        name: "../escape",
      }),
    );
    assert.equal(s.reads, 0);
    const wrong = createAuthenticatedReadTransport(f.config, {
      keys: f.keys,
      fetcher: f.fetcher,
      maxRequests: 20,
      maxBytes: 100000,
      now: () => f.now - 60001,
    });
    try {
      await assert.rejects(
        wrong.request({ source: "sites", operation: "metadata" }),
      );
    } finally {
      wrong.close();
    }
    const deny = createReadExporter(f.config, {
      kind: "sites",
      key: f.keys.sites,
      expiresAt: new Date(f.now + 60000).toISOString(),
      source: s.sites,
      now: () => f.now,
    });
    assert.equal(
      (await deny(
        new Request(
          "https://sites.example.invalid/internal/production-backup-export",
          {
            method: "POST",
            headers: { origin: "https://example.test" },
            body: "{}",
          },
        ),
      )).status,
      403,
    );
    s.loop = true;
    await assert.rejects(
      t.request({ source: "sites", operation: "sites.catalog" }),
    );
  } finally {
    t.close();
    await f.close();
  }
});
test("native executor fixes TLS, password-free argv, custom snapshot and retains ACLs while excluding Vault data", async () => {
  const f = await networkFixture();
  const n = await nativeFixture(f);
  const native = await createNativeDatabase(f.config, n.options);
  try {
    const bytes = await native.dump("00000003-0000001A-1", {
      maxBytes: 1024,
      transactionReadOnly: true,
      excludeSchemas: ["vault", "net", "cron", "pgsodium"],
    });
    assert(bytes.subarray(0, 5).equals(Buffer.from("PGDMP")));
    const call = n.calls[1];
    assert.equal(call.opts.shell, false);
    assert.equal(call.opts.env.PGSSLMODE, "verify-full");
    assert(!call.args.includes("--no-acl"));
    assert(!call.args.includes("--no-owner"));
    assert(
      !call.args.join(" ").includes("synthetic-only-not-a-real-credential"),
    );
    assert(call.args.includes("--exclude-table-data=vault.*"));
    bytes.fill(0);
    await assert.rejects(async () =>
      native.dump("invalid;command", {
        maxBytes: 1024,
        transactionReadOnly: true,
        excludeSchemas: ["vault", "net", "cron", "pgsodium"],
      })
    );
  } finally {
    await native.close();
    await f.close();
  }
});
test("native executor rejects crossed hosts, transaction pooler, wrong client version, overflow and timeout", async () => {
  const f = await networkFixture();
  try {
    for (
      const mutate of [
        (o) => o.connection.host = "db.wrong.supabase.co",
        (o) => o.connection.port = 6543,
      ]
    ) {
      const n = await nativeFixture(f);
      mutate(n.options);
      await assert.rejects(createNativeDatabase(f.config, n.options));
      assert.equal(n.calls.length, 0);
    }
    const wrong = await nativeFixture(f, { version: "18.0" });
    await assert.rejects(
      createNativeDatabase(f.config, wrong.options),
      /version/,
    );
    for (const type of ["overflow", "timeout"]) {
      const n = await nativeFixture(f, { hang: type === "timeout" });
      if (type === "timeout") n.options.timeoutMs = 30;
      const native = await createNativeDatabase(f.config, n.options);
      try {
        await assert.rejects(
          native.dump("00000003-0000001A-1", {
            maxBytes: type === "overflow" ? 1 : 1024,
            transactionReadOnly: true,
            excludeSchemas: ["vault", "net", "cron", "pgsodium"],
          }),
          /limit|deadline/,
        );
        assert(n.killed);
      } finally {
        await native.close();
      }
    }
  } finally {
    await f.close();
  }
});

test("restricted native executor refuses legacy profile downgrade and dumping without its validated context", async () => {
  const f = await networkFixture();
  let native;
  try {
    const n = await nativeFixture(f);
    await assert.rejects(
      createNativeDatabase(f.config, {
        ...n.options,
        dumpProfile: "restricted-v1",
      }),
      /profile_rejected/,
    );
    const r = await nativeFixture(f);
    native = await createNativeDatabase(f.config, {
      ...r.options,
      dumpProfile: "restricted-v1",
      includeRecoveryContext: true,
    });
    assert.throws(() =>
      native.dump("00000003-0000001A-1", {
        maxBytes: 1024,
        transactionReadOnly: true,
        excludeSchemas: ["vault", "net", "cron", "pgsodium"],
      }), /context_required_before_dump/);
    assert.equal(r.calls.length, 1);
  } finally {
    await native?.close();
    await f.close();
  }
});
test("prepared pipeline joins native snapshot, real exporter handlers and encrypted destination then restores all records", async () => {
  const f = await networkFixture(), s = sources(f);
  f.state.handlers = s.handlers;
  const n = await nativeFixture(f),
    native = await createNativeDatabase(f.config, n.options),
    limits = {
      maxRequests: 100,
      maxBytes: 1000000,
      maxUploadBytes: 100000,
      now: () => f.now,
    };
  const t = createAuthenticatedReadTransport(f.config, {
      ...limits,
      keys: f.keys,
      fetcher: f.fetcher,
    }),
    d = createB2Destination(f.config, {
      ...limits,
      keys: f.keys,
      fetcher: f.fetcher,
    });
  try {
    const identity = await age.generateX25519Identity();
    const sealed = await capturePreparedArchive(f.config, {
      native,
      request: t.request,
      destination: d,
      recipient: await age.identityToRecipient(identity),
      now: f.now,
      maxCipherBytes: 10000,
      maxDumpBytes: 1024,
      retainUntil: f.now + 10000,
      sourceLimits: { maxRequests: 20, maxBytes: 8192, maxObjectBytes: 1024 },
    });
    assert.equal(sealed.records, 5);
    assert.equal(sealed.recoveryVerified, false);
    t.close();
    d.close();
    const before = f.state.sourceRequests;
    await f.restart();
    const reader = createB2Reader(f.config, {
      ...limits,
      keys: { Reader: f.keys.Reader },
      fetcher: f.fetcher,
    });
    let context;
    try {
      const result = await restoreEncryptedArchive(f.config, {
        destination: reader,
        identity,
        manifestName: sealed.manifestName,
        maxCipherBytes: 10000,
        maxObjects: 10,
        consume: (bytes, metadata) => {
          if (metadata.kind === "database") {
            assert(bytes.subarray(0, 5).equals(Buffer.from("PGDMP")));
            context = metadata;
          }
        },
      });
      assert.equal(result.recordsVerified, 5);
      assert.equal(context.roles[0].rolname, "app-reader");
      assert.equal(f.state.sourceRequests, before);
    } finally {
      reader.close();
    }
  } finally {
    t.close();
    d.close();
    await native.close();
    await f.close();
  }
});
test("exporter authenticates before backend reads and enforces request, catalog, object and operation deadlines", async () => {
  const f = await networkFixture(),
    s = sources(f),
    p = f.config.anchors.production;
  const signed = (raw) =>
    new Request(
      `https://${p.projectRef}.supabase.co/functions/v1/production-backup-export`,
      {
        method: "POST",
        body: raw,
        headers: {
          "x-backup-key-id": f.config.observed.credentials.storage.issuerId,
          "x-backup-time": String(f.now),
          "x-backup-signature": createHmac("sha256", f.keys.storage).update(
            String(f.now) + "\n" + raw,
          ).digest("hex"),
        },
      },
    );
  const handler = (options) =>
    createReadExporter(f.config, {
      kind: "storage",
      key: f.keys.storage,
      expiresAt: new Date(f.now + 60000).toISOString(),
      source: s.storage,
      now: () => f.now,
      ...options,
    });
  try {
    assert.equal(
      (await handler()(signed('{"operation":"delete"}'))).status,
      403,
    );
    assert.equal(
      (await handler()(signed('{"operation":"metadata","extra":true}'))).status,
      400,
    );
    assert.equal(
      (await handler({ expiresAt: new Date(f.now - 1).toISOString() })(
        signed('{"operation":"metadata"}'),
      )).status,
      403,
    );
    assert.equal((await handler()(signed(" ".repeat(8193)))).status, 503);
    assert.equal(s.db.state.queries.length, 0);
    assert.equal(
      (await handler({ maxCatalogBytes: 1 })(signed('{"operation":"catalog"}')))
        .status,
      503,
    );
    assert.equal(
      (await handler({ maxObjectBytes: 2 })(
        signed('{"operation":"storage.get","bucket":"private","name":"a"}'),
      )).status,
      503,
    );
    assert.equal(
      (await handler({
        timeoutMs: 30,
        source: { verify: () => new Promise(() => {}) },
      })(signed('{"operation":"metadata"}'))).status,
      503,
    );
    assert(s.db.state.queries.includes("set local row_security=off"));
  } finally {
    await f.close();
  }
});
test("closing a native executor aborts its own running dump", async () => {
  const f = await networkFixture(),
    n = await nativeFixture(f, { hang: true }),
    native = await createNativeDatabase(f.config, n.options);
  try {
    const pending = native.dump("00000003-0000001A-1", {
      maxBytes: 1024,
      transactionReadOnly: true,
      excludeSchemas: ["vault", "net", "cron", "pgsodium"],
    });
    const rejected = assert.rejects(pending, /aborted/);
    await native.close();
    await rejected;
    assert(n.killed);
  } finally {
    await native.close();
    await f.close();
  }
});
