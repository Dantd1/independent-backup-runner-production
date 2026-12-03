// Async fixtures model provider/lease boundaries without external IO.
// deno-lint-ignore-file require-await
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cloudflarePolicyFromSubscriptions,
  createCloudflarePolicySource,
} from "../cloudflare-policy-source.mjs";
import { CAPACITY_ACCOUNT } from "../cloudflare-capacity-reader.mjs";
import { R2_METADATA_PURPOSE } from "../r2-metadata-protocol.mjs";

const at = Date.parse("2026-11-30T15:00:00Z"),
  stamp = new Date(at).toISOString();
function observation() {
  return {
    status: "cloudflare_subscriptions_metadata_read",
    observedAt: stamp,
    metadataComplete: false,
    subscriptions: [
      {
        id: "72fd6d6039864b1b8c1a22a209649886",
        ratePlanId: "workers_paid",
        state: "Paid",
        frequency: "monthly",
        currentPeriodStartUTC: "2026-11-22T12:00:00Z",
        currentPeriodEndUTC: "2026-12-22T12:00:00Z",
      },
      {
        id: "34052a4e49c44712999f30e975de8cfe",
        ratePlanId: "r2_paid",
        state: "Paid",
        frequency: "monthly",
        currentPeriodStartUTC: "2026-11-22T00:00:00Z",
        currentPeriodEndUTC: "2026-12-22T00:00:00Z",
      },
      {
        id: "c".repeat(32),
        ratePlanId: "free",
        state: "Paid",
        frequency: null,
        currentPeriodStartUTC: null,
        currentPeriodEndUTC: null,
      },
    ],
  };
}
test("real subscription shape selects paid plans and ignores unrelated optional free fields", () => {
  const value = observation(),
    before = structuredClone(value),
    p = cloudflarePolicyFromSubscriptions(value, at);
  assert.equal(p.workersPlan, "paid");
  assert.equal(p.cycleStartLowerUTC, "2026-11-22T00:00:00.000Z");
  assert.equal(p.cycleEndLowerUTC, "2026-12-22T00:00:00.000Z");
  assert.equal(p.observedAt, stamp);
  assert.equal(p.r2StorageClass, undefined);
  assert.deepEqual(value, before);
});
for (
  const mode of [
    "missing",
    "duplicate",
    "changed_id",
    "trial",
    "expired_cycle",
    "future_cycle",
    "no_frequency",
    "overlong",
    "stale",
  ]
) {
  test("subscription policy blocks " + mode, () => {
    const v = observation();
    if (mode === "missing") v.subscriptions.shift();
    if (mode === "duplicate") v.subscriptions.push({ ...v.subscriptions[0] });
    if (mode === "changed_id") v.subscriptions[0].id = "d".repeat(32);
    if (mode === "trial") v.subscriptions[0].state = "Trial";
    if (mode === "expired_cycle") {
      v.subscriptions[0].currentPeriodEndUTC = stamp;
    }
    if (mode === "future_cycle") {
      v.subscriptions[0].currentPeriodStartUTC = "2026-12-01T00:00:00Z";
    }
    if (mode === "no_frequency") v.subscriptions[0].frequency = null;
    if (mode === "overlong") {
      v.subscriptions[0].currentPeriodStartUTC = "2026-01-01T00:00:00Z";
    }
    if (mode === "stale") v.observedAt = new Date(at - 1800001).toISOString();
    assert.throws(() => cloudflarePolicyFromSubscriptions(v, at));
  });
}
function fixture({ r2Metadata } = {}) {
  let requests = 0, closed = false, resourceCalls = 0;
  const env = {
    BILLING_ACCOUNT_REFERENCE: "syntheticaccount",
    CLOUDFLARE_CAPACITY_READER: "synthetic-only-reader".repeat(2),
    CAPACITY_READER_ISSUER_ID: "a".repeat(32),
    CAPACITY_READER_EXPIRES_AT: "2027-01-01T00:00:00Z",
    CLOUDFLARE_POLICY_COLLECTION_ENABLED: "true",
    AUTOMATIC_CAPACITY_RENEWAL_ENABLED: "true",
    CAPTURE_ENABLED: "true",
    AUTOMATIC_DISPATCH_ENABLED: "true",
  };
  const authority = {
    reserve: async (r) => ({
      execute: true,
      grant: {
        ...r,
        maxUploadBytes: 0,
        issuedAt: at,
        expiresAt: at + r.leaseMs,
      },
    }),
    assertLive: async () => ({ live: true }),
    close: async () => {
      closed = true;
      return { closed: true };
    },
  };
  const resourcePolicy = {
    supported: true,
    collect: async () => {
      resourceCalls++;
      return {
        verified: true,
        allParticipantsIncluded: true,
        observedAt: new Date(at - 1000).toISOString(),
        panel: {
          observedAt: new Date(at - 1000).toISOString(),
          accountId: CAPACITY_ACCOUNT,
          r2StorageClass: "standard",
        },
      };
    },
  };
  const fetcher = async (url) => {
    requests++;
    if (url.endsWith("/verify")) {
      return Response.json({
        success: true,
        result: {
          id: env.CAPACITY_READER_ISSUER_ID,
          status: "active",
          expires_on: env.CAPACITY_READER_EXPIRES_AT,
        },
      });
    }
    return Response.json({
      success: true,
      result: observation().subscriptions.map((s) => ({
        id: s.id,
        rate_plan: { id: s.ratePlanId },
        state: s.state,
        frequency: s.frequency,
        current_period_start: s.currentPeriodStartUTC,
        current_period_end: s.currentPeriodEndUTC,
      })),
    });
  };
  const source = createCloudflarePolicySource(env, {
    authority,
    resourcePolicy: r2Metadata ? undefined : resourcePolicy,
    r2Metadata,
    fetcher,
    now: () => at,
  });
  return {
    env,
    authority,
    resourcePolicy,
    source,
    requests: () => requests,
    resourceCalls: () => resourceCalls,
    closed: () => closed,
  };
}
test("policy adapter uses existing two GET transport and preserves oldest observation", async () => {
  const f = fixture(),
    result = await f.source.collect({
      operationId: "capacity-auto-12345-cloudflare",
    });
  assert.equal(result.verified, true);
  assert.equal(result.panel.r2StorageClass, "standard");
  assert.equal(result.policyAdmitted, false);
  assert.equal(result.observedAt, new Date(at - 1000).toISOString());
  assert.equal(result.panel.observedAt, result.observedAt);
  assert.equal(f.requests(), 2);
  assert.equal(f.closed(), true);
});

