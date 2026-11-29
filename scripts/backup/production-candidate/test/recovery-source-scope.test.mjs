import { test } from "node:test";
import assert from "node:assert/strict";
import { restoreProductionDatabase } from "../../database-recovery.mjs";
import { fixture } from "../fixture.mjs";
import {
  matchesRecoveryManifest,
  recoverySourceScope,
} from "../../recovery-source-scope.mjs";
test("production source requires the complete validated contract and is never relabelled staging", () => {
  const c = fixture(), p = c.anchors.production.projectRef;
  assert.deepEqual(recoverySourceScope(c), {
    environment: "production",
    projectRef: p,
  });
  assert.equal(
    matchesRecoveryManifest({
      environment: "production",
      source: { supabase: p },
    }, c),
    true,
  );
  assert.equal(
    matchesRecoveryManifest(
      { environment: "staging", source: { supabase: p } },
      c,
    ),
    false,
  );
  assert.equal(
    matchesRecoveryManifest({
      environment: "production",
      source: { supabase: c.anchors.staging.projectRef },
    }, c),
    false,
  );
  assert.equal(
    matchesRecoveryManifest({
      environment: "production",
      source: { supabase: p },
    }),
    false,
  );
  const bad = fixture();
  bad.observed.credentials.destinationReader.issuerId = "other";
  assert.throws(() => recoverySourceScope({}));
  bad.observed.projectRef = bad.anchors.staging.projectRef;
  assert.throws(() => recoverySourceScope(bad));
});

test("production restoration rejects unreviewed database images before creating a destination", async () => {
  const config = fixture();
  await assert.rejects(
    restoreProductionDatabase(
      config,
      Buffer.from("PGDMP-fixture"),
      {
        format: "xfinder-postgres-context-v1",
        environment: "production",
        projectRef: config.anchors.production.projectRef,
        counts: [{}],
        roles: [{}],
      },
      () => {},
      { databaseImage: "unreviewed/remote:latest" },
    ),
    /restore_image_denied/,
  );
});
