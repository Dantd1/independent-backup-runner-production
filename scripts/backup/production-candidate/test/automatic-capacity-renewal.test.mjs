// Async storage and provider fixtures retain the real promise boundary.
// deno-lint-ignore-file require-await
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createAutomaticCapacityRenewal,
  dispatchWithCapacityRenewal,
} from "../automatic-capacity-renewal.mjs";
import {
  AUTOMATIC_INTERVAL_MS,
  createAutomaticDispatch,
} from "../automatic-dispatch.mjs";
import { fixture } from "../fixture.mjs";
import { validationEnv } from "./capacity-validation-env.mjs";

test("source refusal retains only source and numeric safe HTTP metadata", async () => {
  const f = setup();
  f.sources.github.collect = async () => {
    throw Object.assign(Error("synthetic-private-provider-body"), {
      safeCode: "http_response_rejected",
      httpDiagnostic: {
        status: 403,
        operation: "other_request",
        private: "synthetic-private",
      },
    });
  };
  const r = await f.renewal.renew();
  assert.deepEqual(r.sourceDiagnostic, {
    source: "github",
    httpStatus: 403,
    operation: "other_request",
  });
  const id = f.data.get("automatic-renewal/active");
  assert.deepEqual(
    f.data.get("automatic-renewal/operation/" + id).sourceDiagnostic,
    r.sourceDiagnostic,
  );
  assert(!JSON.stringify([...f.data]).includes("synthetic-private"));
  assert.equal(f.posts(), 0);
});

test("admission failures are not falsely assigned to the last provider", async () => {
  const f = setup();
  const renewal = createAutomaticCapacityRenewal(f.storage, f.env, {
    automatic: f.automatic,
    sources: f.sources,
    now: f.now,
    admit: async () => {
      throw Object.assign(Error(), {
        safeCode: "http_response_rejected",
        httpDiagnostic: { status: 403, operation: "other_request" },
      });
    },
  });
  const r = await renewal.renew();
  assert.equal(r.sourceDiagnostic, undefined);
  assert.equal(f.posts(), 0);
});
test("GitHub refusal metadata persists without body, token or automatic retry", async () => {
  const f = setup();
  let calls = 0;
  f.sources.github.collect = async () => {
    calls++;
    throw Object.assign(Error(), {
      safeCode: "http_response_rejected",
      httpDiagnostic: { status: 403, operation: "other_request" },
      githubDiagnostic: {
        environment: "staging",
        endpoint: "repository",
        ordinal: 1,
        authenticated: true,
        httpStatus: 403,
        rateLimitRemaining: 0,
        body: "must_not_appear",
        token: "must_not_appear",
      },
    });
  };
  const r = await f.renewal.renew();
  assert.equal(r.sourceDiagnostic.github.classification, "primary_rate_limit");
  const block = f.data.get("capacity/blocked");
  assert.deepEqual(block.sourceDiagnostic.github, r.sourceDiagnostic.github);
  assert(!JSON.stringify([...f.data]).includes("must_not_appear"));
  await f.renewal.renew();
  assert.equal(calls, 1);
  assert.equal(f.posts(), 0);
});
import { retentionFixture } from "./retention-fixture.mjs";
import {
  requireRetentionFits,
  reviewRetentionProjection,
} from "../retention-review.mjs";

