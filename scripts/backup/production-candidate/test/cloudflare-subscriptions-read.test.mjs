// Async fixtures retain metered transport promise boundaries.
// deno-lint-ignore-file require-await
import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readCloudflareSubscriptions } from "../cloudflare-subscriptions-read.mjs";
import { CAPACITY_ACCOUNT } from "../cloudflare-capacity-reader.mjs";

function setup(mode) {
  const at = Date.parse("2026-11-30T15:00:00Z"),
    expiresAt = "2027-01-01T00:00:00Z";
  let requests = 0, closed = false;
  const reader = {
    key: Buffer.from("synthetic-token-not-real".repeat(2)),
    issuerId: "a".repeat(32),
    accountId: CAPACITY_ACCOUNT,
    expiresAt,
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
  const fetcher = async (url, options) => {
    requests++;
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "manual");
    if (mode === "http") {
      return Response.json({
        success: false,
        errors: [{ code: 10000, message: "private response" }],
      }, { status: 403 });
    }
    if (mode === "json") return new Response("private response");
    if (url.endsWith("/verify")) {
      return Response.json({
        success: true,
        result: {
          id: mode === "identity" ? "b".repeat(32) : reader.issuerId,
          status: "active",
          expires_on: expiresAt,
        },
      });
    }
    const item = {
      id: "c".repeat(32),
      rate_plan: { id: "synthetic_workers_plan" },
      state: "Paid",
      frequency: "monthly",
      current_period_start: "2026-11-22T00:00:00Z",
      current_period_end: mode === "dates"
        ? "2026-11-01T00:00:00Z"
        : "2026-12-22T00:00:00Z",
    };
    if (mode === "optional") {
      delete item.current_period_start;
      delete item.frequency;
    }
    return Response.json({
      success: true,
      result: mode === "empty"
        ? []
        : mode === "duplicate"
        ? [item, item]
        : [item],
      result_info: {
        total_count: mode === "pagination"
          ? 20
          : mode === "duplicate"
          ? 2
          : mode === "empty"
          ? 0
          : 1,
        total_pages: mode === "pagination" ? 2 : 1,
      },
    });
  };
  return {
    reader,
    options: {
      authority,
      accountReference: "syntheticaccount",
      operationId: "subscriptions-test",
      fetcher,
      now: () => at,
    },
    requests: () => requests,
    closed: () => closed,
  };
}
test("subscription reader only verifies identity and selects metadata without admission", async () => {
  const f = setup();
  try {
    const r = await readCloudflareSubscriptions(f.reader, f.options);
    assert.equal(r.executed, true);
    assert.equal(r.value.subscriptions.length, 1);
    assert.equal(r.value.policyAdmitted, false);
    assert.equal(f.requests(), 2);
    assert.equal(f.closed(), true);
    assert(!JSON.stringify(r).includes(f.reader.key.toString()));
  } finally {
    f.reader.key.fill(0);
  }
});
for (
  const mode of ["http", "json", "identity", "pagination", "duplicate"]
) {
  test(
    "subscription diagnostic refuses " + mode + " safely and closes lease",
    async () => {
      const f = setup(mode);
      try {
        let error;
        try {
          await readCloudflareSubscriptions(f.reader, f.options);
        } catch (e) {
          error = e;
        }
        assert(error);
        assert(!error.message.includes("private response"));
        assert.equal(f.closed(), true);
        assert(f.requests() <= 2);
        if (mode === "http") {
          assert.equal(error.httpDiagnostic.status, 403);
          assert.equal(error.httpDiagnostic.operation, "other_request");
        }
      } finally {
        f.reader.key.fill(0);
      }
    },
  );
}
test("optional or inconsistent fields remain diagnostic without admitting policy", async () => {
  for (const mode of ["dates", "optional"]) {
    const f = setup(mode);
    try {
      const r = await readCloudflareSubscriptions(f.reader, f.options);
      assert.equal(r.value.metadataComplete, false);
      assert.equal(r.value.policyAdmitted, false);
      assert.equal(f.closed(), true);
      if (mode === "optional") {
        assert.equal(r.value.subscriptions[0].frequency, null);
      }
    } finally {
      f.reader.key.fill(0);
    }
  }
});
