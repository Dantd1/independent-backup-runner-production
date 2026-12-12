import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { financialPolicyForWorker } from "../financial-worker-policy.mjs";
import { calculateFinancialEnvelope } from "../financial-envelope.mjs";
import { prepareAutomaticInput } from "../automatic-input.mjs";
import { fixture } from "../fixture.mjs";
import {
  CAPTURE_HEALTH_UPLOAD_BYTES,
  CAPTURE_PAYLOAD_UPLOAD_BYTES,
  TOTAL_CAPTURE_UPLOAD_BYTES,
} from "../capture-limits.mjs";

const policy = {
  profile: {
    allParticipantsIncluded: true,
    productionAttempts: 62,
    stagingAttempts: 62,
    uploadBytesPerAttempt: TOTAL_CAPTURE_UPLOAD_BYTES,
    b2ReadBytesPerAttempt: 872 * 1048576,
    sourceReadBytesPerAttempt: 128 * 1048576,
    otherMicroUSDPerAttempt: 17000,
    controlReserveMicroUSD: 200000,
  },
  cloudflarePolicy: {
    metrics: Object.fromEntries(
      [
        "workerRequests",
        "workerCpuMs",
        "kvReads",
        "kvLists",
        "r2ClassA",
        "r2ClassB",
      ]
        .map((k) => [k, { planned: k === "workerCpuMs" ? 102400 : 1024 }]),
    ),
  },
};
const env = () => ({
  FINANCIAL_CONTROL_ENABLED: "true",
  REQUIRE_MONTHLY_ADMISSION: "true",
  FINANCIAL_POLICY_JSON: JSON.stringify(policy),
  CAPTURE_ENABLED: "false",
  AUTOMATIC_DISPATCH_ENABLED: "false",
});

test("closed Worker can load without policy but enabling capture/dispatch cannot bypass finance", () => {
  assert.equal(financialPolicyForWorker({}), undefined);
  for (const key of ["CAPTURE_ENABLED", "AUTOMATIC_DISPATCH_ENABLED"]) {
    assert.throws(
      () => financialPolicyForWorker({ [key]: "true" }),
      /financial_worker_control_required/,
    );
    assert.throws(
      () =>
        financialPolicyForWorker({
          [key]: "true",
          FINANCIAL_CONTROL_ENABLED: "false",
        }),
      /financial_worker_control_required/,
    );
  }
});

test("Worker configuration always selects paid pricing without mutating or enabling anything", () => {
  const e = env(), before = structuredClone(e);
  const selected = financialPolicyForWorker(e);
  assert.deepEqual(e, before);
  assert.equal(selected.options.mode, "paid-upper");
  const plan = calculateFinancialEnvelope(
    selected.profile,
    selected.cloudflarePolicy,
    { at: Date.parse("2026-12-03T19:00:00Z") },
  );
  assert.equal(plan.paidUpper.full31DayUpperMicroUSD, 9774544);
  assert.equal(plan.paidUpper.fitsBeforeStop, false);
  assert.equal(plan.monthlyLimitMicroUSD, 10000000);
});

for (
  const [name, edit] of [
    ["missing policy", { FINANCIAL_POLICY_JSON: undefined }],
    ["malformed JSON", { FINANCIAL_POLICY_JSON: "{" }],
    ["null", { FINANCIAL_POLICY_JSON: "null" }],
    ["missing admission", { REQUIRE_MONTHLY_ADMISSION: "false" }],
    ["invalid gate", { FINANCIAL_CONTROL_ENABLED: "TRUE" }],
    ["oversized input", { FINANCIAL_POLICY_JSON: " ".repeat(8193) }],
    ["protected override", {
      FINANCIAL_POLICY_JSON: JSON.stringify({
        ...policy,
        options: { mode: "spend-cap-protected" },
      }),
    }],
    ["missing profile", {
      FINANCIAL_POLICY_JSON: JSON.stringify({
        cloudflarePolicy: policy.cloudflarePolicy,
      }),
    }],
  ]
) {
  test(`Worker rejects ${name} without fallback`, () => {
    assert.throws(() => financialPolicyForWorker({ ...env(), ...edit }));
  });
}