function setup() {
  let at = Date.parse("2026-11-30T14:00:00Z"),
    tail = Promise.resolve(),
    inside = false,
    posts = 0;
  const data = new Map(), events = [];
  const view = (m) => ({
    get: async (k) => structuredClone(m.get(k)),
    put: async (k, v) => m.set(k, structuredClone(v)),
    delete: async (k) => m.delete(k),
  });
  const storage = {
    ...view(data),
    transaction(fn) {
      const p = tail.then(async () => {
        const copy = new Map(structuredClone([...data]));
        inside = true;
        try {
          const r = await fn(view(copy));
          data.clear();
          for (const x of copy) data.set(...x);
          return r;
        } finally {
          inside = false;
        }
      });
      tail = p.catch(() => {});
      return p;
    },
  };
  data.set("success-health", {
    completedAt: new Date(at - AUTOMATIC_INTERVAL_MS).toISOString(),
  });
  data.set("monthly-backup-budget/2026-11", {
    version: 2,
    month: "2026-11",
    observedSpendUpperMicroUSD: 1000000,
    reservedMicroUSD: 1000,
    reservationCount: 1,
  });
  data.set("monthly-backup-admission/2026-11", {
    version: 1,
    month: "2026-11",
    validUntilUTC: "2026-12-01T00:00:00Z",
  });
  const capacity = () => ({
    version: 1,
    observedAt: new Date(at).toISOString(),
    allParticipantsIncluded: true,
    allProvidersIncluded: true,
    otherCostUpperMicroUSD: 1000,
    quota: fixture(at).quota,
  });
  data.set("automatic/capacity", capacity());
  const env = {
    AUTOMATIC_CAPACITY_RENEWAL_ENABLED: "true",
    CAPTURE_ENABLED: "true",
    AUTOMATIC_DISPATCH_ENABLED: "true",
    BACKUP_REPOSITORY: "Dantd1/independent-backup-runner-production",
    AUTOMATIC_WORKFLOW_REF: "automation",
    GITHUB_DISPATCH_TOKEN: "synthetic-test-only-token",
    GITHUB_DISPATCH_EXPIRES_AT: "2026-12-02T00:00:00Z",
  };
  const automatic = createAutomaticDispatch(storage, {
    now: () => at,
    randomUUID: () => "11111111-1111-4111-8111-111111111111",
  });
  const sources = Object.fromEntries(
    ["b2", "supabase", "github", "cloudflare"].map((name) => [name, {
      supported: true,
      collect: async () => {
        assert.equal(inside, false);
        const parent = data.get("automatic-renewal/active");
        assert.equal(
          data.get("automatic-renewal/operation/" + parent)?.source,
          name,
        );
        events.push(name);
        return {
          verified: true,
          allParticipantsIncluded: true,
          observedAt: new Date(at).toISOString(),
        };
      },
    }]),
  );
  const admit = async () => {
    assert.equal(inside, false);
    events.push("admit");
    await storage.put("automatic/capacity", capacity());
    await storage.delete("capacity/blocked");
    return {
      status: "capacity_admitted",
      observedAt: new Date(at).toISOString(),
    };
  };
  const renewal = createAutomaticCapacityRenewal(storage, env, {
    automatic,
    sources,
    admit,
    now: () => at,
  });
  const stub = {
    renewAutomaticCapacity: () => renewal.renew(),
    prepareAutomatic: () => {
      events.push("prepare_dispatch");
      return automatic.prepare();
    },
    recordAutomaticDispatch: (r) => automatic.dispatched(r),
    recordAutomaticProblem: (r) => storage.put("automatic/problem", r),
  };
  const options = {
    now: () => at,
    fetcher: async () => {
      posts++;
      events.push("post");
      return new Response(null, { status: 204 });
    },
  };
  return {
    data,
    storage,
    events,
    env,
    automatic,
    sources,
    admit,
    renewal,
    stub,
    options,
    posts: () => posts,
    advance: (n) => at += n,
    now: () => at,
  };
}

