import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createBackupCoordinator,
  MAX_LEASE_MS,
} from "../coordinator-state.mjs";
import { createMonitorOutbox } from "../monitor-outbox.mjs";
import { runProductionBackupMonitor } from "../recurring-monitor.mjs";
import {
  createProductionAlertDelivery,
  runProductionMonitorTick,
} from "../monitor-runtime.mjs";
import { runProductionOperation } from "../operational.mjs";
import { fixture } from "../fixture.mjs";
import { boundedHttp } from "../http.mjs";
import { limitedBody } from "../limited-body.mjs";

function storage() {
  const data = new Map();
  let tail = Promise.resolve();
  return {
    data,
    get: async (k) => structuredClone(data.get(k)),
    transaction(fn) {
      const result = tail.then(async () => {
        const copy = new Map(structuredClone([...data]));
        const r = await fn({
          get: async (k) => structuredClone(copy.get(k)),
          put: async (k, v) => copy.set(k, structuredClone(v)),
        });
        data.clear();
        for (const [k, v] of copy) data.set(k, v);
        return r;
      });
      tail = result.catch(() => {});
      return result;
    },
  };
}
function setup() {
  let at = Date.parse("2026-11-28T13:00:00Z");
  const s = storage(),
    c = fixture(at),
    p = c.anchors.production,
    api = createBackupCoordinator(s, {
      projectRef: p.projectRef,
      repository: p.repository,
      now: () => at,
    });
  const request = (operationId) => ({
    operationId,
    projectRef: p.projectRef,
    repository: p.repository,
    leaseMs: 60000,
    maxDestinationBytes: 1048576,
    maxSourceRequests: 2,
    budget: {
      monthUTC: new Date(at).toISOString().slice(0, 7),
      observedAtUTC: new Date(at).toISOString(),
      reportedMonthSpendUpperMicroUSD: 0,
    },
  });
  return {
    s,
    c,
    p,
    api,
    request,
    now: () => at,
    advance: (ms) => {
      at += ms;
    },
  };
}
const outboxClient = (box) => ({
  call: (path, input) =>
    box
      [
        {
          "/prepare-alert": "prepareAlert",
          "/claim-alert": "claimAlert",
          "/ack-alert": "ackAlert",
        }[path]
      ](input),
});

