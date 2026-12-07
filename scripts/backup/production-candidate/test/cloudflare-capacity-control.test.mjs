import { test } from "node:test";
import assert from "node:assert/strict";
import { CAPACITY_ACCOUNT } from "../cloudflare-capacity-reader.mjs";
import {
  CAPACITY_METRICS,
  cloudflareQuotaFromObservation,
  collectCloudflareCapacity,
  integrateCloudflareCapacity,
} from "../cloudflare-capacity-control.mjs";
import { fixture } from "../fixture.mjs";
import { validateAutomaticCapacity } from "../automatic-dispatch.mjs";

const at = Date.parse("2026-11-29T12:00:00Z");
const observedAt = new Date(at).toISOString();
const issuerId = "a".repeat(32);
const token = "synthetic-reader-value".repeat(3);
const account = () => ({
  accountTag: CAPACITY_ACCOUNT,
  r2: [{ sum: { requests: 10 } }],
  kv: ["read", "list"].map((actionType) => ({
    dimensions: { actionType },
    sum: { requests: 5 },
  })),
  kvTotal: [{ sum: { requests: 10 } }],
  workers: [{ sum: { requests: 20, cpuTimeUs: 1001 } }],
});
function collector(change = () => {}) {
  const calls = [];
  const fetcher = (url, init) => {
    calls.push({ url, method: init.method });
    assert.equal(init.redirect, "manual");
    let data;
    if (url.endsWith("/verify")) {
      data = {
        success: true,
        result: {
          id: issuerId,
          status: "active",
          expires_on: "2026-12-01T00:00:00Z",
        },
      };
    } else if (url.endsWith("/graphql")) {
      const body = JSON.parse(init.body);
      assert.equal(body.variables.accountTag, CAPACITY_ACCOUNT);
      assert(!body.query.includes("bucketName"));
      assert(!body.query.includes("namespaceId"));
      assert.match(body.query, /kvTotal: kvOperationsAdaptiveGroups/);
      assert.match(body.query, /kvTotal:[^\n]+\{ sum \{ requests \} \}/);
      data = { data: { viewer: { accounts: [account()] } } };
    } else data = { success: true, result: { unknownBillingLayout: [] } };
    change(data, url, calls.length);
    return Response.json(data);
  };
  return { calls, fetcher };
}
async function sample() {
  return await collectCloudflareCapacity(token, {
    issuerId,
    now: () => at,
    ...collector(),
  });
}
function policy() {
  return {
    verified: true,
    accountId: CAPACITY_ACCOUNT,
    observedAt,
    allParticipantsIncluded: true,
    metrics: Object.fromEntries(CAPACITY_METRICS.map((m) => [m, {
      window: "day",
      since: "2026-11-29T00:00:00.000Z",
      limit: 1000,
      pendingUpper: 100,
      planned: 10,
    }])),
    costForecast: {
      allProvidersIncluded: true,
      observedAt,
      upperMicroUSD: 1000,
    },
  };
}
function base() {
  return {
    version: 1,
    observedAt,
    allParticipantsIncluded: true,
    allProvidersIncluded: false,
    quota: fixture(at).quota,
  };
}

function sparseDay(datasets) {
  const f = collector();
  return {
    calls: f.calls,
    async fetcher(url, init) {
      const response = await f.fetcher(url, init);
      if (!url.endsWith("/graphql")) return response;
      const data = await response.json();
      const since = JSON.parse(init.body).variables.since;
      if (since === "2026-11-29T00:00:00.000Z") {
        const a = data.data.viewer.accounts[0];
        for (const key of datasets) a[key] = [];
      }
      return Response.json(data);
    },
  };
}

test("sparse UTC day uses the observed month as an upper bound in the same four reads", async () => {
  const f = sparseDay(["r2", "kv", "kvTotal", "workers"]);
  const result = await collectCloudflareCapacity(token, {issuerId, now: () => at, ...f});
  assert.equal(f.calls.length, 4);
  assert.deepEqual(result.dailyUpperBoundFromMonth, ["r2", "workers", "kv"]);
  assert.deepEqual(result.usage.day, result.usage.month);
  assert(result.usage.day.r2ClassA > 0);
  assert(result.usage.day.kvReads > 0);
  assert(result.usage.day.workerRequests > 0);
  assert(!JSON.stringify(result).includes(token));
});

test("a missing daily KV total with classified activity remains inconsistent", async () => {
  const f = sparseDay(["kvTotal"]);
  await assert.rejects(collectCloudflareCapacity(token, {issuerId, now: () => at, ...f}),
    /capacity_analytics_incomplete/);
});

