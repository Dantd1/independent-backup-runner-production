import { test } from "node:test";
import assert from "node:assert/strict";
import { captureIncrementalArchive } from "../incremental.mjs";
import { capturePreparedArchive } from "../capture.mjs";
import { fixture } from "../fixture.mjs";
import {
  compareManagedMetadata,
  readRestrictedContext,
  RESTRICTED_METADATA_SQL,
  restrictedAclSql,
  restrictedBootstrapSql,
  restrictedConfigurationSql,
} from "../restricted-dump.mjs";

function managed() {
  return {
    format: "xfinder-restricted-managed-v1",
    access: {
      schemaUsage: [],
      schemaCreate: 0,
      memberships: 0,
      sensitiveViews: 0,
    },
    schemas: [{ name: "extensions", owner: "postgres", extension: null }, {
      name: "topology",
      owner: "postgres",
      extension: "postgis_topology",
    }],
    extensions: [{
      name: "postgis",
      version: "3.3.7",
      schema: "extensions",
      owner: "postgres",
      dependencies: [],
    }, {
      name: "postgis_topology",
      version: "3.3.7",
      schema: "topology",
      owner: "postgres",
      dependencies: ["postgis"],
    }],
    config: [{
      extension: "postgis",
      schema: "extensions",
      name: "spatial_ref_sys",
      kind: "r",
      columns: ["srid", "srtext"],
    }],
    configs: [{
      schema: "extensions",
      name: "spatial_ref_sys",
      kind: "r",
      rows: [{ srid: 990001, srtext: "synthetic ' quoted" }],
    }],
    uncovered: [],
    objects: [{
      kind: "schema",
      schema: "extensions",
      name: "",
      arguments: "",
      owner: "postgres",
    }],
    roles: ["postgres", "anon"],
    dataTables: [["public", "fixture"]],
    acl: [],
  };
}

test("restricted bootstrap orders dependencies, leaves extension-owned schemas to their extension and keeps empty ACLs", () => {
  const m = managed(),
    bootstrap = restrictedBootstrapSql(m),
    acl = restrictedAclSql(m);
  assert(bootstrap.includes('create schema "extensions"'));
  assert(!bootstrap.includes('create schema "topology"'));
  assert(
    bootstrap.indexOf('extension "postgis"') <
      bootstrap.indexOf('extension "postgis_topology"'),
  );
  assert(bootstrap.includes("version '3.3.7'"));
  assert(
    acl.includes(
      'revoke all on schema "extensions" from public,"postgres","anon" cascade',
    ),
  );
  assert(!acl.includes("grant "));
  const data = restrictedConfigurationSql(m);
  assert(data.includes("json_populate_recordset"));
  assert(data.includes("synthetic '' quoted"));
});

test("restricted context refuses unknown technical data, missing or duplicated configurations, column drift and dependency cycles", async () => {
  for (
    const mutate of [
      (m) => m.uncovered.push("extensions.application_data"),
      (m) =>
        m.config.push({
          schema: "extensions",
          name: "unknown",
          kind: "r",
          columns: [],
        }),
      (m) => m.configs = [],
      (m) => m.configs.push({ ...m.configs[0] }),
      (m) => delete m.configs[0].rows[0].srtext,
      (m) => m.extensions[0].dependencies.push("postgis_topology"),
    ]
  ) {
    const m = managed();
    mutate(m);
    assert.throws(() => {
      restrictedBootstrapSql(m);
      restrictedConfigurationSql(m);
    });
  }
  const m = managed();
  let payloadReads = 0;
  await assert.rejects(
    readRestrictedContext({
      unsafe: async (query) => {
        if (query === RESTRICTED_METADATA_SQL) return [{ managed: m }];
        if (query.startsWith("select attname")) return [{ attname: "srid" }];
        payloadReads++;
        return [];
      },
    }),
    /view_columns_drift/,
  );
  assert.equal(payloadReads, 0);
});

test("managed restore detects ACL, schema, version and object drift rather than discarding differences", () => {
  const original = managed();
  compareManagedMetadata(original, structuredClone(original));
  for (
    const mutate of [
      (m) => m.schemas[0].owner = "anon",
      (m) => m.extensions[0].version = "new",
      (m) => m.objects = [],
      (m) =>
        m.acl.push({
          kind: "schema",
          schema: "extensions",
          name: "",
          arguments: "",
          owner: "postgres",
          grantee: "PUBLIC",
          privilege: "USAGE",
          grantable: false,
        }),
    ]
  ) {
    const changed = structuredClone(original);
    mutate(changed);
    assert.throws(
      () => compareManagedMetadata(original, changed),
      /metadata_mismatch/,
    );
  }
});

test("restricted source rejects technical schema access, CREATE, memberships and indirect Vault views before reading data", async () => {
  for (
    const mutate of [
      (m) => m.access.schemaUsage.push("vault"),
      (m) => m.access.schemaCreate = 1,
      (m) => m.access.memberships = 1,
      (m) => m.access.sensitiveViews = 1,
    ]
  ) {
    const m = managed();
    mutate(m);
    let calls = 0;
    await assert.rejects(
      readRestrictedContext({
        unsafe: async (q) => {
          calls++;
          assert.equal(q, RESTRICTED_METADATA_SQL);
          return [{ managed: m }];
        },
      }),
      /effective_scope_rejected/,
    );
    assert.equal(calls, 1);
  }
});

test("restricted source rejects a filtered or redirected owner view before configuration data is read", async () => {
  const m = managed();
  let payloadReads = 0;
  await assert.rejects(
    readRestrictedContext({
      unsafe: async (q) => {
        if (q === RESTRICTED_METADATA_SQL) return [{ managed: m }];
        if (q.startsWith("select attname")) {
          return m.config[0].columns.map((attname) => ({
            attname,
            definition:
              "SELECT srid,srtext FROM extensions.spatial_ref_sys WHERE false;",
          }));
        }
        payloadReads++;
        return [];
      },
    }),
    /view_definition_drift/,
  );
  assert.equal(payloadReads, 0);
});

test("restricted capture reserves the context upper bound before database or provider I/O", async () => {
  const config = fixture();
  config.quota.captureReadBytes = 70 * 1024 * 1024;
  config.quota.supabaseEgressRemainingBytes = 1024 * 1024 * 1024;
  let reads = 0;
  await assert.rejects(
    captureIncrementalArchive(config, {
      native: {
        dumpProfile: "restricted-v1",
        sql: {
          begin() {
            reads++;
            throw Error("unexpected_io");
          },
        },
        contextReader() {},
      },
      destination: {},
      request() {
        reads++;
        throw Error("unexpected_io");
      },
      recipient: "synthetic",
      keyVersion: "synthetic",
      now: Date.now(),
      retainUntil: Date.now() + 86400000,
      maxDumpBytes: 1024 * 1024,
      sourceLimits: { maxBytes: 64 * 1024 * 1024 },
      maxUploadBytes: 128 * 1024 * 1024,
    }),
    /incremental_limits_required/,
  );
  assert.equal(reads, 0);
  await assert.rejects(
    capturePreparedArchive(config, {
      native: { dumpProfile: "restricted-v1" },
    }),
    /requires_incremental_pipeline/,
  );
});
