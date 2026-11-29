import test from "node:test";
import assert from "node:assert/strict";
import {
  createSharedConsumptionAuthority,
  runSharedReadOperation,
} from "../shared-consumption.mjs";
import { reserveMonthlyBackupBudget } from "../monthly-budget.mjs";

function setup() {
  const data = new Map();
  let tail = Promise.resolve(), at = Date.parse("2026-11-28T14:00:00Z");
  const storage = {
    get: async (k) => structuredClone(data.get(k)),
    transaction(fn) {
      const p = tail.then(async () => {
        const copy = new Map(structuredClone([...data]));
        const result = await fn({
          get: async (k) => structuredClone(copy.get(k)),
          put: async (k, v) => copy.set(k, structuredClone(v)),
        });
        data.clear();
        for (const [k, v] of copy) data.set(k, v);
        return result;
      });
      tail = p.catch(() => {});
      return p;
    },
  };
  const now = () => at,
    authority = createSharedConsumptionAuthority(storage, {
      accountReference: "synthetic-account",
      now,
    });
  const request = (operationId = "one", participant = "staging") => ({
    operationId,
    participant,
    accountReference: "synthetic-account",
    maxDownloadBytes: 1000,
    maxRequests: 2,
    leaseMs: 60000,
    otherCostUpperMicroUSD: 0,
    budget: {
      monthUTC: "2026-11",
      observedAtUTC: new Date(at).toISOString(),
      reportedMonthSpendUpperMicroUSD: 0,
    },
  });
  return {
    data,
    storage,
    authority,
    now,
    request,
    advance: () => {
      at += 60001;
    },
  };
}
test("production, monitor and external consumers debit one monthly ledger", async () => {
  const f = setup();
  for (
    const [requestId, participant] of [["prod", "production"], [
      "mon",
      "monitor",
    ]]
  ) {
    await reserveMonthlyBackupBudget(f.storage, {
      requestId,
      participant,
      forecastMicroUSD: 100,
      ...f.request().budget,
    }, f.now());
  }
  for (const p of ["staging", "vault", "recovery"]) {
    assert.equal((await f.authority.reserve(f.request(p, p))).execute, true);
  }
  const ledger = f.data.get("monthly-backup-budget/2026-11");
  assert.equal(ledger.reservationCount, 5);
  assert.equal(ledger.reservedMicroUSD, 203);
});
test("competing reservations stop before 4.50 and cannot mint another budget", async () => {
  const f = setup(),
    request = (id) => ({ ...f.request(id), otherCostUpperMicroUSD: 2300000 });
  const results = await Promise.all([
    f.authority.reserve(request("a")),
    f.authority.reserve(request("b")),
  ]);
  assert.equal(results.filter((r) => r.execute).length, 1);
  assert.equal((await f.authority.reserve(request("a"))).execute, false);
});
test("failed work retains reservation, closes grant, and restart cannot replay it", async () => {
  const f = setup(), req = f.request();
  let calls = 0;
  await assert.rejects(
    runSharedReadOperation(req, {
      authority: f.authority,
      now: f.now,
      allowRequest: () => true,
      work: async ({ request }) => {
        await request("https://synthetic.invalid");
        throw Error("synthetic_failure");
      },
      fetcher: async () => {
        calls++;
        return new Response("test");
      },
    }),
    /synthetic_failure/,
  );
  assert.equal(calls, 1);
  assert.equal(f.data.get("monthly-backup-budget/2026-11").reservedMicroUSD, 1);
  const restarted = createSharedConsumptionAuthority(f.storage, {
    accountReference: "synthetic-account",
    now: f.now,
  });
  assert.equal((await restarted.reserve(req)).execute, false);
  await assert.rejects(restarted.assertLive(req), /closed_or_expired/);
});
test("stale billing, cross-account and unknown participant stop before transport", async () => {
  const f = setup();
  for (
    const req of [{ ...f.request(), accountReference: "foreign" }, {
      ...f.request(),
      participant: "unknown",
    }, {
      ...f.request(),
      budget: { ...f.request().budget, observedAtUTC: "2026-11-27T00:00:00Z" },
    }]
  ) await assert.rejects(f.authority.reserve(req));
  assert.equal(f.data.size, 0);
});
test("metered transport rejects excess bytes, disallowed destinations and expired leases", async () => {
  for (const mode of ["bytes", "policy", "expiry"]) {
    const f = setup();
    let calls = 0;
    await assert.rejects(
      runSharedReadOperation({ ...f.request(), maxDownloadBytes: 3 }, {
        authority: f.authority,
        now: f.now,
        allowRequest: () => mode !== "policy",
        fetcher: async () => {
          calls++;
          return new Response("oversized");
        },
        work: async ({ request }) => {
          if (mode === "expiry") f.advance();
          await request("https://synthetic.invalid");
        },
      }),
    );
    assert.equal(calls, mode === "bytes" ? 1 : 0);
    assert.equal(f.data.get("shared-consumer/one").closed, true);
  }
});
test("closed authority never falls back to an unmetered read", async () => {
  const f = setup();
  let calls = 0;
  await assert.rejects(runSharedReadOperation(f.request(), {
    authority: f.authority,
    now: f.now,
    allowRequest: () => true,
    fetcher: async () => {
      calls++;
      return new Response("ok");
    },
    work: async ({ request }) => {
      await f.authority.close(f.request());
      await request("https://synthetic.invalid");
    },
  }));
  assert.equal(calls, 0);
});