test("daily fallback still applies configured daily capacity limits", async () => {
  const f = sparseDay(["r2", "kv", "kvTotal", "workers"]);
  const result = await collectCloudflareCapacity(token, {issuerId, now: () => at, ...f});
  const p = policy();
  p.metrics.kvReads = {...p.metrics.kvReads, window:"day", since:result.windows.day, limit:1};
  assert.throws(() => integrateCloudflareCapacity(base(), result, p, at),
    /automatic_capacity_headroom_rejected/);
});

test("UTC midnight with an empty daily series preserves the monthly upper bound", async () => {
  const midnight = Date.parse("2026-12-07T00:07:38.509Z");
  const f = collector(data => {
    if (data.result?.expires_on) data.result.expires_on = "2027-01-01T00:00:00Z";
  });
  const result = await collectCloudflareCapacity(token, {
    issuerId, now: () => midnight,
    fetcher: async (url, init) => {
      const response = await f.fetcher(url, init);
      if (!url.endsWith("/graphql")) return response;
      const data = await response.json();
      if (JSON.parse(init.body).variables.since === "2026-12-07T00:00:00.000Z") {
        Object.assign(data.data.viewer.accounts[0], {r2: [], kv: [], kvTotal: [], workers: []});
      }
      return Response.json(data);
    },
  });
  assert.equal(result.observedAt, new Date(midnight).toISOString());
  assert.deepEqual(result.usage.day, result.usage.month);
  assert.equal(result.requests, 4);
});
test("fixed four reads collect account-wide windows; R2 upper bound and CPU round up", async () => {
  const f = collector();
  const result = await collectCloudflareCapacity(token, {
    issuerId,
    now: () => at,
    ...f,
  });
  assert.equal(result.requests, 4);
  assert.equal(f.calls.length, 4);
  assert(f.calls.every((c) => !c.url.includes("/workers/scripts")));
  assert.equal(result.usage.month.r2ClassA, 10);
  assert.equal(result.usage.month.r2ClassB, 10);
  assert.equal(result.usage.day.workerCpuMs, 2);
  assert.equal(result.billingMetricsParsed, false);
  assert.equal(result.allProviderCapacityReady, false);
  assert.equal(result.kvReconciledAccountTotal, true);
  assert(!JSON.stringify(result).includes(token));
});
test("capacity reaches the existing automatic gate only with all other current providers", async () => {
  const b = base(), before = structuredClone(b);
  const p = policy();
  const result = integrateCloudflareCapacity(b, await sample(), p, at);
  assert.equal(validateAutomaticCapacity(result, at), result);
  assert.equal(result.quota.cloudflare.remaining.r2ClassA, 890);
  assert.deepEqual(b, before);
  assert.equal(result.otherCostUpperMicroUSD, 1000);
  assert(!("captureEnabled" in result));
  assert(!("scheduleEnabled" in result));
});

test("missing action uses aggregate remainder, never an assumed zero", async () => {
  const f = collector((data, url) => {
    if (!url.endsWith("/graphql")) return;
    data.data.viewer.accounts[0].kv.pop();
  });
  const result = await collectCloudflareCapacity(token, {
    issuerId,
    now: () => at,
    ...f,
  });
  assert.deepEqual([result.usage.day.kvReads, result.usage.day.kvLists], [
    10,
    5,
  ]);
  assert.equal(f.calls.length, 4);
  const p = policy();
  p.metrics.kvLists.limit = 104;
  assert.throws(
    () => integrateCloudflareCapacity(base(), result, p, at),
    /automatic_capacity_headroom_rejected/,
  );
});

test("every partial action subset bounds the underlying read/list usage", async () => {
  const actions = ["read", "list", "write", "delete"], actual = [3, 5, 7, 11];
  for (let mask = 0; mask < 16; mask++) {
    const f = collector((data, url) => {
      if (!url.endsWith("/graphql")) return;
      const a = data.data.viewer.accounts[0];
      a.kvTotal = [{ sum: { requests: 26 } }];
      a.kv = actions.flatMap((actionType, i) =>
        mask & (1 << i)
          ? [{ dimensions: { actionType }, sum: { requests: actual[i] } }]
          : []
      );
    });
    const result = await collectCloudflareCapacity(token, {
      issuerId,
      now: () => at,
      ...f,
    });
    for (const window of ["day", "month"]) {
      assert(result.usage[window].kvReads >= actual[0]);
      assert(result.usage[window].kvLists >= actual[1]);
      assert(result.usage[window].kvReads <= 26);
      assert(result.usage[window].kvLists <= 26);
      if (mask === 15) {
        assert.deepEqual([
          result.usage[window].kvReads,
          result.usage[window].kvLists,
        ], actual.slice(0, 2));
      }
    }
    assert.equal(f.calls.length, 4);
  }
});