test("automatic input leaves room for health inside the funded 64 MiB total", () => {
  const at = Date.parse("2026-12-03T19:00:00Z"), config = fixture(at);
  config.quota.accountPartitions = {
    version: 1,
    buckets: [config.anchors.production, config.anchors.staging].map((a) => ({
      name: a.b2Name,
      storageCapBytes: 4000000000,
    })),
    otherStorageReservedBytes: 1000000000,
  };
  const input = {
    config,
    execution: {
      limits: {
        maxUploadBytes: TOTAL_CAPTURE_UPLOAD_BYTES,
        maxDestinationBytes: 872 * 1048576,
        maxDumpBytes: 64 * 1048576,
        sourceLimits: { maxBytes: 64 * 1048576, maxRequests: 1024 },
      },
    },
  };
  const before = structuredClone(input);
  const result = prepareAutomaticInput(input, {
    version: 1,
    observedAt: new Date(at).toISOString(),
    allParticipantsIncluded: true,
    allProvidersIncluded: true,
    otherCostUpperMicroUSD: 17000,
    quota: config.quota,
  }, at);
  assert.deepEqual(input, before);
  assert.equal(
    result.execution.limits.maxUploadBytes,
    CAPTURE_PAYLOAD_UPLOAD_BYTES,
  );
  assert.equal(
    result.execution.limits.maxUploadBytes + CAPTURE_HEALTH_UPLOAD_BYTES,
    TOTAL_CAPTURE_UPLOAD_BYTES,
  );
  assert(
    result.execution.limits.maxUploadBytes <=
      policy.profile.uploadBytesPerAttempt,
  );
});

test("candidate example retains empty cron and all new operational flags closed", () => {
  const example = JSON.parse(
    readFileSync(
      new URL("../coordinator.wrangler.example.jsonc", import.meta.url),
      "utf8",
    ),
  );
  assert.deepEqual(example.triggers.crons, []);
  for (
    const k of [
      "CAPTURE_ENABLED",
      "AUTOMATIC_DISPATCH_ENABLED",
      "FINANCIAL_CONTROL_ENABLED",
    ]
  ) assert.equal(example.vars[k], "false");
  assert.equal(example.vars.FINANCIAL_POLICY_JSON, "");
});

const protectionAt = Date.parse("2026-12-03T21:00:00Z");
const reviewedProtection = {
  plan: "Pro",
  spendCapEnabled: true,
  allProjectsIncluded: true,
  organizationRef: "b".repeat(20),
  coveredItems: ["egress", "edge_function_invocations"],
  observedAtUTC: "2026-12-03T20:09:49Z",
  validUntilUTC: "2026-12-21T00:00:00Z",
  periodEndUTC: "2026-12-22T00:00:00Z",
  approvalReference: "synthetic-local-protected-policy-review",
};
function protectedEnv(edit = {}) {
  return {
    ...env(),
    SUPABASE_BILLING_ORGANIZATION_REF: reviewedProtection.organizationRef,
    FINANCIAL_POLICY_JSON: JSON.stringify({
      ...policy,
      supabaseProtection: { ...reviewedProtection, ...edit },
    }),
  };
}

test("reviewed Pro protection selects bounded protected pricing without changing gates", () => {
  const e = protectedEnv(), before = structuredClone(e);
  const p = financialPolicyForWorker(e, { now: () => protectionAt });
  assert.equal(p.options.mode, "spend-cap-protected");
  assert.deepEqual(p.options.sourceProtection, reviewedProtection);
  assert.equal(
    calculateFinancialEnvelope(p.profile, p.cloudflarePolicy).spendCapProtected
      .full31DayUpperMicroUSD,
    4276624,
  );
  assert.deepEqual(e, before);
});

for (
  const [name, edit] of [
    ["disabled cap", { spendCapEnabled: false }],
    ["wrong plan", { plan: "Team" }],
    ["partial projects", { allProjectsIncluded: false }],
    ["missing invocation coverage", { coveredItems: ["egress"] }],
    ["missing reference", { approvalReference: "" }],
    ["future observation", { observedAtUTC: "2026-12-04T00:00:00Z" }],
    ["expired review", { validUntilUTC: "2026-12-03T20:59:59Z" }],
    ["beyond cycle", { validUntilUTC: "2026-12-23T00:00:00Z" }],
  ]
) {
  test(`protected Worker refuses ${name} rather than falling back`, () => {
    assert.throws(() =>
      financialPolicyForWorker(protectedEnv(edit), {
        now: () => protectionAt,
      }), /financial_supabase_protection_invalid_or_expired/);
  });
}

test("protection cannot apply to another billing organization", () => {
  assert.throws(
    () =>
      financialPolicyForWorker({
        ...protectedEnv(),
        SUPABASE_BILLING_ORGANIZATION_REF: "a".repeat(20),
      }, { now: () => protectionAt }),
    /financial_supabase_organization_mismatch/,
  );
});
