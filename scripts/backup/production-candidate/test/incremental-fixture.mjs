import { fixture } from "../fixture.mjs";
import { INSPECT_DATABASE_SQL } from "../database.mjs";
export function incrementalFixture(f, { storage = 24, r2 = 4, kv = 2 } = {}) {
  let clock = f.now, generation = 0, objectReads = 0;
  const rows = new Map();
  for (const [kind, total] of [["storage", storage], ["r2", r2], ["kv", kv]]) {
    for (let i = 0; i < total; i++) {
      const key = kind + "/" + i;
      rows.set(key, { kind, index: i, key, version: 1 });
    }
  }
  function config() {
    const c = fixture(clock);
    c.quota.captureReadBytes = 128 * 1024 * 1024;
    c.quota.supabaseEgressRemainingBytes = 1000000000;
    c.quota.downloadRemainingBytes = 1000000000;
    c.quota.storedBytes = f.state.storedBytes || 1000;
    return c;
  }
  function metadata(row) {
    if (row.kind === "storage") {
      return {
        id: "synthetic-" + row.index,
        bucket: "private",
        name: row.key,
        size: 64,
        etag: '"v' + row.version + '"',
        updated: "version-" + row.version,
      };
    }
    if (row.kind === "r2") {
      return {
        key: row.key,
        size: 64,
        etag: '"v' + row.version + '"',
        httpMetadata: { contentType: "application/octet-stream" },
      };
    }
    return { name: row.key, metadata: { purpose: "synthetic" } };
  }
  const bytes = (row) => Buffer.alloc(64, (row.index + row.version) % 255);
  const native = {
    sql: {
      async begin(mode, fn) {
        if (mode !== "isolation level repeatable read read only") {
          throw Error(
            "unexpected_transaction",
          );
        }
        return fn({
          async unsafe(q) {
            if (q.startsWith("set local")) return [];
            if (q === INSPECT_DATABASE_SQL) {
              return [{
                marker: {
                  environment: "production",
                  project_ref: f.config.anchors.production.projectRef,
                },
                role: "production-db",
                read_only: "on",
                isolation: "repeatable read",
                version: 170006,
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
              }];
            }
            if (q.includes("pg_export_snapshot")) {
              return [{
                snapshot: "00000003-0000001A-1",
                captured_at: new Date(clock).toISOString(),
              }];
            }
            throw Error("unexpected_query");
          },
        });
      },
    },
    async dump() {
      return Buffer.from("PGDMP synthetic generation " + generation);
    },
    async contextReader() {
      return {
        roles: [{ rolname: "app-reader", rolsuper: false }],
        memberships: [],
      };
    },
  };
  const request = async ({ source, operation, name, bucket }) => {
    if (operation === "metadata") {
      return Response.json({
        environment: "production",
        readOnly: true,
        keyId: f.config.observed.credentials[source].issuerId,
        expiresAt: new Date(clock + 60000).toISOString(),
        projectRef: f.config.anchors.production.projectRef,
        r2Bucket: f.config.anchors.production.r2Bucket,
        kvNamespace: f.config.anchors.production.kvNamespace,
      });
    }
    if (operation === "catalog") {
      return Response.json({
        catalog: {
          buckets: [{ id: "private", public: false }],
          objects: [...rows.values()].filter((r) => r.kind === "storage").map(
            metadata,
          ),
        },
      });
    }
    if (operation === "sites.catalog") {
      return Response.json({
        objects: [...rows.values()].filter((r) => r.kind === "r2").map(
          metadata,
        ),
        keys: [...rows.values()].filter((r) => r.kind === "kv").map(metadata),
      });
    }
    const row = rows.get(name);
    if (
      !row || operation !== row.kind + ".get" ||
      row.kind === "storage" && bucket !== "private"
    ) return new Response("", { status: 404 });
    if (row.kind !== "kv") objectReads++;
    return new Response(bytes(row), {
      headers: { etag: '"v' + row.version + '"' },
    });
  };
  return {
    config,
    native,
    request,
    get clock() {
      return clock;
    },
    get objectReads() {
      return objectReads;
    },
    get records() {
      return rows.size + 1;
    },
    advance() {
      clock += 12 * 3600000;
      generation++;
      f.state.clock = clock;
    },
    change(key) {
      rows.get(key).version++;
    },
    remove(key) {
      rows.delete(key);
    },
    expected() {
      return new Map([...rows.values()].map((row) => [row.key, bytes(row)]));
    },
  };
}