test("explicit aggregate zero proves zero; missing aggregate cannot", async () => {
  const f = collector((data, url) => {
    if (!url.endsWith("/graphql")) return;
    const a = data.data.viewer.accounts[0];
    a.kv = [];
    a.kvTotal = [{ sum: { requests: 0 } }];
  });
  const result = await collectCloudflareCapacity(token, {
    issuerId,
    now: () => at,
    ...f,
  });
  assert.equal(result.usage.day.kvReads, 0);
  assert.equal(result.usage.day.kvLists, 0);
});

test("December queries retain the November billing-cycle portion, without extra requests", async () => {
  const december = Date.parse("2026-12-01T12:00:00Z"),
    since = "2026-11-21T00:00:00.000Z";
  const seen = [];
  const f = collector((data) => {
    if (data.result?.expires_on) {
      data.result.expires_on = "2027-01-01T00:00:00Z";
    }
  });
  const result = await collectCloudflareCapacity(token, {
    issuerId,
    now: () => december,
    billingCycleStartUTC: since,
    fetcher: (url, init) => {
      seen.push({ url, body: init.body ? JSON.parse(init.body) : undefined });
      return f.fetcher(url, init);
    },
  });
  assert.equal(result.windows.month, since);
  assert.equal(result.windows.day, "2026-12-01T00:00:00.000Z");
  assert.equal(new URL(seen[1].url).searchParams.get("since"), since);
  assert.equal(seen[3].body.variables.since, since);
  assert.equal(result.requests, 4);
  const p = policy();
  p.observedAt = result.observedAt;
  for (const limit of Object.values(p.metrics)) {
    limit.window = "month";
    limit.since = since;
  }
  const quota = cloudflareQuotaFromObservation(result, p, december);
  assert.equal(quota.remaining.r2ClassA, 890);
  assert.equal(quota.planned.workerCpuMs, 10);
});

test("monthly quota rejects shortened, obsolete, malformed and mismatched windows", async () => {
  const december = Date.parse("2026-12-03T23:00:00Z");
  const observation = await sample();
  observation.observedAt = new Date(december).toISOString();
  observation.expiresAt = "2027-01-01T00:00:00Z";
  const p = policy();
  p.observedAt = observation.observedAt;
  for (const limit of Object.values(p.metrics)) limit.window = "month";
  for (
    const since of [
      "2026-12-02T00:00:00.000Z",
      "2026-10-01T00:00:00.000Z",
      "2026-11-31T00:00:00.000Z",
      "2026-11-21T01:00:00.000Z",
      "invalid",
    ]
  ) {
    observation.windows.month = since;
    for (const limit of Object.values(p.metrics)) limit.since = since;
    assert.throws(() =>
      cloudflareQuotaFromObservation(observation, p, december)
    );
  }
  observation.windows.month = "2026-11-21T00:00:00.000Z";
  for (const limit of Object.values(p.metrics)) {
    limit.since = "2026-12-01T00:00:00.000Z";
  }
  assert.throws(() => cloudflareQuotaFromObservation(observation, p, december));
});

