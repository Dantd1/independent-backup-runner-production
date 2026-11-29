import { test } from "node:test";
import assert from "node:assert/strict";
import {
  downloadCostUpperMicroUSD,
  reserveMonthlyBackupBudget,
} from "../monthly-budget.mjs";
import {
  assessProductionBackupHealth,
  productionRecurringReadiness,
} from "../recurring-readiness.mjs";
const now = Date.parse("2026-11-28T13:00:00Z");
function ledger() {
  const data = new Map();
  let queue = Promise.resolve();
  return {
    data,
    transaction(fn) {
      const next = queue.then(async () => {
        const staged = new Map(structuredClone([...data]));
        const r = await fn({
          get: async (k) => structuredClone(staged.get(k)),
          put: async (k, v) => staged.set(k, structuredClone(v)),
        });
        data.clear();
        for (const [k, v] of staged) data.set(k, v);
        return r;
      });
      queue = next.catch(() => {});
      return next;
    },
  };
}
const request = (requestId, extra = {}) => ({
  requestId,
  participant: "production",
  observedAtUTC: new Date(now).toISOString(),
  monthUTC: "2026-11",
  forecastMicroUSD: 100000,
  reportedMonthSpendUpperMicroUSD: 0,
  ...extra,
});
test("shared atomic reservations prevent parallel overspend across environments", async () => {
  const s = ledger();
  const results = await Promise.all([
    reserveMonthlyBackupBudget(
      s,
      request("prod", { forecastMicroUSD: 3000000 }),
      now,
    ),
    reserveMonthlyBackupBudget(
      s,
      request("stage", { participant: "staging", forecastMicroUSD: 2000000 }),
      now,
    ),
  ]);
  assert.equal(results.filter((r) => r.execute).length, 1);
  assert.equal(results[1].status, "blocked_before_ceiling");
});
test("duplicates cannot execute again and changed reservations are refused", async () => {
  const s = ledger();
  await reserveMonthlyBackupBudget(s, request("same"), now);
  assert.equal(
    (await reserveMonthlyBackupBudget(s, request("same"), now)).execute,
    false,
  );
  await assert.rejects(
    reserveMonthlyBackupBudget(
      s,
      request("same", { forecastMicroUSD: 1 }),
      now,
    ),
    /conflict/,
  );
  await reserveMonthlyBackupBudget(
    s,
    request("same", { reportedMonthSpendUpperMicroUSD: 5000000 }),
    now,
  );
  assert.equal(
    (await reserveMonthlyBackupBudget(s, request("after-duplicate"), now))
      .execute,
    false,
  );
});
test("alert precedes the conservative stop and reservations are not refunded after failures", async () => {
  const s = ledger();
  const r = await reserveMonthlyBackupBudget(
    s,
    request("failed-run", { forecastMicroUSD: 3750000 }),
    now,
  );
  assert(r.earlyAlertRequired);
  assert.equal(
    (await reserveMonthlyBackupBudget(
      s,
      request("next", { forecastMicroUSD: 750001 }),
      now,
    )).status,
    "blocked_before_ceiling",
  );
  assert.equal(
    s.data.get("monthly-backup-budget/2026-11").reservationCount,
    1,
  );
});
test("billing observations cannot lower the accumulated upper bound", async () => {
  const s = ledger();
  await reserveMonthlyBackupBudget(
    s,
    request("first", { reportedMonthSpendUpperMicroUSD: 4000000 }),
    now,
  );
  assert.equal(
    (await reserveMonthlyBackupBudget(
      s,
      request("next", { forecastMicroUSD: 400001 }),
      now,
    )).status,
    "blocked_before_ceiling",
  );
  const blocked = ledger();
  assert.equal(
    (await reserveMonthlyBackupBudget(
      blocked,
      request("high", { reportedMonthSpendUpperMicroUSD: 5000000 }),
      now,
    )).execute,
    false,
  );
  assert.equal(
    (await reserveMonthlyBackupBudget(blocked, request("lower"), now)).execute,
    false,
  );
});
test("stale observations, different month and local nontransactional adapters fail closed", async () => {
  await assert.rejects(
    reserveMonthlyBackupBudget(
      ledger(),
      request("stale", { observedAtUTC: "2026-11-28T12:29:59Z" }),
      now,
    ),
  );
  await assert.rejects(
    reserveMonthlyBackupBudget(
      ledger(),
      request("month", { monthUTC: "2026-12" }),
      now,
    ),
  );
  await assert.rejects(reserveMonthlyBackupBudget({}, request("local"), now));
  assert.equal(downloadCostUpperMicroUSD(1000000000), 10000);
});
test("UTC month rollover preserves history, not a daily reset", async () => {
  const s = ledger();
  await reserveMonthlyBackupBudget(s, request("nov"), now);
  const dec = Date.parse("2026-12-01T00:00:00Z");
  await reserveMonthlyBackupBudget(
    s,
    request("dec", {
      observedAtUTC: new Date(dec).toISOString(),
      monthUTC: "2026-12",
    }),
    dec,
  );
  assert.equal(s.data.get("monthly-backup-budget/2026-11").reservationCount, 1);
  assert.equal(s.data.get("monthly-backup-budget/2026-12").reservationCount, 1);
});
test("readiness cannot activate and requires actual integrations and alert evidence", () => {
  const r = productionRecurringReadiness({});
  assert.equal(r.status, "activation_blocked");
  assert(r.missing.includes("monthlyLedgerIntegrated"));
  assert.equal(r.scheduleEnabled, false);
  const ready = productionRecurringReadiness(
    Object.fromEntries(r.missing.map((key) => [key, true])),
  );
  assert.equal(ready.status, "ready_for_specific_activation_approval");
  assert.equal(ready.activationAuthorized, false);
  assert.equal(ready.scheduleEnabled, false);
});
test("monitor uses oldest essential data point, rejects partial or foreign receipts", () => {
  const h = {
    format: "xfinder-production-backup-health-v1",
    environment: "production",
    projectRef: "ozryyalyaquujtfaudzi",
    complete: true,
    exportersClosed: true,
    tables: 126,
    files: 14961,
    completedAt: new Date(now).toISOString(),
    databaseCapturedAt: new Date(now - 1000).toISOString(),
    filesCapturedAt: new Date(now - 23 * 3600000).toISOString(),
  };
  assert.equal(assessProductionBackupHealth(h, now).state, "critical");
  assert.equal(
    assessProductionBackupHealth({
      ...h,
      filesCapturedAt: new Date(now - 3600000).toISOString(),
    }, now).state,
    "healthy",
  );
  assert.equal(
    assessProductionBackupHealth({
      ...h,
      filesCapturedAt: new Date(now - 17 * 3600000).toISOString(),
    }, now).state,
    "late",
  );
  assert.equal(
    assessProductionBackupHealth({
      ...h,
      filesCapturedAt: new Date(now - 25 * 3600000).toISOString(),
    }, now).state,
    "rpo_exceeded",
  );
  assert.throws(() =>
    assessProductionBackupHealth({ ...h, environment: "staging" }, now)
  );
  assert.throws(() =>
    assessProductionBackupHealth({ ...h, complete: false }, now)
  );
});

test("a month of monitor checks fits individual Durable Object values without a growing reservation array", async () => {
  const data = new Map();
  let largest = 0;
  const tx = {
    get: async (key) => structuredClone(data.get(key)),
    put: async (key, value) => {
      const size = Buffer.byteLength(JSON.stringify(value));
      largest = Math.max(largest, size);
      assert(size < 128 * 1024);
      data.set(key, structuredClone(value));
    },
  };
  const store = { transaction: (fn) => fn(tx) };
  for (let i = 0; i < 3100; i++) {
    await reserveMonthlyBackupBudget(
      store,
      request("monitor-" + i, { participant: "monitor", forecastMicroUSD: 2 }),
      now,
    );
  }
  assert.equal(
    data.get("monthly-backup-budget/2026-11").reservationCount,
    3100,
  );
  assert(largest < 1024);
});