for (const incident of ["github", "cloudflare", "analytics"]) {
  test(
    "audit of a " + incident +
      " cron failure and one paused renewal are atomic; no capture or old funds reset",
    async () => {
      const f = setup(), metadata = incident !== "github", analytics = incident === "analytics";
      const failed = analytics ? Date.parse("2026-12-07T00:07:38.509Z") : metadata
        ? Date.parse("2026-12-06T19:53:01.928Z")
        : f.now() - 30 * 60000;
      if (metadata) {
        f.advance(failed + 30 * 60000 - f.now());
        for (
          const prefix of [
            "monthly-backup-budget/",
            "monthly-backup-admission/",
          ]
        ) {
          f.data.set(prefix + "2026-12", {
            ...f.data.get(prefix + "2026-11"),
            month: "2026-12",
            validUntilUTC: "2027-01-01T00:00:00Z",
          });
        }
        f.env.GITHUB_DISPATCH_EXPIRES_AT = "2027-02-26T00:00:00Z";
        f.data.set("automatic-renewal/last-refusal", {
          operationId: "capacity-auto-1996213",
        });
      }
      const at = f.now(), month = metadata ? "2026-12" : "2026-11";
      const prior = "capacity-auto-" + Math.floor(failed / 900000);
      const next = "capacity-auto-" + at;
      validationEnv(f.env, at, next);
      f.env.GITHUB_CAPACITY_AUTH_MODE = "existing-dispatch-token-v1";
      f.env.CAPACITY_VALIDATION_RECONCILE_FAILED_ID = prior;
      const code = analytics ? "capacity_analytics_incomplete" : metadata
        ? "r2_resource_metadata_collection_failed"
        : "http_response_rejected";
      const sourceDiagnostic = {
        source: analytics ? null : incident,
        httpStatus: metadata ? null : 403,
      };
      const old = { phase: "failed", code, at: failed, ...(analytics ? {} : {sourceDiagnostic}) };
      f.data.set("automatic-renewal/active", prior);
      f.data.set("automatic-renewal/operation/" + prior, old);
      f.data.set("capacity/blocked", {
        operationId: prior,
        code,
        at: failed,
        ...(analytics ? {} : {sourceDiagnostic}),
      });
      f.data.set("b2-capacity/operation/" + prior + "-b2", {
        phase: "complete",
        completedAtUTC: analytics ? "2026-12-07T00:07:33.285Z" : new Date(failed).toISOString(),
      });
      const oldAdmission = analytics ? {
        phase: "failed", code, admit: true,
        completedAtUTC: new Date(failed).toISOString(),
      } : undefined;
      if (analytics) f.data.set("capacity/operation/" + prior, oldAdmission);
      f.env.CAPACITY_VALIDATION_AUTOMATIC_FAILURE_REVIEW_JSON = JSON.stringify({
        version: 1,
        priorOperationId: prior,
        nextOperationId: next,
        code,
        ...sourceDiagnostic,
        renewalFailedAt: failed,
        blockAt: failed,
        evidenceCommit: "a".repeat(40),
      });
      const budget = structuredClone(
        f.data.get("monthly-backup-budget/" + month),
      );
      const renewal = createAutomaticCapacityRenewal(f.storage, f.env, {
        automatic: f.automatic,
        sources: f.sources,
        admit: f.admit,
        now: f.now,
        financialPolicy: () => ({
          options: {
            mode: "spend-cap-protected",
            sourceProtection: {
              plan: "Pro",
              spendCapEnabled: true,
              allProjectsIncluded: true,
              organizationRef: "a".repeat(20),
              coveredItems: ["egress", "edge_function_invocations"],
              approvalReference: "synthetic-only",
              observedAtUTC: new Date(at - 86400000).toISOString(),
              validUntilUTC: metadata
                ? "2027-01-01T00:00:00Z"
                : "2026-12-01T00:00:00Z",
              periodEndUTC: metadata
                ? "2027-01-01T00:00:00Z"
                : "2026-12-01T00:00:00Z",
            },
          },
        }),
      });
      const result = await renewal.validate({ operationId: next });
      assert.equal(result.ready, true);
      assert.equal(result.capacityOnlyValidation, true);
      assert.equal(
        f.data.get("capacity-validation/review/" + prior)
          .automaticCronFailureReviewed,
        true,
      );
      assert.deepEqual(f.data.get("automatic-renewal/operation/" + prior), old);
      if (analytics) {
        assert.deepEqual(f.data.get("capacity/operation/" + prior), oldAdmission);
        const audit = f.data.get("capacity-validation/review/" + prior);
        assert.equal(audit.admissionWasAbsent, false);
        assert.equal(audit.failedAdmissionPreserved, true);
        assert.deepEqual(audit.reviewedAdmission, oldAdmission);
      }
      assert.deepEqual(f.data.get("monthly-backup-budget/" + month), budget);
      if (metadata) {
        assert.equal(
          f.data.get("automatic-renewal/last-refusal").operationId,
          "capacity-auto-1996213",
        );
        assert.equal(f.data.get("capacity-validation/count/" + next), 1);
        assert.equal(
          f.data.get("automatic-renewal/operation/" + next).phase,
          "complete",
        );
      }
      assert.equal(f.data.get("capacity/blocked"), undefined);
      const repeated = await renewal.validate({ operationId: next });
      assert.equal(repeated.ready, false);
      assert.equal(f.posts(), 0);
    },
  );
}
test("scoped audited retention failure can proceed once to a capacity-only validation while preserving the old failure and funds", async () => {
  const f = setup(),
    at = f.now(),
    prior = "capacity-auto-" + (at - 30 * 60000),
    next = "capacity-auto-" + at,
    code = "capacity_environment_retention_exceeds_guard";
  validationEnv(f.env, at, next);
  f.env.CAPACITY_VALIDATION_RECONCILE_FAILED_ID = prior;
  const old = { phase: "failed", code, at: at - 60000 };
  f.data.set("automatic-renewal/active", prior);
  f.data.set("automatic-renewal/operation/" + prior, old);
  f.data.set("capacity/operation/" + prior, {
    phase: "failed",
    code,
    admit: true,
    completedAtUTC: new Date(at - 61000).toISOString(),
  });
  f.data.set("capacity/blocked", { operationId: prior, code, at: at - 59000 });
  f.data.set("capacity-validation/count/" + prior, 1);
  f.env.CAPACITY_VALIDATION_RETENTION_REVIEW_JSON = JSON.stringify({
    version: 1,
    priorOperationId: prior,
    nextOperationId: next,
    code,
    renewalFailedAt: at - 60000,
    admissionCompletedAtUTC: new Date(at - 61000).toISOString(),
    blockAt: at - 59000,
    evidenceCommit: "a".repeat(40),
  });
  const before = structuredClone(f.data.get("monthly-backup-budget/2026-11"));
  const protection = {
    plan: "Pro",
    spendCapEnabled: true,
    allProjectsIncluded: true,
    organizationRef: "a".repeat(20),
    coveredItems: ["egress", "edge_function_invocations"],
    approvalReference: "synthetic-only",
    observedAtUTC: new Date(at - 86400000).toISOString(),
    validUntilUTC: "2026-12-01T00:00:00Z",
    periodEndUTC: "2026-12-01T00:00:00Z",
  };
  const renewal = createAutomaticCapacityRenewal(f.storage, f.env, {
    automatic: f.automatic,
    sources: f.sources,
    admit: f.admit,
    now: f.now,
    financialPolicy: () => ({
      options: { mode: "spend-cap-protected", sourceProtection: protection },
    }),
  });
  const result = await renewal.validate({ operationId: next });
  assert.equal(result.ready, true);
  assert.equal(result.capacityOnlyValidation, true);
  assert.equal(f.posts(), 0);
  assert.deepEqual(f.data.get("automatic-renewal/operation/" + prior), old);
  assert.deepEqual(f.data.get("monthly-backup-budget/2026-11"), before);
  assert.equal(
    f.data.get("capacity-validation/review/" + prior).priorBlock.at,
    at - 59000,
  );
  assert.equal(f.data.get("capacity-validation/count/" + prior), 1);
  assert.equal(f.data.get("capacity-validation/count/" + next), 1);
  const repeated = await renewal.validate({ operationId: next });
  assert.equal(repeated.ready, false);
  assert.equal(f.posts(), 0);
});

