import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers";
import {
  createNativeDumpTelemetry,
  NATIVE_DUMP_TELEMETRY_LIMITS as limits,
  sanitizeNativeDumpTelemetry,
} from "../native-dump-telemetry.mjs";
const enc = (s) => new TextEncoder().encode(s);
function setup(onEvent) {
  let at = 0, wall = Date.parse("2026-12-09T23:00:00Z");
  const events = [];
  const t = createNativeDumpTelemetry({
    deadlineMs: 600000,
    monotonicNow: () => at,
    wallNow: () => wall,
    onEvent: onEvent ?? ((e) => events.push(e)),
  });
  return {
    t,
    events,
    advance: (ms) => {
      at += ms;
      wall += ms;
    },
    wall: (ms) => wall = ms,
  };
}
test("no stdout reports null timestamps and original deadline, stable terminal event", () => {
  const f = setup();
  f.t.start();
  f.t.spawned();
  f.advance(600000);
  const r = f.t.finish("native_dump_deadline");
  assert.equal(r.deadlineMs, 600000);
  assert.equal(r.elapsedMs, 600000);
  assert.equal(r.phase, "waiting_for_output");
  assert.equal(r.stdoutBytes, 0);
  assert.equal(r.firstStdoutAfterMs, null);
  assert.equal(r.stdoutIdleMs, null);
  assert.equal(r.outcome, "failed");
  f.advance(1000);
  assert.deepEqual(f.t.finish("native_dump_complete"), r);
  assert.equal(f.events.filter((e) => e.event === "finish").length, 1);
});
test("partial output distinguishes age and total bytes without retaining content", () => {
  const f = setup();
  f.t.start();
  f.t.spawned();
  f.advance(10);
  f.t.stdout(123);
  f.advance(20);
  f.t.stdout(5);
  f.advance(570);
  const r = f.t.finish("native_dump_deadline");
  assert.equal(r.firstStdoutAfterMs, 10);
  assert.equal(r.lastStdoutAfterMs, 30);
  assert.equal(r.stdoutIdleMs, 570);
  assert.equal(r.stdoutBytes, 128);
  assert.equal(r.phase, "stdout_started");
});
test("fragmented verbose lines produce fixed phases only, raw names and credential bait absent", () => {
  const f = setup();
  f.t.start();
  f.t.spawned();
  f.t.stderr(enc("pg_dump: reading sch"));
  f.t.stderr(
    enc(
      'emas\npg_dump: dumping contents of table "private.sensitive-record" TOKEN-NEVER-PERSIST\n',
    ),
  );
  f.t.stdout(40);
  f.advance(600000);
  const r = f.t.finish("native_dump_deadline");
  assert.equal(r.phase, "dumping_table_data");
  assert.equal(r.phaseSource, "stderr_category");
  assert.equal(r.phaseAgeMs, 600000);
  for (const token of ["private", "sensitive-record", "TOKEN-NEVER-PERSIST"]) {
    assert(!JSON.stringify(f.events).includes(token));
    assert(!JSON.stringify(r).includes(token));
  }
});
test("unknown/long stderr discarded and parser recovers for next bounded line", () => {
  const f = setup();
  f.t.spawned();
  f.t.stderr(enc("sensitive ".repeat(10000)));
  f.t.stderr(enc("\npg_dump: reading indexes\n"));
  const r = f.t.finish("native_dump_failed");
  assert.equal(r.phase, "reading_indexes");
  assert(!JSON.stringify(f.events).includes("sensitive"));
});
test("phase and progress floods stay below 64 KiB and reserve one terminal event", () => {
  const f = setup();
  f.t.start();
  f.t.spawned();
  for (let n = 0; n < 2000; n++) {
    f.advance(1);
    f.t.stderr(
      enc(n % 2 ? "pg_dump: reading schemas\n" : "pg_dump: reading indexes\n"),
    );
    f.t.sample();
  }
  const r = f.t.finish("native_dump_deadline");
  assert.equal(f.events.length, limits.maxEvents);
  assert.equal(f.events.at(-1).event, "finish");
  assert(r.droppedEvents > 0);
  assert(
    f.events.every((e) =>
      new TextEncoder().encode(JSON.stringify(e)).length <= limits.maxEventBytes
    ),
  );
  assert(f.events.reduce((n, e) => n + JSON.stringify(e).length, 0) <= 65536);
});
test("wall clock changes do not change monotonic duration", () => {
  const f = setup();
  f.t.start();
  f.advance(20);
  f.wall(0);
  f.advance(10);
  assert.equal(f.t.finish("native_dump_complete").elapsedMs, 30);
});
test("backwards diagnostic clock marks invalid without throwing or controlling deadline", () => {
  const f = setup();
  f.advance(20);
  f.t.sample();
  f.advance(-10);
  const r = f.t.finish("native_dump_deadline");
  assert.equal(r.elapsedMs, 20);
  assert.equal(r.clockValid, false);
});
test("observer failures never replace original reason or throw unhandled rejection", async () => {
  const f = setup(() => {
    throw Error("sensitive-observer-error");
  });
  f.t.start();
  const r = f.t.finish("native_dump_deadline");
  assert.equal(r.reason, "native_dump_deadline");
  assert(r.observerFailures > 0);
  assert(!JSON.stringify(r).includes("sensitive-observer-error"));
  const g = setup(() => Promise.reject(Error("sensitive-async-error")));
  g.t.start();
  g.t.finish("native_dump_complete");
  await new Promise((r) => setImmediate(r));
});
test("persistence sanitizer drops arbitrary input keys, code and unsafe signals", () => {
  const f = setup();
  const good = f.t.finish("native_dump_deadline");
  const r = sanitizeNativeDumpTelemetry({
    ...good,
    rawSql: "sensitive",
    host: "sensitive",
    password: "sensitive",
    reason: "sensitive",
    signal: "sensitive",
    exitCode: 12345,
  });
  assert.equal(r.reason, null);
  assert.equal(r.signal, null);
  assert.equal(r.exitCode, null);
  assert(!JSON.stringify(r).includes("sensitive"));
  assert.equal(sanitizeNativeDumpTelemetry({ format: "other" }), null);
});
test("exit/signal is numeric or fixed enum only and phases never come from arbitrary text", () => {
  const f = setup();
  f.t.spawned();
  f.t.stderr(enc("pg_dump: unknown user-defined phase\n"));
  f.t.exited(null, "SIGKILL");
  const r = f.t.finish("native_dump_process_failed");
  assert.equal(r.signal, "SIGKILL");
  assert.equal(r.exitCode, null);
  assert.equal(r.phase, "waiting_for_output");
});
