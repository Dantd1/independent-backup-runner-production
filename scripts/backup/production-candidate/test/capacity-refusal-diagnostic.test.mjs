// Async storage mocks preserve the production promise boundary.
// deno-lint-ignore-file require-await
import { test } from "node:test";
import assert from "node:assert/strict";
import { readCapacityRefusalDiagnostic } from "../capacity-refusal-diagnostic.mjs";
const at = Date.parse("2026-12-06T04:00:00Z");
test("current block, later refusal and active source remain distinct and read only", async () => {
  const id = "capacity-auto-1996143";
  const data = new Map([
    ["capacity/blocked", {
      code: "http_response_rejected",
      operationId: id,
      at: at - 1000,
      sourceDiagnostic: {
        source: "github",
        httpStatus: 403,
        body: "must_not_appear",
      },
      token: "must_not_appear",
    }],
    ["automatic-renewal/last-refusal", {
      code: "automatic_capacity_renewal_requires_reconciliation",
      at,
    }],
    ["automatic-renewal/active", id],
    ["automatic-renewal/operation/" + id, {
      phase: "failed",
      code: "http_response_rejected",
      at: at - 1000,
      source: "github",
      credentials: "must_not_appear",
    }],
  ]);
  const before = structuredClone([...data]);
  const result = await readCapacityRefusalDiagnostic(
    { get: async (k) => data.get(k) },
    null,
    at,
  );
  assert.equal(result.block.operationId, id);
  assert.equal(result.block.source, "github");
  assert.equal(result.block.httpStatus, 403);
  assert.equal(
    result.lastRefusal.code,
    "automatic_capacity_renewal_requires_reconciliation",
  );
  assert.equal(result.activeRenewal.phase, "failed");
  assert.equal(result.validationCode, null);
  assert.equal(result.stateChanged, false);
  assert.deepEqual([...data], before);
  assert(!JSON.stringify(result).includes("must_not_appear"));
});
test("missing or expired capacity is distinguished from a stored refusal", async () => {
  const r = await readCapacityRefusalDiagnostic(
    { get: async () => undefined },
    "capacity_inventory_sources_expired",
    at,
  );
  assert.equal(r.validationCode, "capacity_inventory_sources_expired");
  assert.equal(r.block.present, false);
  assert.equal(r.activeRenewal.present, false);
});
test("GitHub safe rate metadata survives current-block readback without copying raw fields", async () => {
  const data = new Map([["capacity/blocked", {
    code: "http_response_rejected",
    at,
    sourceDiagnostic: {
      source: "github",
      httpStatus: 403,
      github: {
        environment: "production",
        endpoint: "workflow_directory",
        ordinal: 4,
        authenticated: true,
        httpStatus: 403,
        rateLimitRemaining: 0,
        token: "must_not_appear",
      },
    },
  }]]);
  const r = await readCapacityRefusalDiagnostic(
    { get: async (k) => data.get(k) },
    null,
    at,
  );
  assert.equal(r.block.github.classification, "primary_rate_limit");
  assert.equal(r.block.github.ordinal, 4);
  assert(!JSON.stringify(r).includes("must_not_appear"));
});
test("malformed metadata is suppressed and cannot select arbitrary storage", async () => {
  const keys = [];
  const r = await readCapacityRefusalDiagnostic(
    {
      get: async (k) => {
        keys.push(k);
        return k.endsWith("active") ? "arbitrary-secret" : {
          code: "unsafe value",
          at: at + 1,
          operationId: "arbitrary-secret",
          sourceDiagnostic: {
            source: "unsafe",
            httpStatus: 999,
            body: "must_not_appear",
          },
        };
      },
    },
    "unsafe value",
    at,
  );
  assert.equal(keys.length, 4);
  assert.equal(r.block.code, "unrecognized");
  assert.equal(r.block.operationId, null);
  assert.equal(r.block.atUTC, null);
  assert.equal(r.block.httpStatus, null);
  assert.equal(r.validationCode, "unrecognized");
  assert(!JSON.stringify(r).includes("arbitrary-secret"));
});
