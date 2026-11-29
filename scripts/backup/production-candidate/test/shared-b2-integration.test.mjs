import test from "node:test";
import assert from "node:assert/strict";
import { createSharedConsumptionAuthority } from "../shared-consumption.mjs";
import { runSharedB2Operation } from "../shared-b2-operation.mjs";
import { createBackupCoordinator } from "../coordinator-state.mjs";
import { withSharedBudgetEntry } from "../shared-budget-entry.mjs";
import { readMonthlyBackupBudget } from "../monthly-budget.mjs";

function setup(start = "2026-11-28T18:00:00Z") {
  const data = new Map();
  let tail = Promise.resolve(), at = Date.parse(start);
  const storage = {
    get: async (key) => structuredClone(data.get(key)),
    transaction(fn) {
      const task = tail.then(async () => {
        const copy = new Map(structuredClone([...data]));
        const result = await fn({
          get: async (key) => structuredClone(copy.get(key)),
          put: async (key, value) => copy.set(key, structuredClone(value)),
        });
        data.clear();
        for (const [key, value] of copy) data.set(key, value);
        return result;
      });
      tail = task.catch(() => {});
      return task;
    },
  };
  const now = () => at;
  const authority = createSharedConsumptionAuthority(storage, {
    accountReference: "synthetic",
    now,
  });
  const request = (participant = "staging", operationId = participant) => ({
    participant,
    operationId,
    accountReference: "synthetic",
    leaseMs: 60000,
    maxRequests: 4,
    maxDownloadBytes: 4096,
    maxUploadBytes: 1024,
    otherCostUpperMicroUSD: 0,
    budget: {
      monthUTC: start.slice(0, 7),
      observedAtUTC: start,
      reportedMonthSpendUpperMicroUSD: 0,
    },
  });
  return {
    data,
    storage,
    now,
    authority,
    request,
    advance: (ms) => {
      at += ms;
    },
  };
}
const url = "https://api005.backblazeb2.com/b2api/v4/synthetic";
const allowed = () => true;

test("staging, vault, recovery, production and monitor use one budget and the monitor sees all reservations", async () => {
  const f = setup();
  const coordinator = createBackupCoordinator(f.storage, {
    projectRef: "a".repeat(20),
    repository: "synthetic/backup",
    now: f.now,
  });
  const production = await coordinator.claim({
    operationId: "production",
    projectRef: "a".repeat(20),
    repository: "synthetic/backup",
    leaseMs: 60000,
    maxDestinationBytes: 1024,
    maxSourceRequests: 1,
    maxUploadBytes: 1024,
    budget: f.request().budget,
  });
  assert.equal(production.execute, true);
  await coordinator.reserveMonitor({
    ...f.request().budget,
    requestId: "monitor",
  });
  for (const participant of ["staging", "vault", "recovery"]) {
    const result = await runSharedB2Operation(f.request(participant), {
      authority: f.authority,
      now: f.now,
      allowRequest: allowed,
      fetcher: async () => new Response("ciphertext"),
      work: async ({ fetcher }) => {
        const r = await fetcher(url, {
          method: "POST",
          body: Buffer.from("encrypted-only"),
        });
        assert.equal(await r.text(), "ciphertext");
      },
    });
    assert.equal(result.executed, true);
    assert.equal(result.usage.uploadedBytes, 14);
    assert.equal(result.usage.requests, 1);
  }
  const state = await coordinator.monitorState();
  assert.deepEqual(
    await f.authority.status(f.request("recovery")),
    state.budget,
  );
  await assert.rejects(
    f.authority.status({ participant: "vault", accountReference: "foreign" }),
  );
  assert.equal(f.data.get("monthly-backup-budget/2026-11").reservationCount, 5);
  assert(
    state.budget.projectedUpperMicroUSD >
      production.budget.projectedUpperMicroUSD,
  );
  assert.equal(state.budget.status, "account_budget_observed");
});

test("shared reservations trigger early warning and blocked observations persist across roles and restart", async () => {
  const f = setup();
  await f.authority.reserve({
    ...f.request("vault"),
    otherCostUpperMicroUSD: 3800000,
  });
  assert.equal(
    (await readMonthlyBackupBudget(f.storage, f.now())).earlyAlertRequired,
    true,
  );
  const rejected = await f.authority.reserve({
    ...f.request("recovery"),
    budget: { ...f.request().budget, reportedMonthSpendUpperMicroUSD: 4600000 },
  });
  assert.equal(rejected.execute, false);
  const state = await readMonthlyBackupBudget(f.storage, f.now());
  assert.equal(state.status, "blocked_before_ceiling");
  assert.equal((await f.authority.reserve(f.request())).execute, false);
});

