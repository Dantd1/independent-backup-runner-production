import { test } from "node:test";
import assert from "node:assert/strict";
import { createCoordinatorClient } from "../coordinator-client.mjs";
import { boundedHttp } from "../http.mjs";
import { createLeaseAuthorizer } from "../lease-authorizer.mjs";

for (const status of [301, 302, 303, 307, 308]) {
  test(`exporter lease query refuses ${status} without following`, async () => {
    let calls = 0;
    const allow = createLeaseAuthorizer(
      { observed: { leaseAuthorityOrigin: "https://authority.invalid" } },
      {
        BACKUP_LEASE_AUTHORITY_URL: "https://authority.invalid",
        BACKUP_EXPORT_HMAC_HEX: "s".repeat(64),
      },
      "sites",
      {
        fetcher: (_url, init) => {
          calls++;
          assert.equal(init.redirect, "manual");
          return new Response("no", {
            status,
            headers: { location: "https://untrusted.invalid" },
          });
        },
      },
    );
    assert.equal(
      await allow({
        request: new Request("https://source.invalid", {
          headers: { "x-backup-operation-id": "synthetic-lease" },
        }),
      }),
      false,
    );
    assert.equal(calls, 1);
  });
  test(`signed coordinator rejects ${status} before parsing or following`, async () => {
    let calls = 0, cancelled = false;
    const client = createCoordinatorClient({
      url: "https://authority.invalid",
      key: Buffer.alloc(32, 1),
      fetcher: (_url, init) => {
        calls++;
        assert.equal(init.redirect, "manual");
        return new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
          {
            status,
            headers: { location: "https://untrusted.invalid/private-token" },
          },
        );
      },
    });
    try {
      await assert.rejects(client.call("/monitor-state"), (e) => {
        assert.equal(e.safeCode, "coordinator_redirect_rejected");
        assert.equal(e.remoteStatus, status);
        assert(!JSON.stringify(e).includes("private-token"));
        return true;
      });
      assert.equal(calls, 1);
      assert(cancelled);
    } finally {
      client.close();
    }
  });
  test(`bounded provider rejects ${status} without following or counting its body`, async () => {
    let calls = 0, cancelled = false;
    const http = boundedHttp({
      maxRequests: 1,
      maxBytes: 64,
      fetcher: (_url, init) => {
        calls++;
        assert.equal(init.redirect, "manual");
        return new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
          {
            status,
            headers: { location: "https://untrusted.invalid/private-token" },
          },
        );
      },
    });
    try {
      await assert.rejects(
        http.request(
          "https://api.backblazeb2.com/b2api/v4/b2_authorize_account",
        ),
        (e) => {
          assert.equal(e.safeCode, "http_response_rejected");
          assert.equal(e.httpDiagnostic.status, status);
          assert(!JSON.stringify(e).includes("private-token"));
          return true;
        },
      );
      assert.equal(calls, 1);
      assert(cancelled);
      assert.deepEqual(http.usage(), { requests: 1, bytes: 0 });
    } finally {
      http.close();
    }
  });
}
