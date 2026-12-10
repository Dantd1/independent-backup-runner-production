import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createNativeDatabase } from "../native.mjs";
import { fixture } from "../fixture.mjs";
import { INSPECT_DATABASE_SQL, withDatabaseSnapshot } from "../database.mjs";
import { createNativeDumpTelemetry } from "../native-dump-telemetry.mjs";
const root = path.resolve("scratch/native-dump-telemetry-tests");
await mkdir(root, { recursive: true });
const caFile = path.join(root, "synthetic-ca.pem");
await writeFile(
  caFile,
  "-----BEGIN CERTIFICATE-----\nSYNTHETIC ONLY\n-----END CERTIFICATE-----\n",
);
globalThis.fetch = () => {
  throw Error("network_forbidden_in_native_telemetry_validation");
};
async function run(mode) {
  const config = fixture(), events = [], calls = [], order = [];
  let killed = false, interval, sqlQueries = 0;
  const native = await createNativeDatabase(config, {
    connection: {
      host: "db." + config.anchors.production.projectRef + ".supabase.co",
      port: 5432,
      user: config.observed.credentials.database.issuerId,
      database: "postgres",
      password: Buffer.from("SYNTHETIC-SECRET-MUST-NOT-LEAK"),
    },
    caFile,
    binary: path.join(root, "pg_dump"),
    timeoutMs: 50,
    onDumpTelemetry: (e) => {
      events.push(e);
      if (e.event === "finish") order.push("terminal");
      if (mode === "observer_failure") throw Error("SENSITIVE-OBSERVER-TEXT");
    },
    sqlFactory: () => ({
      unsafe: () => {
        sqlQueries++;
        throw Error("real_sql_forbidden");
      },
      end: async () => {},
    }),
    spawnProcess: (_b, args, opts) => {
      calls.push({ args, opts });
      if (mode === "spawn_failure" && args[0] !== "--version") {
        throw Error("SENSITIVE-PROCESS-TEXT");
      }
      const c = new EventEmitter();
      c.stdout = new PassThrough();
      c.stderr = new PassThrough();
      c.kill = () => {
        killed = true;
        order.push("kill");
        clearInterval(interval);
        queueMicrotask(() => c.emit("close", 137));
      };
      queueMicrotask(() => {
        if (args[0] === "--version") {
          c.stdout.write("pg_dump (PostgreSQL) 17.6\n");
          c.emit("close", 0);
          return;
        }
        if (mode === "partial" || mode === "progress") {
          c.stdout.write(Buffer.from("PGDMPpartial"));
        }
        if (mode === "progress") {
          interval = setInterval(() => c.stdout.write(Buffer.alloc(2)), 5);
        }
        if (mode === "phase") {
          c.stderr.write("pg_dump: reading sche");
          c.stderr.write(
            'mas\npg_dump: dumping contents of table "private.SENSITIVE-TABLE" SENSITIVE-STDERR\n',
          );
          c.stdout.write(Buffer.from("PGDMP"));
        }
        if (mode === "success") {
          c.stdout.write(Buffer.from("PGDMPsynthetic"));
          c.emit("close", 0);
        }
        if (mode === "exit_failure") {
          c.stderr.write("SENSITIVE-FAILURE-MESSAGE");
          c.emit("close", 1);
        }
        if (mode === "process_failure") {
          c.emit("error", Error("SENSITIVE-PROCESS-MESSAGE"));
        }
        if (mode === "size_limit") c.stdout.write(Buffer.alloc(2048));
      });
      return c;
    },
  });
  const abort = new AbortController();
  let error, bytes;
  try {
    const pending = native.dump("00000003-0000001A-1", {
      signal: abort.signal,
      maxBytes: 1024,
      transactionReadOnly: true,
      excludeSchemas: ["vault", "net", "cron", "pgsodium"],
    });
    if (mode === "abort") setTimeout(() => abort.abort(), 5);
    bytes = await pending;
  } catch (e) {
    error = e;
  } finally {
    clearInterval(interval);
    bytes?.fill(0);
    await native.close();
  }
  assert.equal(sqlQueries, 0);
  assert.equal(calls.length, 2);
  const command = calls[1];
  assert(command.args.includes("--verbose"));
  assert(command.args.includes("--format=custom"));
  assert(command.args.includes("--compress=6"));
  assert(command.args.includes("--snapshot=00000003-0000001A-1"));
  assert(command.args.includes("--lock-wait-timeout=30s"));
  assert(command.args.includes("--exclude-table-data=vault.*"));
  assert.equal(command.opts.env.PGSSLMODE, "verify-full");
  assert.equal(command.opts.env.PGCONNECT_TIMEOUT, "15");
  assert.equal(
    command.opts.env.PGOPTIONS,
    "-c default_transaction_read_only=on -c statement_timeout=50",
  );
  const terminal = events.filter((e) => e.event === "finish");
  assert.equal(terminal.length, 1);
  assert.equal(terminal[0].deadlineMs, 50);
  assert(!JSON.stringify(events).includes("SENSITIVE"));
  assert(
    !(JSON.stringify(error?.nativeDumpTelemetry) ?? "").includes("SENSITIVE"),
  );
  assert(events.every((e) => JSON.stringify(e).length <= 1024));
  return { events, error, killed, order };
}
for (
  const mode of [
    "no_output",
    "partial",
    "progress",
    "phase",
    "observer_failure",
  ]
) {
  test(
    "real adapter simulated deadline preserves progress and sanitization: " +
      mode,
    async () => {
      const r = await run(mode);
      assert.equal(r.error.safeCode, "native_dump_deadline");
      const d = r.error.nativeDumpTelemetry;
      assert.equal(d.reason, "native_dump_deadline");
      assert.equal(d.deadlineMs, 50);
      assert(r.killed);
      assert(r.order.indexOf("kill") < r.order.indexOf("terminal"));
      if (["partial", "progress", "phase"].includes(mode)) {
        assert(d.stdoutBytes > 0);
      } else assert.equal(d.stdoutBytes, 0);
      if (mode === "phase") assert.equal(d.phase, "dumping_table_data");
      if (mode === "observer_failure") assert(d.observerFailures > 0);
    },
  );
}
for (
  const [mode, reason] of [
    ["success", "native_dump_complete"],
    ["exit_failure", "native_dump_failed"],
    ["process_failure", "native_dump_process_failed"],
    ["spawn_failure", "native_dump_start_failed"],
    ["size_limit", "native_dump_size_limit"],
    ["abort", "native_dump_aborted"],
  ]
) {
  test("instrumentation preserves terminal semantics: " + mode, async () => {
    const r = await run(mode);
    assert.equal(r.events.at(-1).reason, reason);
    if (mode === "success") assert.equal(r.error, undefined);
    else assert.equal(r.error.safeCode, reason);
  });
}
test("snapshot error wrapper retains validated summary, rejects unrelated error fields", async () => {
  const config = fixture(),
    t = createNativeDumpTelemetry({ deadlineMs: 600000 }),
    diagnostic = t.finish("native_dump_deadline");
  let consumed = false;
  const sql = {
    begin: (_mode, fn) =>
      fn({
        unsafe: (q) =>
          Promise.resolve().then(() => {
            if (q.startsWith("set local")) return [];
            if (q === INSPECT_DATABASE_SQL) {
              return [{
                role: config.observed.credentials.database.issuerId,
                marker: {
                  environment: "production",
                  project_ref: config.anchors.production.projectRef,
                },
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
                captured_at: "2026-12-09T23:00:00Z",
              }];
            }
            throw Error("unexpected_synthetic_query");
          }),
      }),
  };
  await assert.rejects(
    withDatabaseSnapshot(config, {
      sql,
      maxDumpBytes: 1024,
      contextReader: () => ({}),
      dump: () => {
        throw Object.assign(Error("ignored"), {
          safeCode: "native_dump_deadline",
          nativeDumpTelemetry: { ...diagnostic, password: "SENSITIVE" },
          raw: "SENSITIVE",
        });
      },
    }, () => {
      consumed = true;
    }),
    (e) =>
      e.safeCode === "native_dump_deadline" &&
      e.nativeDumpTelemetry?.deadlineMs === 600000 &&
      !JSON.stringify(e).includes("SENSITIVE"),
  );
  assert.equal(consumed, false);
});