test("default resource composition precedes billing and refuses an unclosed source", async () => {
  let closed = true, scans = 0;
  const r2Metadata = {
    supported: true,
    collect: async ({ operationId }) => {
      scans++;
      return {
        automaticOperationId: operationId,
        accountId: CAPACITY_ACCOUNT,
        purpose: R2_METADATA_PURPOSE,
        status: "r2_metadata_probe_complete",
        fileBodiesRead: false,
        objectNamesReturned: false,
        policyAdmitted: false,
        summaries: ["production", "staging"].map((role, i) => ({
          resourceId: role + "-sites",
          operationId: "capacity-r2-auto-12345-" + role,
          objects: 1,
          pages: 1,
          classes: {
            Standard: { objects: 1, bytes: 1 },
            InfrequentAccess: { objects: 0, bytes: 0 },
          },
          observedAt: new Date(at - 1000 * (i + 1)).toISOString(),
          nonAtomicPagination: true,
        })),
        closures: [{ resourceId: "production-sites", closed }, {
          resourceId: "staging-sites",
          closed: true,
        }],
      };
    },
  };
  const f = fixture({ r2Metadata });
  f.env.R2_RESOURCE_POLICY_COLLECTION_ENABLED = "true";
  f.env.R2_METADATA_COORDINATION_ENABLED = "true";
  const value = await f.source.collect({
    operationId: "capacity-auto-12345-cloudflare",
  });
  assert.equal(value.panel.r2StorageClass, "standard");
  assert.equal(value.observedAt, new Date(at - 2000).toISOString());
  assert.equal(f.requests(), 2);
  assert.equal(scans, 1);
  const g = fixture({ r2Metadata });
  g.env.R2_RESOURCE_POLICY_COLLECTION_ENABLED = "true";
  g.env.R2_METADATA_COORDINATION_ENABLED = "true";
  closed = false;
  await assert.rejects(() =>
    g.source.collect({ operationId: "capacity-auto-12345-cloudflare" })
  );
  assert.equal(g.requests(), 0);
});
for (const mode of ["absent", "wrong_account", "wrong_class", "stale"]) {
  test("resource policy " + mode + " blocks before billing API", async () => {
    const f = fixture();
    if (mode === "absent") f.resourcePolicy.supported = false;
    else {f.resourcePolicy.collect = async () => ({
        verified: true,
        allParticipantsIncluded: true,
        observedAt: mode === "stale" ? "2026-11-28T00:00:00Z" : stamp,
        panel: {
          observedAt: stamp,
          accountId: mode === "wrong_account" ? "other" : CAPACITY_ACCOUNT,
          r2StorageClass: mode === "wrong_class" ? "infrequent" : "standard",
        },
      });}
    await assert.rejects(
      f.source.collect({ operationId: "capacity-auto-12345-cloudflare" }),
    );
    assert.equal(f.requests(), 0);
  });
}
test("installed Billing Read token alone cannot enable complete policy source", () => {
  const f = fixture(),
    source = createCloudflarePolicySource(f.env, {
      authority: f.authority,
      now: () => at,
    });
  assert.equal(source.supported, false);
});
test("closed policy gate prevents all IO", async () => {
  const f = fixture();
  f.env.CLOUDFLARE_POLICY_COLLECTION_ENABLED = "false";
  await assert.rejects(
    f.source.collect({ operationId: "capacity-auto-12345-cloudflare" }),
  );
  assert.equal(f.requests(), 0);
  assert.equal(f.resourceCalls(), 0);
});
