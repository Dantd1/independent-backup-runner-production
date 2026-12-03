import assert from "node:assert/strict";
import test from "node:test";
import { auditR2VersionBindings } from "../r2-version-bindings.mjs";
import {
  prepareR2MetadataInstallPlan,
  renderR2MetadataProbeResources,
  validateR2MetadataFinancialPreflight,
} from "../r2-metadata-install-plan.mjs";

const baseline = () => ({
  status: "r2_install_targets_snapshotted_readonly",
  accountId: "synthetic-account",
  observedAtUTC: "2026-11-30T18:00:00Z",
  rows: [
    ["coordinator", "xfinder-backup-coordinator-production", [
      { name: "CAPTURE_ENABLED", text: "false" },
      { name: "AUTOMATIC_DISPATCH_ENABLED", text: "false" },
      ...[
        "COORDINATOR_ENABLED",
        "SHARED_CONSUMERS_ENABLED",
        "REQUIRE_MONTHLY_ADMISSION",
      ].map((name) => ({ name, text: "true" })),
      { name: "COORDINATOR_STAGING_KEY", type: "secret_text" },
    ]],
    ["production", "xfinder-backup-export-production", [
      ...["BACKUP_EXPORT_ENABLED", "BACKUP_RECURRING_ENABLED"].map((name) => ({
        name,
        text: "false",
      })),
      {
        name: "BACKUP_FILES",
        type: "r2_bucket",
        bucketName: "xfinder-sites-production",
      },
    ]],
    ["staging", "xfinder-backup-export-staging", [{
      name: "SOURCE_R2",
      type: "r2_bucket",
      bucketName: "xfinder-sites-staging",
    }, { name: "BACKUP_READER_KEYS", type: "secret_text" }]],
  ].map(([, worker, bindings]) => ({
    worker,
    bindings,
    activeVersionId: "11111111-1111-4111-8111-111111111111",
    latestVersionId: "11111111-1111-4111-8111-111111111111",
    modules: [{ name: "worker.mjs", codeSHA256: "a".repeat(64) }],
  })),
});
const at = Date.parse("2026-11-30T18:01:00Z");
const finance = () => ({
  ledger: {
    snapshotAtUTC: new Date(at).toISOString(),
    admission: {
      ready: true,
      validUntilUTC: new Date(at + 3600000).toISOString(),
    },
    projectedUpperMicroUSD: 1300000,
  },
  r2OperationsUpper: 30000,
  quotaObservedAtUTC: new Date(at).toISOString(),
});

test("package pins all three existing deployments and one reused secret consumer", () => {
  const plan = prepareR2MetadataInstallPlan(baseline());
  assert.equal(plan.newSecretConsumer.newKeyIssued, false);
  assert.equal(plan.newSecretConsumer.reuseExistingRole, "staging");
  assert.equal(plan.captureEnabled, false);
  assert.equal(plan.scheduleEnabled, false);
  assert.equal(plan.needsSpecificInstallAuthorization, true);
  assert.equal(plan.limits.maxR2Lists, 16);
});

