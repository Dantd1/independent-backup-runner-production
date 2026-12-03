// Fixture clients retain the asynchronous production interface.
// deno-lint-ignore-file require-await
import test from "node:test";
import assert from "node:assert/strict";
import { runR2MetadataProbeSession } from "../r2-metadata-probe-session.mjs";
import { R2_METADATA_ENDPOINTS } from "../r2-metadata-endpoints.mjs";
const at = Date.parse("2026-11-30T20:00:00Z");
const plan = {
  format: "r2-metadata-install-plan-v1",
  planId: "reviewed",
  operations: { production: "capacity-r2-prod", staging: "capacity-r2-stage" },
  roles: { production: "sites", staging: "staging" },
  metadataEndpoints: structuredClone(R2_METADATA_ENDPOINTS),
  limits: {
    windowMs: 1200000,
    maxObjectsPerResource: 8000,
    maxPagesPerResource: 8,
  },
};
function setup(failure) {
  const events = [];
  const options = {
    authorizationPlanId: "reviewed",
    now: () => at,
    keys: {
      production: new Uint8Array(32).fill(17),
      staging: new Uint8Array(43).fill(65),
    },
    resources: Object.fromEntries(
      ["production", "staging"].map(
        (role) => [role + "-sites", {
          allowedOperationId: plan.operations[role],
          notAfterUTC: new Date(at + 1200000).toISOString(),
        }],
      ),
    ),
    exportClient: ({ resourceId, issuerId, key, url, endpointPath }) => {
      const role = resourceId === "production-sites" ? "production" : "staging";
      assert.equal(url, R2_METADATA_ENDPOINTS[role].origin);
      assert.equal(endpointPath, R2_METADATA_ENDPOINTS[role].path);
      events.push(["reader", resourceId, issuerId, key.length]);
      return {
        scan: async () => {
          if (failure === "scan") throw Error("secret-provider-response");
          return {
            status: "r2_metadata_traversal_complete",
            objects: 1,
            pages: 1,
            classes: {
              Standard: { objects: 1, bytes: 12 },
              InfrequentAccess: { objects: 0, bytes: 0 },
            },
            fileBodiesRead: false,
            objectNamesReturned: false,
            policyAdmitted: false,
          };
        },
        dispose: () => events.push(["dispose-reader"]),
      };
    },
    authorityClient: ({ resourceId, key }) => {
      events.push(["authority", resourceId, key.length]);
      return {
        close: async () => {
          events.push(["close", resourceId]);
          return { closed: failure !== "close" };
        },
        dispose: () => events.push(["dispose-authority"]),
      };
    },
  };
  return { options, events };
}
test("probe requires explicit reviewed plan and a fresh bounded window", async () => {
  const { options, events } = setup();
  options.authorizationPlanId = "other";
  await assert.rejects(() => runR2MetadataProbeSession(plan, options));
  assert.equal(events.length, 0);
  options.authorizationPlanId = "reviewed";
  options.now = () => at + 1200001;
  await assert.rejects(() => runR2MetadataProbeSession(plan, options));
  assert.equal(events.length, 0);
});
test("probe accepts bounded server clock lead without changing the installed deadline", async () => {
  const f = setup();
  for (const resource of Object.values(f.options.resources)) {
    resource.notAfterUTC = new Date(at + plan.limits.windowMs + 862)
      .toISOString();
  }
  const deadline = f.options.resources["production-sites"].notAfterUTC;
  const proof = await runR2MetadataProbeSession(plan, f.options);
  assert.equal(proof.status, "r2_metadata_probe_complete");
  assert.equal(f.options.resources["production-sites"].notAfterUTC, deadline);
  for (const resource of Object.values(f.options.resources)) {
    resource.notAfterUTC = new Date(at + plan.limits.windowMs + 5001)
      .toISOString();
  }
  await assert.rejects(() => runR2MetadataProbeSession(plan, f.options));
});
test("probe closes both leases and distinguishes binary exporter key from text authority key", async () => {
  const { options, events } = setup(),
    proof = await runR2MetadataProbeSession(plan, options);
  assert.equal(proof.status, "r2_metadata_probe_complete");
  assert.equal(proof.captureEnabled, false);
  assert.equal(proof.policyAdmitted, false);
  assert.deepEqual(
    events.filter((e) => e[0] === "authority").map((e) => e[2]),
    [64, 43],
  );
  assert.deepEqual(
    events.filter((e) => e[0] === "reader").map((e) => e.slice(2)),
    [["sites", 32], ["staging", 43]],
  );
  assert.equal(events.filter((e) => e[0] === "close").length, 2);
});
for (const failure of ["scan", "close"]) {
  test("probe stops and closes after " + failure + " failure", async () => {
    const { options, events } = setup(failure),
      proof = await runR2MetadataProbeSession(plan, options);
    assert.equal(proof.status, "r2_metadata_probe_pending");
    assert.equal(
      events.filter((e) => e[0] === "reader").length,
      1,
    );
    assert.equal(events.filter((e) => e[0] === "close").length, 1);
    assert(!JSON.stringify(proof).includes("secret-provider-response"));
  });
}
