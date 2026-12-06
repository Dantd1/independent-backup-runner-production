// Async mocks preserve the provider/storage promise contract.
// deno-lint-ignore-file require-await
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AUTOMATIC_INTERVAL_MS,
  bindAutomaticClaim,
  createAutomaticDispatch,
  dispatchAutomaticTick,
  readAutomaticInput,
} from "../automatic-dispatch.mjs";
import { prepareAutomaticInput } from "../automatic-input.mjs";
import { createBackupCoordinator } from "../coordinator-state.mjs";
import { fixture } from "../fixture.mjs";

function setup() {
  let at = Date.parse("2026-11-29T12:00:00Z");
  const data = new Map();
  let tail = Promise.resolve();
  const storage = {
    get: async (k) => structuredClone(data.get(k)),
    put: async (k, v) => data.set(k, structuredClone(v)),
    transaction(fn) {
      const pending = tail.then(async () => {
        const copy = new Map(structuredClone([...data]));
        const tx = {
          get: async (k) => structuredClone(copy.get(k)),
          put: async (k, v) => copy.set(k, structuredClone(v)),
        };
        const result = await fn(tx);
        data.clear();
        for (const [k, v] of copy) data.set(k, v);
        return result;
      });
      tail = pending.catch(() => {});
      return pending;
    },
  };
  const config = fixture(at);
  const capacity = {
    version: 1,
    observedAt: new Date(at).toISOString(),
    allParticipantsIncluded: true,
    allProvidersIncluded: true,
    otherCostUpperMicroUSD: 1000,
    quota: config.quota,
  };
  const dispatchId = "11111111-1111-4111-8111-111111111111";
  data.set("automatic/capacity", capacity);
  data.set("success-health", {
    completedAt: new Date(at - AUTOMATIC_INTERVAL_MS).toISOString(),
  });
  data.set("monthly-backup-admission/2026-11", {
    month: "2026-11",
    version: 1,
    validUntilUTC: "2026-12-01T00:00:00Z",
  });
  const automatic = createAutomaticDispatch(storage, {
    now: () => at,
    randomUUID: () => dispatchId,
  });
  const env = {
    AUTOMATIC_DISPATCH_ENABLED: "true",
    CAPTURE_ENABLED: "true",
    BACKUP_REPOSITORY: "Dantd1/independent-backup-runner-production",
    AUTOMATIC_WORKFLOW_REF: "automation",
    GITHUB_DISPATCH_TOKEN: "synthetic-test-only-token",
    GITHUB_DISPATCH_EXPIRES_AT: "2026-12-01T00:00:00Z",
  };
  const stub = {
    prepareAutomatic: () => automatic.prepare(),
    recordAutomaticDispatch: (v) => automatic.dispatched(v),
    recordAutomaticProblem: (v) =>
      storage.put("automatic/problem", { ...v, at }),
  };
  return {
    data,
    storage,
    config,
    capacity,
    automatic,
    env,
    stub,
    dispatchId,
    now: () => at,
    advance: (ms) => {
      at += ms;
    },
  };
}

test("parallel crons persist exactly one intent before any GitHub POST", async () => {
  const f = setup();
  let posts = 0;
  const fetcher = async (_url, req) => {
    assert(f.data.has("automatic/pending"));
    assert.equal(req.redirect, "manual");
    posts++;
    return Response.json({ workflow_run_id: 123 });
  };
  const results = await Promise.all(
    [1, 2].map(() =>
      dispatchAutomaticTick(f.env, f.stub, { now: f.now, fetcher })
    ),
  );
  assert.equal(posts, 1);
  assert(results.some((r) => r.runId === "123"));
});