test("divergent latest requires an in-process binding audit pinned to both versions", () => {
  const b = baseline(), row = b.rows[0];
  row.latestVersionId = "22222222-2222-4222-8222-222222222222";
  const activeBindings = row.bindings.map((v) => ({
    ...v,
    type: v.type ?? "plain_text",
  }));
  const audit = auditR2VersionBindings({
    role: "coordinator",
    activeVersionId: row.activeVersionId,
    latestVersionId: row.latestVersionId,
    activeBindings,
    latestBindings: [...activeBindings, {
      name: "R2_METADATA_COORDINATION_ENABLED",
      type: "plain_text",
      text: "false",
    }],
  });
  const plan = prepareR2MetadataInstallPlan(b, {
    versionAudits: { coordinator: audit },
  });
  assert.equal(plan.targets.coordinator.latestVersionId, row.latestVersionId);
  assert.throws(() =>
    prepareR2MetadataInstallPlan(b, {
      versionAudits: { coordinator: structuredClone(audit) },
    })
  );
  row.latestVersionId = "33333333-3333-4333-8333-333333333333";
  assert.throws(() =>
    prepareR2MetadataInstallPlan(b, { versionAudits: { coordinator: audit } })
  );
});
test("package rejects changed deployment, extra source and open capture", () => {
  for (
    const mutate of [
      (b) => b.rows[0].latestVersionId = "22222222-2222-4222-8222-222222222222",
      (b) =>
        b.rows[1].bindings.push({
          type: "r2_bucket",
          name: "EXTRA",
          bucketName: "other",
        }),
      (b) => b.rows[0].bindings[0].text = "true",
      (b) => b.rows.pop(),
    ]
  ) {
    const b = baseline();
    mutate(b);
    assert.throws(() => prepareR2MetadataInstallPlan(b));
  }
});

test("unaudited serialized receipt is rejected even when deployment IDs match", () => {
  assert.throws(() =>
    prepareR2MetadataInstallPlan(baseline(), {
      versionAudits: { coordinator: { role: "coordinator", reviewed: true } },
    })
  );
});
test("probe is fenced to two operations and twenty minutes from actual server time", () => {
  const p = prepareR2MetadataInstallPlan(baseline()),
    r = renderR2MetadataProbeResources(p, {
      serverNowUTC: new Date(at).toISOString(),
      stagingIdentityExpiresAt: new Date(at + 3600000).toISOString(),
    });
  assert.deepEqual(Object.keys(r), ["production-sites", "staging-sites"]);
  assert.equal(Date.parse(r["staging-sites"].notAfterUTC), at + 1200000);
  assert.equal(
    r["production-sites"].allowedOperationId,
    p.operations.production,
  );
  assert.throws(() =>
    renderR2MetadataProbeResources(p, {
      serverNowUTC: new Date(at).toISOString(),
      stagingIdentityExpiresAt: new Date(at + 1000).toISOString(),
    })
  );
});
test("financial gate rejects stale observations, insufficient headroom and short admission", () => {
  const p = prepareR2MetadataInstallPlan(baseline());
  assert.equal(
    validateR2MetadataFinancialPreflight(p, finance(), at)
      .installationAuthorized,
    false,
  );
  for (
    const mutate of [
      (f) => f.ledger.snapshotAtUTC = new Date(at - 300001).toISOString(),
      (f) => f.quotaObservedAtUTC = new Date(at - 300001).toISOString(),
      (f) => f.r2OperationsUpper = 900000,
      (f) => f.ledger.projectedUpperMicroUSD = 4490000,
      (f) =>
        f.ledger.admission.validUntilUTC = new Date(at + 1000).toISOString(),
      (f) => f.ledger.admission.ready = false,
    ]
  ) {
    const f = finance();
    mutate(f);
    assert.throws(() => validateR2MetadataFinancialPreflight(p, f, at));
  }
});
test("financial gate tolerates bounded server lead without redating or extending admission", () => {
  const p = prepareR2MetadataInstallPlan(baseline()), f = finance();
  f.ledger.snapshotAtUTC = new Date(at + 862).toISOString();
  const result = validateR2MetadataFinancialPreflight(p, f, at);
  assert.equal(result.observedAtUTC, f.ledger.snapshotAtUTC);
  assert.equal(result.acceptedPositiveServerSkewMs, 862);
  f.ledger.snapshotAtUTC = new Date(at + 5001).toISOString();
  assert.throws(() => validateR2MetadataFinancialPreflight(p, f, at));
  f.ledger.snapshotAtUTC = new Date(at + 862).toISOString();
  f.ledger.admission.validUntilUTC = new Date(at + p.limits.windowMs)
    .toISOString();
  assert.throws(() => validateR2MetadataFinancialPreflight(p, f, at));
});