test("failed renewal returns and stores the safe retention summary without preparing or dispatching a capture", async () => {
  const f = setup(), r = retentionFixture(f.now());
  r.profile.accountPartitions.buckets.forEach((b) =>
    b.storageCapBytes = 4000000000
  );
  const before = structuredClone(f.data.get("monthly-backup-budget/2026-11"));
  const renewal = createAutomaticCapacityRenewal(f.storage, f.env, {
    automatic: f.automatic,
    sources: f.sources,
    now: f.now,
    admit: async () =>
      requireRetentionFits(
        reviewRetentionProjection(r.inventory, r.profile, f.now()),
      ),
  });
  const result = await dispatchWithCapacityRenewal(f.env, {
    ...f.stub,
    renewAutomaticCapacity: () => renewal.renew(),
  }, f.options);
  assert.equal(result.ready, false);
  assert.equal(result.retentionSummary.buckets[1].headroomBytes, -7296256);
  assert.equal(f.posts(), 0);
  assert(!f.events.includes("prepare_dispatch"));
  const id = f.data.get("automatic-renewal/active");
  assert.equal(
    f.data.get("automatic-renewal/operation/" + id).retentionSummary.buckets[1]
      .totalStoredBytes,
    2900000000,
  );
  assert.deepEqual(f.data.get("monthly-backup-budget/2026-11"), before);
});