for (
  const mode of ["timeout", "legacy204", "denied", "redirect", "invalid200"]
) {
  test("uncertain or rejected dispatch is not repeated: " + mode, async () => {
    const f = setup();
    let posts = 0;
    const fetcher = async () => {
      posts++;
      if (mode === "timeout") throw Error("network failure");
      if (mode === "legacy204") return new Response(null, { status: 204 });
      if (mode === "invalid200") return Response.json({});
      return new Response("suppressed", {
        status: mode === "redirect" ? 302 : 403,
      });
    };
    await dispatchAutomaticTick(f.env, f.stub, { now: f.now, fetcher });
    f.advance(31 * 60000);
    const repeat = await dispatchAutomaticTick(f.env, f.stub, {
      now: f.now,
      fetcher,
    });
    assert.equal(posts, 1);
    assert.equal(repeat.status, "automatic_dispatch_requires_reconciliation");
  });
}

test("early cron, expired monthly admission and cap block before POST", async () => {
  for (const reason of ["early", "admission", "budget", "count"]) {
    const f = setup();
    if (reason === "early") {
      f.data.set("success-health", {
        completedAt: new Date(f.now() - 1).toISOString(),
      });
    }
    if (reason === "admission") {
      f.data.delete("monthly-backup-admission/2026-11");
    }
    if (reason === "count") f.data.set("automatic/count/2026-11", 62);
    if (reason === "budget") {
      f.data.set("monthly-backup-budget/2026-11", {
        version: 2,
        month: "2026-11",
        observedSpendUpperMicroUSD: 4500000,
        reservedMicroUSD: 0,
        reservationCount: 1,
      });
    }
    const result = await dispatchAutomaticTick(f.env, f.stub, {
      now: f.now,
      fetcher: () => {
        throw Error("must_not_post");
      },
    });
    assert.equal(result.execute, false, reason);
    assert.equal(f.data.has("automatic/pending"), false);
  }
});

test("expired provider proof blocks without inventing a new observation", async () => {
  const f = setup();
  f.advance(1800001);
  await assert.rejects(
    f.automatic.prepare(),
    /automatic_current_shared_capacity_required/,
  );
  assert.equal(f.data.has("automatic/pending"), false);
});

test("known run binding rejects wrong run and rerun, allows one exact claim", async () => {
  const f = setup();
  await f.automatic.prepare();
  await f.automatic.dispatched({
    dispatchId: f.dispatchId,
    outcome: "accepted",
    runId: "123",
  });
  const request = {
    dispatchId: f.dispatchId,
    operationId: "gha-123-1-capture",
    maxUploadBytes: 64 * 1048576,
    maxDestinationBytes: 872 * 1048576,
    maxSourceRequests: 1024,
  };
  for (const operationId of ["gha-124-1-capture", "gha-123-2-capture"]) {
    await assert.rejects(
      f.storage.transaction((tx) =>
        bindAutomaticClaim(tx, { ...request, operationId }, f.now())
      ),
    );
  }
  assert.equal(
    (await readAutomaticInput(f.storage, request, f.now())).version,
    1,
  );
  await f.storage.transaction((tx) => bindAutomaticClaim(tx, request, f.now()));
  await assert.rejects(
    f.storage.transaction((tx) => bindAutomaticClaim(tx, request, f.now())),
  );
});

test("fast claim is preserved when GitHub response arrives later", async () => {
  const f = setup();
  await f.automatic.prepare();
  await f.storage.transaction((tx) =>
    bindAutomaticClaim(tx, {
      dispatchId: f.dispatchId,
      operationId: "gha-123-1-capture",
      maxUploadBytes: 1,
      maxDestinationBytes: 1,
      maxSourceRequests: 1,
    }, f.now())
  );
  await f.automatic.dispatched({
    dispatchId: f.dispatchId,
    outcome: "accepted",
    runId: "123",
  });
  assert.equal(f.data.get("automatic/pending").phase, "claimed");
});

test("failed, expired and absent operations latch; completed run observes full 12h", async () => {
  for (const phase of ["failed", "active", "complete"]) {
    const f = setup();
    await f.automatic.prepare();
    const intent = f.data.get("automatic/pending");
    intent.operationId = "gha-123-1-capture";
    f.data.set("automatic/pending", intent);
    f.data.set("operation/gha-123-1-capture", { phase });
    f.data.set("success-health", {
      completedAt: new Date(f.now()).toISOString(),
    });
    const result = await f.automatic.prepare();
    assert.equal(result.execute, false);
    if (phase === "complete") {
      assert.equal(result.status, "twelve_hour_interval_not_elapsed");
    }
  }
});