test("unverified, future or obsolete cycle boundaries fail before any provider read", async () => {
  for (
    const start of [
      "invalid",
      "2026-12-01T00:00:00.000Z",
      "2026-10-01T00:00:00.000Z",
      "2026-11-31T00:00:00.000Z",
    ]
  ) {
    const f = collector();
    await assert.rejects(
      collectCloudflareCapacity(token, {
        issuerId,
        now: () => at,
        billingCycleStartUTC: start,
        ...f,
      }),
      /capacity_billing_cycle_start_rejected/,
    );
    assert.equal(f.calls.length, 0);
  }
});
test("a new Cloudflare read cannot renew older limits, baseline or other providers", async () => {
  const o = await sample();
  for (
    const target of [
      "baseline",
      "b2",
      "supabase",
      "github",
      "limits",
      "forecast",
    ]
  ) {
    const b = base(), p = policy();
    const old = new Date(at - 1800001).toISOString();
    if (target === "baseline") b.observedAt = old;
    else if (target === "limits") p.observedAt = old;
    else if (target === "forecast") p.costForecast.observedAt = old;
    else b.quota[target].observedAt = old;
    assert.throws(() => integrateCloudflareCapacity(b, o, p, at));
  }
  const b = base();
  b.quota.b2.observedAt = new Date(at - 1000).toISOString();
  const result = integrateCloudflareCapacity(b, o, policy(), at);
  assert.equal(result.observedAt, b.quota.b2.observedAt);
});
test("missing limits, reserve/forecast, wrong account and period changes fail closed", async () => {
  const o = await sample();
  for (
    const edit of [
      (p) => delete p.metrics.kvReads,
      (p) => delete p.metrics.kvLists.pendingUpper,
      (p) => p.metrics.workerRequests.limit = -1,
      (p) => p.metrics.workerCpuMs.since = "2026-11-28T00:00:00.000Z",
      (p) => p.accountId = "b".repeat(32),
      (p) => p.allParticipantsIncluded = false,
      (p) => delete p.costForecast,
    ]
  ) {
    const p = policy();
    edit(p);
    assert.throws(() => integrateCloudflareCapacity(base(), o, p, at));
  }
  assert.throws(() =>
    cloudflareQuotaFromObservation(o, policy(), at + 86400000)
  );
  const p = policy();
  p.metrics.kvLists.limit = 1;
  assert.throws(
    () => integrateCloudflareCapacity(base(), o, p, at),
    /automatic_capacity_headroom_rejected/,
  );
});
for (
  const [name, edit] of [
    ["partial GraphQL errors", (d) => d.errors = [{ message: token }]],
    [
      "foreign account",
      (d) => d.data.viewer.accounts[0].accountTag = "b".repeat(32),
    ],
    ["empty dataset", (d) => d.data.viewer.accounts[0].r2 = []],
    [
      "truncated dataset",
      (d) =>
        d.data.viewer.accounts[0].r2 = Array(128).fill({
          sum: { requests: 1 },
        }),
    ],
    [
      "missing CPU",
      (d) => delete d.data.viewer.accounts[0].workers[0].sum.cpuTimeUs,
    ],
    ["missing KV total", (d) => delete d.data.viewer.accounts[0].kvTotal],
    ["empty KV total", (d) => d.data.viewer.accounts[0].kvTotal = []],
    ["missing KV groups", (d) => delete d.data.viewer.accounts[0].kv],
    [
      "inconsistent KV total",
      (d) => d.data.viewer.accounts[0].kvTotal[0].sum.requests = 9,
    ],
    [
      "negative KV total",
      (d) => d.data.viewer.accounts[0].kvTotal[0].sum.requests = -1,
    ],
    [
      "fractional KV total",
      (d) => d.data.viewer.accounts[0].kvTotal[0].sum.requests = 10.5,
    ],
    [
      "saturated KV total",
      (d) =>
        d.data.viewer.accounts[0].kvTotal = Array(128).fill({
          sum: { requests: 1 },
        }),
    ],
    [
      "saturated KV groups",
      (d) =>
        d.data.viewer.accounts[0].kv = Array(128).fill({
          dimensions: { actionType: "read" },
          sum: { requests: 0 },
        }),
    ],
    [
      "overflowing KV total",
      (d) =>
        d.data.viewer.accounts[0].kvTotal = [{
          sum: { requests: Number.MAX_SAFE_INTEGER },
        }, { sum: { requests: 1 } }],
    ],
    ["overflowing classified KV", (d) => {
      d.data.viewer.accounts[0].kvTotal = [{
        sum: { requests: Number.MAX_SAFE_INTEGER },
      }];
      d.data.viewer.accounts[0].kv[0].sum.requests = Number.MAX_SAFE_INTEGER;
    }],
    [
      "unknown KV operation",
      (d) => d.data.viewer.accounts[0].kv[0].dimensions.actionType = "unknown",
    ],
    ["overflow", (d) =>
      d.data.viewer.accounts[0].r2 = [{
        sum: { requests: Number.MAX_SAFE_INTEGER },
      }, { sum: { requests: 1 } }]],
  ]
) {
  test(
    name + " cannot become available capacity or leak response text",
    async () => {
      const f = collector((d, url) => {
        if (url.endsWith("/graphql")) edit(d);
      });
      await assert.rejects(
        collectCloudflareCapacity(token, { issuerId, now: () => at, ...f }),
        (e) => !String(e).includes(token),
      );
      assert.equal(f.calls.length, name === "empty dataset" ? 4 : 3);
    },
  );
}
test("revoked/replaced reader stops before billing; redirect and HTTP errors never retry", async () => {
  const f = collector();
  await assert.rejects(
    collectCloudflareCapacity(token, {
      issuerId: "b".repeat(32),
      now: () => at,
      ...f,
    }),
    /capacity_collection_identity_rejected/,
  );
  assert.equal(f.calls.length, 1);
  for (const status of [302, 403, 429, 500]) {
    let calls = 0;
    await assert.rejects(
      collectCloudflareCapacity(token, {
        issuerId,
        now: () => at,
        fetcher: () => {
          calls++;
          return new Response("hostile " + token, { status });
        },
      }),
      /capacity_collection_provider_denied/,
    );
    assert.equal(calls, 1);
  }
});
