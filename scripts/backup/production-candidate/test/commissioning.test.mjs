import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { commissioningPlan } from "../commissioning-plan.mjs";
import {
  createMonitorTestOutbox,
  runMonitorCommission,
} from "../monitor-commissioning.mjs";
import { fixture } from "../fixture.mjs";
import { createBackupCoordinator } from "../coordinator-state.mjs";

function storage() {
  const data = new Map();
  let tail = Promise.resolve();
  return {
    transaction(fn) {
      const r = tail.then(() =>
        fn({
          get: async (k) => structuredClone(data.get(k)),
          put: async (k, v) => data.set(k, structuredClone(v)),
        })
      );
      tail = r.catch(() => {});
      return r;
    },
  };
}
const operationId = "11111111-2222-4333-8444-555555555555";
test("first coordinator claim requires the prior manual point and respects twelve hours without fabricating health", async () => {
  const c = fixture(),
    now = Date.now(),
    request = {
      operationId,
      projectRef: c.anchors.production.projectRef,
      repository: c.anchors.production.repository,
      leaseMs: 60000,
      maxDestinationBytes: 1048576,
      maxSourceRequests: 10,
      budget: {
        monthUTC: new Date(now).toISOString().slice(0, 7),
        observedAtUTC: new Date(now).toISOString(),
        reportedMonthSpendUpperMicroUSD: 0,
      },
    };
  for (
    const baseline of [
      undefined,
      new Date(now + 1000).toISOString(),
      new Date(now - 3600000).toISOString(),
      new Date(now - 13 * 3600000).toISOString(),
    ]
  ) {
    const s = storage(),
      coordinator = createBackupCoordinator(s, {
        projectRef: request.projectRef,
        repository: request.repository,
        requireInitialPoint: true,
        initialDatabaseCapturedAt: baseline,
        now: () => now,
      });
    if (!baseline || Date.parse(baseline) > now) {
      await assert.rejects(
        coordinator.claim(request),
        /previous_capture_point_required/,
      );
    } else if (now - Date.parse(baseline) < 12 * 3600000) {
      assert.equal(
        (await coordinator.claim(request)).status,
        "twelve_hour_interval_not_elapsed",
      );
    } else assert.equal((await coordinator.claim(request)).execute, true);
  }
});
function setup() {
  const now = Date.now(), sent = [], store = storage();
  const env = {
    MONITOR_MANUAL_ENABLED: "true",
    MONITOR_TEST_ENABLED: "true",
    ALERTS_ENABLED: "true",
    BACKUP_COMMISSIONING_ID: operationId,
    BACKUP_COMMISSIONING_EXPIRES_AT: new Date(now + 60000).toISOString(),
    BACKUP_ALERT_EMAIL: {
      send: async (message) => {
        sent.push(message);
        return { messageId: "synthetic" };
      },
    },
  };
  return { env, sent, now, testOutbox: createMonitorTestOutbox(store) };
}
test("two controlled messages are ordered, deduplicated and never publish real health", async () => {
  const f = setup();
  for (const state of ["late", "late", "healthy", "healthy", "late"]) {
    await runMonitorCommission(f.env, { operationId, mode: "test", state }, {
      testOutbox: f.testOutbox,
    });
  }
  assert.equal(f.sent.length, 2);
  assert(
    f.sent.every((m) =>
      m.text.includes("Ensaio controlado") && m.to === "abuse@xfindersites.fun"
    ),
  );
  assert.match(f.sent[1].subject, /recuperacao/);
});
test("uncertain delivery is not retried and does not allow recovery message", async () => {
  const f = setup();
  f.env.BACKUP_ALERT_EMAIL.send = async () => {
    f.sent.push({});
    throw Error("synthetic lost receipt");
  };
  await assert.rejects(
    runMonitorCommission(f.env, { operationId, mode: "test", state: "late" }, {
      testOutbox: f.testOutbox,
    }),
  );
  assert.equal(
    (await runMonitorCommission(f.env, {
      operationId,
      mode: "test",
      state: "late",
    }, { testOutbox: f.testOutbox })).status,
    "test_delivery_confirmation_pending",
  );
  await assert.rejects(
    runMonitorCommission(
      f.env,
      { operationId, mode: "test", state: "healthy" },
      { testOutbox: f.testOutbox },
    ),
  );
  assert.equal(f.sent.length, 1);
});
test("expired, foreign, closed or unauthorized test fails before delivery", async () => {
  for (
    const change of [
      { MONITOR_MANUAL_ENABLED: "false" },
      { MONITOR_TEST_ENABLED: "false" },
      { ALERTS_ENABLED: "false" },
      { BACKUP_COMMISSIONING_EXPIRES_AT: new Date(0).toISOString() },
      { BACKUP_COMMISSIONING_ID: "foreign" },
    ]
  ) {
    const f = setup();
    await assert.rejects(
      runMonitorCommission({ ...f.env, ...change }, {
        operationId,
        mode: "test",
        state: "late",
      }, { testOutbox: f.testOutbox }),
    );
    assert.equal(f.sent.length, 0);
  }
});
test("commissioning plan reuses source keys without extending validity and has no schedule", () => {
  const config = fixture(), now = Date.now();
  config.observed.leaseAuthorityOrigin = "https://coordinator.invalid";
  config.observed.storageFunctionId = operationId;
  const input = {
    operationId,
    expiresAt: new Date(now + 60000).toISOString(),
    sourceExpiries: {
      storage: new Date(now + 86400000).toISOString(),
      sites: new Date(now + 86400000).toISOString(),
    },
    now,
  };
  const p = commissioningPlan(config, input);
  assert.equal(
    p.coordinator.sourceRoles.storage.protectedInputReference,
    "PRODUCTION_STORAGE_HMAC_HEX",
  );
  assert.equal(p.exporters.sourceHmacValidityExtended, false);
  assert.deepEqual(p.workflow.schedule, []);
  assert.equal(p.sharedBudget.stopUSD, 4.5);
  assert.throws(() =>
    commissioningPlan(config, {
      ...input,
      expiresAt: new Date(now + 3600001).toISOString(),
    })
  );
});
test("manual workflow passes coordinator and all source entries, keeps legacy gates isolated and creates receipts", async () => {
  const text = await readFile(
    new URL("../workflow.recurring.example.yml", import.meta.url),
    "utf8",
  );
  assert(!/^\s*schedule:/m.test(text));
  for (
    const field of [
      "COORDINATOR_URL",
      "COORDINATOR_RUNNER_KEY",
      "PRODUCTION_RECURRING_BUDGET_VERIFIED",
      "PRODUCTION_STORAGE_HMAC_HEX",
      "PRODUCTION_SITES_HMAC_HEX",
      "PRODUCTION_DB_PASSWORD",
      "production-recurring-receipt.jsonl",
    ]
  ) assert(text.includes(field));
  assert(!text.includes("PRODUCTION_BACKUP_ZERO_COST_VERIFIED"));
  assert.match(text, /recurring-run\.mjs/);
});
test("concurrent controlled tests claim only one delivery", async () => {
  const f = setup();
  await Promise.all(
    [1, 2, 3].map(() =>
      runMonitorCommission(
        f.env,
        { operationId, mode: "test", state: "late" },
        { testOutbox: f.testOutbox },
      )
    ),
  );
  assert.equal(f.sent.length, 1);
});