test("renewal precedes exactly one dispatch and preserves ledger, sources run outside transactions", async () => {
  const f = setup(),
    ledger = structuredClone(f.data.get("monthly-backup-budget/2026-11"));
  const r = await dispatchWithCapacityRenewal(f.env, f.stub, f.options);
  assert.equal(r.status, "automatic_dispatch_accepted");
  assert.equal(f.posts(), 1);
  assert.deepEqual(f.events, [
    "b2",
    "supabase",
    "github",
    "cloudflare",
    "admit",
    "prepare_dispatch",
    "post",
  ]);
  assert.deepEqual(f.data.get("monthly-backup-budget/2026-11"), ledger);
  await dispatchWithCapacityRenewal(f.env, f.stub, f.options);
  assert.equal(f.posts(), 1);
});

for (const reviewedPriorFailure of [false, true]) {
  test(`one authenticated capacity-only validation uses renewal without dispatch or scheduled counters; prior review=${reviewedPriorFailure}`, async () => {
    const f = setup(), id = validationEnv(f.env, f.now());
    const prior = "capacity-auto-" + (f.now() - 30 * 60000);
    if (reviewedPriorFailure) {
      f.env.CAPACITY_VALIDATION_RECONCILE_FAILED_ID = prior;
      f.data.set("automatic-renewal/active", prior);
      f.data.set("automatic-renewal/operation/" + prior, {
        phase: "failed",
        code: "capacity_metric_limit_required",
      });
      f.data.set("capacity/operation/" + prior, {
        phase: "failed",
        code: "capacity_metric_limit_required",
        admit: true,
      });
      f.data.set("capacity/blocked", {
        operationId: prior,
        code: "capacity_metric_limit_required",
      });
      f.data.set("capacity-validation/count/" + prior, 1);
    }
    const financialPolicy = {
      options: {
        mode: "spend-cap-protected",
        sourceProtection: {
          plan: "Pro",
          spendCapEnabled: true,
          allProjectsIncluded: true,
          organizationRef: "a".repeat(20),
          coveredItems: ["egress", "edge_function_invocations"],
          approvalReference: "synthetic",
          observedAtUTC: new Date(f.now()).toISOString(),
          validUntilUTC: new Date(f.now() + 3600000).toISOString(),
          periodEndUTC: new Date(f.now() + 3600000).toISOString(),
        },
      },
    };
    const renewal = createAutomaticCapacityRenewal(f.storage, f.env, {
      automatic: f.automatic,
      sources: f.sources,
      admit: f.admit,
      now: f.now,
      financialPolicy,
    });
    assert.equal(
      (await renewal.renew()).status,
      "automatic_capacity_renewal_disabled",
    );
    assert.equal(f.events.length, 0);
    const result = await renewal.validate({ operationId: id });
    assert.equal(result.ready, true);
    assert.equal(result.capacityOnlyValidation, true);
    assert.deepEqual(f.events, ["b2", "github", "cloudflare", "admit"]);
    assert.equal(f.posts(), 0);
    assert.equal(f.data.get("automatic/pending"), undefined);
    assert.equal(f.data.get("automatic-renewal/count/2026-11"), undefined);
    assert.equal(f.data.get("capacity-validation/count/" + id), 1);
    if (reviewedPriorFailure) {
      assert.equal(
        f.data.get("capacity-validation/review/" + prior).nextOperationId,
        id,
      );
      assert.equal(
        f.data.get("automatic-renewal/operation/" + prior).phase,
        "failed",
      );
      assert.equal(f.data.get("capacity/operation/" + prior).phase, "failed");
    }
    assert.equal((await renewal.validate({ operationId: id })).ready, false);
    assert.deepEqual(f.events, ["b2", "github", "cloudflare", "admit"]);
  });
}
for (
  const mode of [
    "disabled",
    "not_due",
    "monthly_expired",
    "ceiling",
    "pending",
    "missing_supabase",
    "unsupported_supabase",
  ]
) {
  test(
    "renewal rejects " + mode + " before any provider or dispatch",
    async () => {
      const f = setup();
      if (mode === "disabled") {
        f.env.AUTOMATIC_CAPACITY_RENEWAL_ENABLED = "false";
      }
      if (mode === "not_due") {
        f.data.set("success-health", {
          completedAt: new Date(f.now()).toISOString(),
        });
      }
      if (mode === "monthly_expired") {
        f.data.delete(
          "monthly-backup-admission/2026-11",
        );
      }
      if (mode === "ceiling") {
        f.data.get("monthly-backup-budget/2026-11")
          .reservedMicroUSD = 3500000;
      }
      if (mode === "pending") {
        f.data.set("automatic/pending", { phase: "uncertain" });
      }
      if (mode === "missing_supabase") delete f.sources.supabase;
      if (mode === "unsupported_supabase") f.sources.supabase.supported = false;
      const r = await dispatchWithCapacityRenewal(f.env, f.stub, f.options);
      assert.notEqual(r.ready, true);
      assert.deepEqual(f.events, []);
      assert.equal(f.posts(), 0);
      assert.equal(f.data.has("automatic/count/2026-11"), false);
    },
  );
}
for (
  const mode of ["stale", "failure", "future", "unverified", "wrong_coverage"]
) {
  test(
    "source " + mode + " blocks old valid capacity and latches without retry",
    async () => {
      const f = setup();
      f.sources.supabase.collect = async () => {
        f.events.push("supabase");
        if (mode === "failure") {
          throw Error("private provider response must not escape");
        }
        return {
          verified: mode !== "unverified",
          allParticipantsIncluded: mode !== "wrong_coverage",
          observedAt: new Date(
            f.now() + (mode === "future" ? 1 : mode === "stale" ? -1800001 : 0),
          ).toISOString(),
        };
      };
      await dispatchWithCapacityRenewal(f.env, f.stub, f.options);
      assert.equal(f.posts(), 0);
      assert.deepEqual(f.events, ["b2", "supabase"]);
      assert(f.data.has("capacity/blocked"));
      assert(f.data.has("automatic-renewal/active"));
      const originalBlock = structuredClone(f.data.get("capacity/blocked"));
      assert.equal(
        originalBlock.operationId,
        f.data.get("automatic-renewal/active"),
      );
      await assert.rejects(
        f.automatic.prepare(),
        (e) => e.safeCode === "automatic_capacity_refresh_failed",
      );
      const r = await dispatchWithCapacityRenewal(f.env, f.stub, f.options);
      assert.equal(f.posts(), 0);
      assert.deepEqual(f.events, ["b2", "supabase"]);
      assert(!JSON.stringify(r).includes("private provider response"));
      assert.deepEqual(f.data.get("capacity/blocked"), originalBlock);
      assert.equal(
        f.data.get("automatic-renewal/last-refusal").code,
        "automatic_capacity_renewal_requires_reconciliation",
      );
    },
  );
}
test("expired oldest source after later reads refuses admission", async () => {
  const f = setup();
  f.sources.cloudflare.collect = async () => {
    f.events.push("cloudflare");
    f.advance(1800001);
    return {
      verified: true,
      allParticipantsIncluded: true,
      observedAt: new Date(f.now()).toISOString(),
    };
  };
  await dispatchWithCapacityRenewal(f.env, f.stub, f.options);
  assert.equal(f.posts(), 0);
  assert(!f.events.includes("admit"));
});
test("inspection does not create intent/count or require old capacity", async () => {
  const f = setup();
  f.data.delete("automatic/capacity");
  const before = structuredClone([...f.data]);
  assert.equal((await f.automatic.inspectForRenewal()).execute, true);
  assert.deepEqual([...f.data], before);
});
test("admission failure latches and cannot fall back to previous capacity", async () => {
  const f = setup();
  const renewal = createAutomaticCapacityRenewal(f.storage, f.env, {
    automatic: f.automatic,
    sources: f.sources,
    admit: async () => {
      throw Error("private");
    },
    now: f.now,
  });
  f.stub.renewAutomaticCapacity = () => renewal.renew();
  await dispatchWithCapacityRenewal(f.env, f.stub, f.options);
  assert.equal(f.posts(), 0);
  assert(f.data.has("capacity/blocked"));
});

