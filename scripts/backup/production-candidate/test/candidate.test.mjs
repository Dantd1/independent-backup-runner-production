import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { fixture } from "../fixture.mjs";
import {
  authorizePreparation,
  capacityDecision,
  preflightCandidate,
  productionContract,
  validateBindings,
} from "../policy.mjs";
import { simulateCandidate } from "../simulation.mjs";
const now = Date.parse("2026-11-25T23:00:00Z");
test("credential values are rejected rather than consumed by a preparation config", () => {
  const f = fixture(now), contract = productionContract(f.anchors);
  f.observed.credentials.storage.token =
    "synthetic-value-that-must-not-be-consumed";
  assert.throws(
    () => validateBindings(contract, f.observed),
    /credential_values_not_supported/,
  );
  const root = fixture(now);
  root.quota.password = "synthetic-value";
  assert.throws(
    () => preflightCandidate(root, now),
    /credential_values_not_supported/,
  );
});
test("complete synthetic preparation passes without granting live activation", () => {
  const p = preflightCandidate(fixture(now), now);
  assert.equal(p.status, "preparation_contract_verified");
  assert.equal(p.liveCaptureEnabled, false);
  assert.equal(p.productionCoverageVerified, false);
});
test("each staging source, destination, executor or recipient is rejected at the boundary", () => {
  for (
    const field of [
      "projectRef",
      "kvNamespace",
      "r2Bucket",
      "b2BucketId",
      "b2Name",
      "repository",
      "recipientReference",
      "prefix",
    ]
  ) {
    const f = fixture(now), contract = productionContract(f.anchors);
    f.observed[field] = f.anchors.staging[field];
    assert.throws(
      () => validateBindings(contract, f.observed),
      /production_binding_mismatch/,
    );
  }
  const f = fixture(now);
  f.anchors.production.projectRef = f.anchors.staging.projectRef;
  assert.throws(() => productionContract(f.anchors), /anchor_collision/);
});
test("staging or overprivileged credentials cannot be relabeled as production readers", () => {
  for (const source of ["database", "storage", "sites"]) {
    const f = fixture(now), c = productionContract(f.anchors);
    f.observed.credentials[source].environment = "staging";
    assert.throws(() => validateBindings(c, f.observed), /source_reader_scope/);
  }
  for (
    const change of [
      (f) => f.observed.credentials.storage.readOnly = false,
      (f) => f.observed.credentials.database.issuerId = "staging-db",
      (f) => f.observed.credentials.destinationWriter.delete = true,
      (f) =>
        f.observed.credentials.destinationWriter.issuerId =
          f.observed.credentials.destinationReader.issuerId,
      (f) => f.observed.credentials.destinationReader.prefix = "staging/",
    ]
  ) {
    const f = fixture(now), c = productionContract(f.anchors);
    change(f);
    assert.throws(() => validateBindings(c, f.observed));
  }
});
test("read-only application, native PUBLIC capability acknowledgement, recipient and dispatch are separate gates", () => {
  for (
    const change of [
      (f) => f.observed.databaseRights.applicationWriteGrants = 1,
      (f) => f.observed.databaseRights.unsafeDefiners = 1,
      (f) => f.observed.databaseRights.transactionReadOnly = false,
      (f) => f.observed.databaseRights.nativePublicCapabilities = 1,
      (f) => f.observed.recipientRecoveryVerified = false,
      (f) => f.observed.dispatchRepository = f.anchors.staging.repository,
    ]
  ) {
    const f = fixture(now), c = productionContract(f.anchors);
    change(f);
    assert.throws(() => validateBindings(c, f.observed));
  }
});
test("quota freshness, retention, daily download, egress and public standard runners fail closed", () => {
  for (
    const change of [
      (q) => q.b2.verified = false,
      (q) => q.b2.observedAt = new Date(now - 1800001).toISOString(),
      (q) => q.b2.observedAt = new Date(now + 1).toISOString(),
      (q) => q.b2.storageCapUSD = 1,
      (q) => q.b2.remaining.classB = 2501,
      (q) => q.b2.planned.classC = q.b2.remaining.classC + 1,
      (q) => q.storedBytes = 9000000000,
      (q) => q.retentionGrowthBytes = NaN,
      (q) => q.plannedRestoreBytes = q.downloadRemainingBytes + 1,
      (q) => q.plannedReadbackBytes = q.downloadRemainingBytes,
      (q) => q.captureReadBytes = q.supabaseEgressRemainingBytes + 1,
      (q) => q.github.visibility = "private",
      (q) => q.github.runner = "ubuntu-latest-8-cores",
      (q) => q.github.artifacts = true,
      (q) => q.github.cache = true,
      (q) => q.cloudflare.verified = false,
      (q) =>
        q.cloudflare.planned.r2ClassB = q.cloudflare.remaining.r2ClassB + 1,
      (q) => q.cloudflare.planned.kvReads = -1,
      (q) =>
        q.cloudflare.planned.workerCpuMs = q.cloudflare.remaining.workerCpuMs +
          1,
    ]
  ) {
    const q = fixture(now).quota;
    change(q);
    assert.equal(capacityDecision(q, now).allowed, false);
  }
  assert.equal(capacityDecision(undefined, now).allowed, false);
});
test("encrypted memory-only fixture restores all required kinds before success", async () => {
  const result = await simulateCandidate(fixture(now), { now });
  assert.equal(result.recordsVerified, 5);
  assert.equal(result.networkRequests, 0);
  assert.equal(result.successMarkerPublishedAfterVerification, true);
  assert.equal(result.liveCaptureEnabled, false);
  assert.equal(result.productionChanged, false);
});
test("source drift, corruption or missing retention never publishes success", async () => {
  for (
    const fault of ["source_changed", "ciphertext_corrupt", "retention_missing"]
  ) {
    await assert.rejects(
      simulateCandidate(fixture(now), { now, fault }),
      (e) => {
        assert.equal(e.safeSimulation.successMarkerPublished, false);
        assert.equal(e.safeSimulation.networkRequests, 0);
        return true;
      },
    );
  }
});
test("capture, deployment and schedule commands are unavailable even with production variables", () => {
  for (
    const command of ["backup", "capture", "deploy", "activate", "schedule"]
  ) {
    assert.throws(
      () => authorizePreparation(command),
      /activation_not_available/,
    );
  }
  const run = spawnSync(process.execPath, [
    fileURLToPath(new URL("../run.mjs", import.meta.url)),
    "backup",
    "missing-private-file.json",
  ], {
    encoding: "utf8",
    env: {
      ...process.env,
      XFINDER_ENVIRONMENT: "production",
      BACKUP_ZERO_COST_VERIFIED: "true",
    },
  });
  assert.equal(run.status, 1);
  const result = JSON.parse(run.stdout);
  assert.equal(result.code, "production_activation_not_available_in_candidate");
  assert.equal(result.productionChanged, false);
});