test("atomic lease claim excludes parallel transfers and refuses duplicate execution", async () => {
  const f = setup();
  const r = await Promise.all([
    f.api.claim(f.request("one")),
    f.api.claim(f.request("two")),
  ]);
  assert.equal(r.filter((x) => x.execute).length, 1);
  assert.equal(r[1].status, "another_transfer_active");
  assert.equal(
    (await f.api.claim(f.request("one"))).status,
    "operation_already_claimed",
  );
  assert.equal(
    f.s.data.get("monthly-backup-budget/2026-11").reservationCount,
    1,
  );
});
test("source counters are atomic, response rechecks do not spend another read, close denies both", async () => {
  const f = setup();
  await f.api.claim(f.request("source"));
  await f.api.authorizeSource({ operationId: "source", kind: "storage" });
  await f.api.authorizeSource({ operationId: "source", kind: "sites" });
  await f.api.authorizeSource({
    operationId: "source",
    kind: "storage",
    recheck: true,
  });
  await assert.rejects(
    f.api.authorizeSource({ operationId: "source", kind: "storage" }),
  );
  await f.api.closeSources("source");
  await assert.rejects(f.api.assertLive("source"));
  await assert.rejects(
    f.api.authorizeSource({
      operationId: "source",
      kind: "sites",
      recheck: true,
    }),
  );
});
test("expired lease is fenced on restart; its budget is retained and new operation can proceed", async () => {
  const f = setup();
  await f.api.claim(f.request("old"));
  f.advance(60001);
  const restarted = createBackupCoordinator(f.s, {
    projectRef: f.p.projectRef,
    repository: f.p.repository,
    now: f.now,
  });
  await assert.rejects(restarted.assertLive("old"));
  assert.equal((await restarted.claim(f.request("new"))).execute, true);
  assert.equal(f.s.data.get("operation/old").reason, "lease_expired");
  assert.equal(
    f.s.data.get("monthly-backup-budget/2026-11").reservationCount,
    2,
  );
  await assert.rejects(restarted.complete({ operationId: "old" }));
});
test("health requires source closure and publication; twelve-hour cadence survives state retention", async () => {
  const f = setup();
  await f.api.claim(f.request("capture"));
  const health = {
    format: "xfinder-production-backup-health-v1",
    environment: "production",
    projectRef: f.p.projectRef,
    operationId: "capture",
    complete: true,
    exportersClosed: true,
    completedAt: new Date(f.now()).toISOString(),
    databaseCapturedAt: new Date(f.now()).toISOString(),
    filesCapturedAt: new Date(f.now()).toISOString(),
    tables: 1,
    files: 2,
  };
  const ref = {
    name: "production/health/success.json",
    fileId: "health-version",
  };
  await assert.rejects(
    f.api.complete({ operationId: "capture", health, healthRef: ref }),
  );
  await f.api.closeSources("capture");
  await assert.rejects(
    f.api.complete({
      operationId: "capture",
      health,
      healthRef: { ...ref, name: "production/dump.age" },
    }),
  );
  await f.api.complete({ operationId: "capture", health, healthRef: ref });
  await f.api.fail({ operationId: "capture" });
  assert.equal(f.s.data.get("last-attempt").phase, "complete");
  assert.equal(
    (await f.api.claim(f.request("early"))).status,
    "twelve_hour_interval_not_elapsed",
  );
  f.advance(12 * 3600000);
  assert.equal((await f.api.claim(f.request("due"))).execute, true);
});
test("invalid source binding, oversized lease and exhausted budget never claim an active slot", async () => {
  const f = setup();
  await assert.rejects(
    f.api.claim({ ...f.request("bad"), projectRef: "x".repeat(20) }),
  );
  await assert.rejects(
    f.api.claim({ ...f.request("long"), leaseMs: MAX_LEASE_MS + 1 }),
  );
  const q = f.request("expensive");
  q.budget.reportedMonthSpendUpperMicroUSD = 5000000;
  assert.equal((await f.api.claim(q)).status, "blocked_before_ceiling");
  assert.equal(f.s.data.has("active-operation"), false);
});
test("monitor can alert about coordinator outage using its own durable state, without B2 reads", async () => {
  const f = setup(),
    box = outboxClient(createMonitorOutbox(storage(), { now: f.now }));
  let reads = 0, sends = 0;
  const args = {
    coordinator: {
      call: async () => {
        throw Error("offline");
      },
    },
    outbox: box,
    readHealth: async () => {
      reads++;
    },
    deliverAlert: async () => {
      sends++;
      return { accepted: true };
    },
    projectRef: f.p.projectRef,
    now: f.now,
  };
  assert.equal(
    (await runProductionBackupMonitor(args)).state,
    "coordinator_unavailable",
  );
  await runProductionBackupMonitor(args);
  assert.equal(reads, 0);
  assert.equal(sends, 1);
});
test("lost delivery confirmation is retained without automatic resend or false acknowledgement", async () => {
  const f = setup(),
    state = storage(),
    box = outboxClient(createMonitorOutbox(state, { now: f.now }));
  let sends = 0;
  const args = {
    coordinator: {
      call: async () => {
        throw Error("offline");
      },
    },
    outbox: box,
    readHealth: async () => {},
    deliverAlert: async () => {
      sends++;
      throw Error("delivery_unknown");
    },
    projectRef: f.p.projectRef,
    now: f.now,
  };
  await assert.rejects(runProductionBackupMonitor(args));
  assert.equal(
    (await runProductionBackupMonitor(args)).status,
    "monitor_delivery_confirmation_pending",
  );
  assert.equal(sends, 1);
  assert.equal(state.data.has("monitor-delivered"), false);
});
test("concurrent alert consumers cannot send the same event twice", async () => {
  const box = createMonitorOutbox(storage());
  const event = await box.prepareAlert({ state: "late" });
  const claims = await Promise.all([
    box.claimAlert({ eventId: event.id }),
    box.claimAlert({ eventId: event.id }),
  ]);
  assert.equal(claims.filter((x) => x.execute).length, 1);
  await assert.rejects(box.ackAlert({ eventId: event.id, accepted: false }));
  await box.ackAlert({ eventId: event.id, accepted: true });
  assert.equal(await box.prepareAlert({ state: "late" }), null);
});
test("disabled monitor and alert adapter cannot emit mail or contact a provider", async () => {
  let sent = 0;
  assert.equal(
    (await runProductionMonitorTick({ MONITOR_ENABLED: "false" }, {
      fetcher: () => {
        throw Error("network");
      },
    })).status,
    "production_monitor_disabled",
  );
  assert.throws(() =>
    createProductionAlertDelivery({
      ALERTS_ENABLED: "false",
      BACKUP_ALERT_EMAIL: {
        send: () => {
          sent++;
        },
      },
    })
  );
  assert.equal(sent, 0);
});
test("plain monthly metadata cannot bypass live authority at the operation entry", async () => {
  const f = setup();
  f.c.quota.recurringMonthlyBudget = {
    issuer: "shared-backup-ledger-v1",
    operationId: "forged",
  };
  let runtime = false;
  await assert.rejects(
    runProductionOperation("capture", f.c, {
      runtimeFactory: () => {
        runtime = true;
      },
    }),
    /monthly_budget_live_authority_required/,
  );
  assert.equal(runtime, false);
});

test("runtime closure aborts an active transfer even when its transport ignores abort", async () => {
  const started = Date.now();
  const http = boundedHttp({
    maxRequests: 2,
    maxBytes: 1024,
    timeoutMs: 30000,
    fetcher: () => new Promise(() => {}),
  });
  const pending = http.request("https://synthetic.invalid");
  http.close();
  await assert.rejects(pending, /http_deadline/);
  assert(
    Date.now() - started < 1000,
    "Closure must not wait for the request's thirty-second deadline",
  );
});

test("coordinator body limits include stream size and a stalled stream deadline", async () => {
  await assert.rejects(
    limitedBody(new Response("too large"), 2),
    /bounded_body_limit/,
  );
  await assert.rejects(
    limitedBody(new Response(new ReadableStream({ start() {} })), 16, 10),
    /bounded_body_deadline/,
  );
});