test("real failed admission can be reviewed once; rejected legacy review preserves provenance", async () => {
  const f = setup(),
    first = validationEnv(f.env, f.now(), "capacity-auto-" + f.now());
  let failing = true;
  const financialPolicy = {
    options: {
      mode: "spend-cap-protected",
      sourceProtection: {
        plan: "Pro",
        spendCapEnabled: true,
        allProjectsIncluded: true,
        organizationRef: "a".repeat(20),
        coveredItems: ["egress", "edge_function_invocations"],
        approvalReference: "synthetic",
        observedAtUTC: new Date(f.now()).toISOString(),
        validUntilUTC: new Date(f.now() + 7200000).toISOString(),
        periodEndUTC: new Date(f.now() + 7200000).toISOString(),
      },
    },
  };
  const renewal = createAutomaticCapacityRenewal(f.storage, f.env, {
    automatic: f.automatic,
    sources: f.sources,
    now: f.now,
    financialPolicy,
    admit: async ({ operationId }) => {
      if (failing) {
        await f.storage.put("capacity/operation/" + operationId, {
          phase: "failed",
          admit: true,
          code: "capacity_metric_limit_required",
        });
        throw Object.assign(Error("synthetic"), {
          safeCode: "capacity_metric_limit_required",
        });
      }
      return f.admit();
    },
  });
  assert.equal(
    (await renewal.validate({ operationId: first })).code,
    "capacity_metric_limit_required",
  );
  const block = structuredClone(f.data.get("capacity/blocked"));
  assert.equal(block.operationId, first);
  f.advance(21 * 60000);
  const next = validationEnv(f.env, f.now(), "capacity-auto-" + f.now());
  f.env.CAPACITY_VALIDATION_RECONCILE_FAILED_ID = first;
  // Model the actual legacy helper's shape, not an idealized invented identity.
  delete block.operationId;
  await f.storage.put("capacity/blocked", block);
  const calls = f.events.length;
  assert.equal(
    (await renewal.validate({ operationId: next })).code,
    "capacity_validation_prior_failure_not_reconciled",
  );
  assert.deepEqual(f.data.get("capacity/blocked"), block);
  assert.equal(f.events.length, calls);
  assert.equal(f.data.get("automatic-renewal/active"), first);
  f.env.CAPACITY_VALIDATION_LEGACY_BLOCK_REVIEW_JSON = JSON.stringify({
    version: 1,
    priorOperationId: first,
    block,
  });
  failing = false;
  assert.equal((await renewal.validate({ operationId: next })).ready, true);
  assert.equal(f.data.get("capacity-validation/count/" + next), 1);
  assert.equal(f.data.get("capacity/operation/" + first).phase, "failed");
  assert.equal(
    f.data.get("automatic-renewal/operation/" + first).phase,
    "failed",
  );
  assert.equal(f.posts(), 0);
});

