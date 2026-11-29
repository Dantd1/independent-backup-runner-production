import test from "node:test";
import assert from "node:assert/strict";
import { sharedLeaseDeadline } from "../shared-lease.mjs";
import { runSharedB2Operation } from "../shared-b2-operation.mjs";
import { runSharedReadOperation } from "../shared-consumption.mjs";

const start = Date.parse("2026-11-28T19:00:00Z");
const request = {
  participant: "recovery",
  operationId: "synthetic-skew",
  accountReference: "synthetic",
  maxRequests: 2,
  maxDownloadBytes: 1024,
  maxUploadBytes: 0,
  leaseMs: 25 * 60000,
};
const grant = (offset = 0) => ({
  ...request,
  issuedAt: start + offset,
  expiresAt: start + offset + request.leaseMs,
});

test("server clock ahead by milliseconds reproduces the old rejection without extending the new local lease", () => {
  const remote = grant(500);
  assert(remote.expiresAt - start > 25 * 60000);
  assert.equal(
    sharedLeaseDeadline(request, remote, start, start + 50),
    start + request.leaseMs,
  );
  assert.equal(
    sharedLeaseDeadline(request, grant(-30000), start, start + 50),
    start + request.leaseMs,
  );
});

test("both shared transports accept clock skew but still fence every request on live server state", async () => {
  for (const runner of [runSharedB2Operation, runSharedReadOperation]) {
    for (const offset of [-30000, 500, 30000]) {
      let live = true, closed = false, calls = 0;
      const result = await runner(request, {
        now: () => start,
        authority: {
          reserve: () => ({ execute: true, grant: grant(offset) }),
          assertLive: () => ({ live }),
          close: () => {
            closed = true;
            return { closed };
          },
        },
        allowRequest: () => true,
        fetcher: () => {
          calls++;
          return new Response("ok");
        },
        work: async (transport) => {
          const fetcher = transport.fetcher ?? transport.request;
          await fetcher("https://api005.backblazeb2.com/synthetic");
          live = false;
          await assert.rejects(
            fetcher("https://api005.backblazeb2.com/synthetic"),
          );
          live = true;
        },
      });
      assert.equal(result.executed, true);
      assert.equal(calls, 1);
      assert.equal(closed, true);
    }
  }
});

test("duration above requested limit, missing protocol field, exhausted roundtrip and changed limits fail closed", () => {
  for (
    const invalid of [
      { ...grant(), expiresAt: start + request.leaseMs + 1 },
      { ...grant(), issuedAt: undefined },
      { ...grant(), maxUploadBytes: 1 },
    ]
  ) assert.throws(() => sharedLeaseDeadline(request, invalid, start, start));
  assert.throws(() =>
    sharedLeaseDeadline(request, grant(), start, start + request.leaseMs)
  );
  assert.throws(() => sharedLeaseDeadline(request, grant(), start, start - 1));
  // A server month-boundary grant can be shorter, never longer.
  assert.equal(
    sharedLeaseDeadline(
      request,
      { ...grant(), expiresAt: start + 1000 },
      start,
      start + 50,
    ),
    start + 1000,
  );
});
