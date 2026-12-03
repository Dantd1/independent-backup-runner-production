// Async ports model the automatic collector without provider IO.
// deno-lint-ignore-file require-await
import test from "node:test";
import assert from "node:assert/strict";
import {
  createR2ResourcePolicySource,
  r2ResourcePolicyFromTraversal,
} from "../r2-resource-policy-source.mjs";
import { CAPACITY_ACCOUNT } from "../cloudflare-capacity-reader.mjs";
import { R2_METADATA_PURPOSE } from "../r2-metadata-protocol.mjs";
const at = Date.parse("2026-12-01T12:00:00Z"),
  operationId = "capacity-auto-12345-cloudflare-resources";
function proof() {
  return {
    automaticOperationId: operationId,
    accountId: CAPACITY_ACCOUNT,
    purpose: R2_METADATA_PURPOSE,
    status: "r2_metadata_probe_complete",
    fileBodiesRead: false,
    objectNamesReturned: false,
    policyAdmitted: false,
    summaries: ["production", "staging"].map((r, i) => ({
      resourceId: r + "-sites",
      operationId: "capacity-r2-auto-12345-" + r,
      objects: i ? 318 : 216,
      pages: 1,
      classes: {
        Standard: { objects: i ? 318 : 216, bytes: 1000 },
        InfrequentAccess: { objects: 0, bytes: 0 },
      },
      observedAt: new Date(at - (i + 1) * 1000).toISOString(),
      nonAtomicPagination: true,
    })),
    closures: ["production", "staging"].map((r) => ({
      resourceId: r + "-sites",
      closed: true,
    })),
  };
}
test("both closed resources preserve oldest timestamp and return only aggregate fields", () => {
  const p = proof();
  p.secret = "must_not_escape";
  p.summaries[0].objectNames = ["private-name"];
  const r = r2ResourcePolicyFromTraversal(p, operationId, at);
  assert.equal(r.observedAt, new Date(at - 2000).toISOString());
  assert.equal(r.panel.observedAt, r.observedAt);
  assert.equal(r.policyAdmitted, false);
  assert.equal(r.resources.length, 2);
  assert(!JSON.stringify(r).includes("must_not_escape"));
  assert(!JSON.stringify(r).includes("private-name"));
});
for (
  const mode of [
    "account",
    "purpose",
    "manual",
    "operation",
    "missing",
    "duplicate",
    "unclosed",
    "stale",
    "future",
    "partial",
    "ia-empty",
    "ia-bytes",
    "unknown-class",
    "overflow",
    "file-bodies",
  ]
) {
  test("resource policy rejects " + mode, () => {
    const p = proof();
    switch (mode) {
      case "account":
        p.accountId = "other";
        break;
      case "purpose":
        p.purpose = "other";
        break;
      case "manual":
        delete p.automaticOperationId;
        break;
      case "operation":
        p.summaries[0].operationId =
          "capacity-r2-package-20261201-r7-production";
        break;
      case "missing":
        p.summaries.pop();
        break;
      case "duplicate":
        p.summaries[1] = p.summaries[0];
        break;
      case "unclosed":
        p.closures[0].closed = false;
        break;
      case "stale":
        p.summaries[0].observedAt = new Date(at - 1800001).toISOString();
        break;
      case "future":
        p.summaries[0].observedAt = new Date(at + 1).toISOString();
        break;
      case "partial":
        p.summaries[0].pages = 3;
        break;
      case "ia-empty":
        p.summaries[0].classes.Standard.objects--;
        p.summaries[0].classes.InfrequentAccess.objects = 1;
        break;
      case "ia-bytes":
        p.summaries[0].classes.InfrequentAccess.bytes = 1;
        break;
      case "unknown-class":
        p.summaries[0].classes.Other = { objects: 0, bytes: 0 };
        break;
      case "overflow":
        p.summaries[0].classes.Standard.bytes = Number.MAX_SAFE_INTEGER + 1;
        break;
      case "file-bodies":
        p.fileBodiesRead = true;
        break;
    }
    assert.throws(() => r2ResourcePolicyFromTraversal(p, operationId, at));
  });
}
const names = [
  "R2_RESOURCE_POLICY_COLLECTION_ENABLED",
  "R2_METADATA_COORDINATION_ENABLED",
  "AUTOMATIC_CAPACITY_RENEWAL_ENABLED",
  "CAPTURE_ENABLED",
  "AUTOMATIC_DISPATCH_ENABLED",
];
for (const disabled of [...names, "metadata"]) {
  test(
    "closed gate or missing automatic port prevents IO: " + disabled,
    async () => {
      const env = Object.fromEntries(names.map((n) => [n, "true"]));
      let calls = 0;
      const metadata = {
        supported: true,
        collect: async () => {
          calls++;
          return proof();
        },
      };
      if (disabled === "metadata") metadata.supported = false;
      else env[disabled] = "false";
      const source = createR2ResourcePolicySource(env, {
        metadata,
        now: () => at,
      });
      assert.equal(source.supported, false);
      await assert.rejects(() => source.collect({ operationId }));
      assert.equal(calls, 0);
    },
  );
}
test("source rechecks gates and freshness after collection and sanitizes provider errors", async () => {
  const env = Object.fromEntries(names.map((n) => [n, "true"]));
  let mode = "valid", clock = at;
  const metadata = {
    supported: true,
    collect: async () => {
      if (mode === "off") env.CAPTURE_ENABLED = "false";
      if (mode === "late") clock = at + 1800001;
      if (mode === "error") throw Error("private_body");
      return proof();
    },
  };
  const source = createR2ResourcePolicySource(env, {
    metadata,
    now: () => clock,
  });
  assert.equal((await source.collect({ operationId })).verified, true);
  mode = "late";
  await assert.rejects(() => source.collect({ operationId }));
  clock = at;
  mode = "off";
  await assert.rejects(() => source.collect({ operationId }));
  env.CAPTURE_ENABLED = "true";
  mode = "error";
  await assert.rejects(
    () => source.collect({ operationId }),
    (e) => !e.message.includes("private_body"),
  );
});