test("automatic input refreshes retention from trusted capacity, never mutates baseline", () => {
  const f = setup();
  f.config.quota.accountPartitions = {
    version: 1,
    buckets: [f.config.anchors.production, f.config.anchors.staging].map((
      a,
    ) => ({
      name: a.b2Name,
      storageCapBytes: 4000000000,
    })),
    otherStorageReservedBytes: 1000000000,
  };
  const input = {
    config: f.config,
    execution: {
      retainUntil: "expired",
      limits: {
        maxUploadBytes: 640 * 1048576,
        maxDumpBytes: 128 * 1048576,
        maxDestinationBytes: 872 * 1048576,
        sourceLimits: { maxBytes: 128 * 1048576, maxRequests: 1200 },
      },
    },
  };
  const result = prepareAutomaticInput(input, f.capacity, f.now());
  assert.equal(
    Date.parse(result.execution.retainUntil) - f.now(),
    30 * 86400000,
  );
  assert.equal(result.execution.limits.maxUploadBytes, 64 * 1048576 - 65536);
  assert.equal(result.execution.limits.sourceLimits.maxRequests, 1024);
  assert.equal(input.execution.retainUntil, "expired");
  assert.equal(result.config.quota.b2.observedAt, f.config.quota.b2.observedAt);
  assert.throws(() =>
    prepareAutomaticInput(input, f.capacity, f.now() + 1800001)
  );
});

test("automatic claim reserves other provider costs and preserves manual default", async () => {
  const f = setup();
  await f.automatic.prepare();
  const api = createBackupCoordinator(f.storage, {
    ...f.config.anchors.production,
    now: f.now,
    requireAutomaticDispatch: true,
    requireMonthlyAdmission: true,
  });
  const request = {
    dispatchId: f.dispatchId,
    operationId: "gha-123-1-capture",
    projectRef: f.config.anchors.production.projectRef,
    repository: f.config.anchors.production.repository,
    maxUploadBytes: 1,
    maxDestinationBytes: 1,
    maxSourceRequests: 1,
    leaseMs: 60000,
    budget: { source: "account_ledger", monthUTC: "2026-11" },
  };
  const result = await api.claim(request);
  assert.equal(result.execute, true);
  assert(result.budget.projectedUpperMicroUSD >= 1000);
});

test("disabled scheduler never accesses state or secrets", async () => {
  assert.equal(
    (await dispatchAutomaticTick({}, {})).status,
    "automatic_dispatch_disabled",
  );
});

test("expired preflight records a sanitized problem without POST and monitor flags it", async () => {
  const f = setup();
  f.advance(1800001);
  const result = await dispatchAutomaticTick(f.env, f.stub, {
    now: f.now,
    fetcher: () => {
      throw Error("must_not_post");
    },
  });
  assert.equal(result.status, "automatic_preflight_blocked");
  assert.equal(
    f.data.get("automatic/problem").code,
    "automatic_current_shared_capacity_required",
  );
  const api = createBackupCoordinator(f.storage, {
    ...f.config.anchors.production,
    now: f.now,
  });
  assert.equal((await api.monitorState()).attempt.phase, "failed");
});

test("denied dispatch is visible to monitor while the last health is still healthy", async () => {
  const f = setup();
  await dispatchAutomaticTick(f.env, f.stub, {
    now: f.now,
    fetcher: async () => new Response(null, { status: 403 }),
  });
  const api = createBackupCoordinator(f.storage, {
    ...f.config.anchors.production,
    now: f.now,
  });
  assert.equal((await api.monitorState()).attempt.phase, "failed");
});

test("incomplete or excessive capacity cannot dispatch or reserve a lease", async () => {
  const f = setup();
  f.data.get("automatic/capacity").quota.storedBytes = 10000000000;
  await assert.rejects(
    f.automatic.prepare(),
    /automatic_capacity_headroom_rejected/,
  );
  assert.equal(f.data.has("automatic/pending"), false);
});