test("upload budget, foreign host and unbounded bodies fail before network, retaining reservation", async () => {
  for (const mode of ["upload", "host", "stream"]) {
    const f = setup();
    let calls = 0;
    await assert.rejects(runSharedB2Operation(f.request(), {
      authority: f.authority,
      now: f.now,
      allowRequest: allowed,
      fetcher: async () => {
        calls++;
        return new Response("ok");
      },
      work: async ({ fetcher }) =>
        fetcher(mode === "host" ? "https://example.invalid" : url, {
          method: "POST",
          body: mode === "stream" ? new ReadableStream() : Buffer.alloc(1025),
        }),
    }));
    assert.equal(calls, 0);
    assert.equal(f.data.get("shared-consumer/staging").closed, true);
    assert(f.data.get("monthly-backup-budget/2026-11").reservedMicroUSD > 0);
  }
});

test("request and response bounds include retries; callback cannot retain an open transport", async () => {
  const f = setup();
  let retained, calls = 0;
  await runSharedB2Operation({ ...f.request(), maxRequests: 1 }, {
    authority: f.authority,
    now: f.now,
    allowRequest: allowed,
    fetcher: async () => {
      calls++;
      return new Response("ok");
    },
    work: async ({ fetcher }) => {
      retained = fetcher;
      await fetcher(url);
      await assert.rejects(fetcher(url), /http_budget_or_closed/);
    },
  });
  await assert.rejects(retained(url), /shared_b2_request_required/);
  assert.equal(calls, 1);
  assert.equal(
    (await runSharedB2Operation(f.request(), {
      authority: f.authority,
      now: f.now,
      allowRequest: allowed,
      work: () => assert.fail(),
    })).executed,
    false,
  );
  const other = setup();
  await assert.rejects(
    runSharedB2Operation({ ...other.request(), maxDownloadBytes: 2 }, {
      authority: other.authority,
      now: other.now,
      allowRequest: allowed,
      fetcher: async () => new Response("too-large"),
      work: ({ fetcher }) => fetcher(url),
    }),
    /http_bytes_exceeded/,
  );
});

test("month boundary closes existing grants; a new month needs a new reservation", async () => {
  const f = setup("2026-11-30T23:59:50Z");
  const grant = await f.authority.reserve(f.request());
  assert.equal(grant.grant.expiresAt, Date.parse("2026-12-01T00:00:00Z"));
  f.advance(10000);
  await assert.rejects(
    f.authority.assertLive(f.request()),
    /closed_or_expired/,
  );
});

test("protected entry requires role binding and cannot silently fall back without credentials", async () => {
  let called = false;
  for (
    const env of [{}, {
      SHARED_BUDGET_REQUIRED: "true",
      SHARED_BUDGET_INPUT: "{}",
    }]
  ) {
    await assert.rejects(withSharedBudgetEntry("vault", {
      env,
      work: () => {
        called = true;
      },
    }));
  }
  assert.equal(called, false);
});

test("vault and recovery protected entries use only their authenticated role and dispose after work", async () => {
  for (const participant of ["vault", "recovery"]) {
    let retained, calls = 0;
    const binding = { participant, accountReference: "synthetic" };
    const result = await withSharedBudgetEntry(participant, {
      env: {
        SHARED_BUDGET_REQUIRED: "true",
        SHARED_BUDGET_KEY: "synthetic-only-key-for-local-tests",
        SHARED_BUDGET_URL: "https://coordinator.invalid",
        SHARED_BUDGET_INPUT: JSON.stringify(binding),
      },
      fetcher: (url, options) => {
        calls++;
        assert.equal(new URL(url).pathname, `/consumer/${participant}/status`);
        assert.equal(JSON.parse(options.body).participant, participant);
        assert(options.headers["x-coordinator-signature"]);
        return Response.json({ status: "account_budget_observed" });
      },
      work: async ({ authority, request }) => {
        retained = authority;
        return await authority.status(request);
      },
    });
    assert.equal(result.status, "account_budget_observed");
    await assert.rejects(retained.status(binding), /client_closed/);
    assert.equal(calls, 1);
  }
});