test("monthly renewal attempt limit prevents more provider IO", async () => {
  const f = setup();
  f.data.set("automatic-renewal/count/2026-11", 62);
  await dispatchWithCapacityRenewal(f.env, f.stub, f.options);
  assert.deepEqual(f.events, []);
  assert.equal(f.posts(), 0);
});

test("monthly admission expiring during collection prevents admission and dispatch", async () => {
  const f = setup();
  f.sources.cloudflare.collect = async () => {
    f.events.push("cloudflare");
    f.data.delete("monthly-backup-admission/2026-11");
    return {
      verified: true,
      allParticipantsIncluded: true,
      observedAt: new Date(f.now()).toISOString(),
    };
  };
  await dispatchWithCapacityRenewal(f.env, f.stub, f.options);
  assert(!f.events.includes("admit"));
  assert.equal(f.posts(), 0);
});

test("concurrent cron events do not duplicate renewal or dispatch", async () => {
  const f = setup();
  let started, release;
  const beginning = new Promise((r) => started = r),
    waiting = new Promise((r) => release = r);
  f.sources.b2.collect = async () => {
    f.events.push("b2");
    started();
    await waiting;
    return {
      verified: true,
      allParticipantsIncluded: true,
      observedAt: new Date(f.now()).toISOString(),
    };
  };
  const first = dispatchWithCapacityRenewal(f.env, f.stub, f.options);
  await beginning;
  const second = await dispatchWithCapacityRenewal(f.env, f.stub, f.options);
  assert.equal(
    second.code,
    "automatic_capacity_renewal_requires_reconciliation",
  );
  release();
  await first;
  assert.equal(f.posts(), 1);
  assert.equal(f.events.filter((n) => n === "b2").length, 1);
  assert.equal(f.data.get("automatic-renewal/count/2026-11"), 1);
});
