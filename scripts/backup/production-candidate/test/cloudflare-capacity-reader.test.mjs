import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CAPACITY_ACCOUNT,
  normalizeCloudflareCapacityToken,
  verifyCloudflareCapacityReader,
} from "../cloudflare-capacity-reader.mjs";

test("capacity token accepts only the value, trimming outer whitespace", () => {
  const token = "synthetic-token".repeat(4);
  assert.equal(
    normalizeCloudflareCapacityToken(" \r\n" + token + "\r\n "),
    token,
  );
  for (
    const value of [
      undefined,
      {},
      "",
      "x".repeat(513),
      'curl --header "Authorization: Bearer ' + token + '"',
      JSON.stringify({ token }),
      "Bearer " + token,
      "https://example.test/" + token,
      token + " internal-space",
      '"' + token + '"',
    ]
  ) {
    assert.throws(
      () => normalizeCloudflareCapacityToken(value),
      /capacity_reader_input_rejected/,
    );
  }
});

test("successful billing object proves access without inventing parsed metrics", async () => {
  const at = Date.now();
  const result = await verifyCloudflareCapacityReader(
    "synthetic-token".repeat(4),
    {
      now: () => at,
      fetcher: (url) => {
        if (url.endsWith("/verify")) {
          return Response.json({
            success: true,
            result: {
              id: "a".repeat(32),
              status: "active",
              expires_on: new Date(at + 86400000).toISOString(),
            },
          });
        }
        if (url.endsWith("/graphql")) {
          return Response.json({
            data: {
              viewer: {
                accounts: [{
                  accountTag: CAPACITY_ACCOUNT,
                  workersInvocationsAdaptive: [],
                }],
              },
            },
          });
        }
        if (url.endsWith("/workers/scripts")) {
          return new Response(null, {
            status: 403,
          });
        }
        return Response.json({ success: true, result: { data: [] } });
      },
    },
  );
  assert.equal(result.billingResultLayout, "object");
  assert.equal(result.billingMetricsParsed, false);
  assert.equal(result.allProviderCapacityReady, false);
});

test("metadata listing is recorded honestly and keeps installation scope gate pending", async () => {
  const at = Date.now();
  const result = await verifyCloudflareCapacityReader(
    "synthetic-token".repeat(4),
    {
      now: () => at,
      fetcher: (url) => {
        if (url.endsWith("/verify")) {
          return Response.json({
            success: true,
            result: {
              id: "a".repeat(32),
              status: "active",
              expires_on: new Date(at + 86400000).toISOString(),
            },
          });
        }
        if (url.endsWith("/graphql")) {
          return Response.json({
            data: {
              viewer: {
                accounts: [{
                  accountTag: CAPACITY_ACCOUNT,
                  workersInvocationsAdaptive: [],
                }],
              },
            },
          });
        }
        return Response.json({ success: true, result: [] });
      },
    },
  );
  assert.equal(result.workerScriptsReadDenied, false);
  assert.equal(result.workerMetadataListingAvailable, true);
  assert.equal(result.scopeReviewRequired, true);
  assert.equal(result.allProviderCapacityReady, false);
});

test("invalid input cannot reach the provider or expose its value", async () => {
  let calls = 0;
  await assert.rejects(
    verifyCloudflareCapacityReader("Bearer " + "synthetic-token".repeat(4), {
      fetcher: () => {
        calls++;
        throw Error("must_not_fetch");
      },
    }),
    /capacity_reader_input_rejected/,
  );
  assert.equal(calls, 0);
});

test("capacity reader only verifies fixed account usage and denies script access", async () => {
  const at = Date.parse("2026-11-29T08:00:00Z");
  const urls = [];
  const result = await verifyCloudflareCapacityReader(
    "synthetic-token".repeat(4),
    {
      now: () => at,
      fetcher: (url, req) => {
        urls.push(url);
        assert.equal(req.redirect, "manual");
        if (url.endsWith("/verify")) {
          return Response.json({
            success: true,
            result: {
              id: "a".repeat(32),
              status: "active",
              expires_on: new Date(at + 89 * 86400000).toISOString(),
            },
          });
        }
        if (url.endsWith("/graphql")) {
          const query = JSON.parse(req.body);
          assert.equal(query.variables.accountTag, CAPACITY_ACCOUNT);
          assert(!query.query.includes("mutation"));
          return Response.json({
            data: {
              viewer: {
                accounts: [{
                  accountTag: CAPACITY_ACCOUNT,
                  workersInvocationsAdaptive: [],
                }],
              },
            },
          });
        }
        if (url.endsWith("/workers/scripts")) {
          return new Response(null, {
            status: 403,
          });
        }
        return Response.json({ success: true, result: [] });
      },
    },
  );
  assert.equal(result.requests, 4);
  assert.equal(result.allProviderCapacityReady, false);
  assert(urls.every((u) => !/profile|invoices|subscriptions/.test(u)));
});

for (
  const reason of [
    "expired",
    "over90days",
    "missing_expiry",
    "inactive",
    "billing_denied",
    "analytics_error",
    "foreign_account",
    "scripts_allowed",
    "redirect",
  ]
) {
  test(
    "capacity reader refuses " + reason + " without returning token",
    async () => {
      const at = Date.now();
      await assert.rejects(
        verifyCloudflareCapacityReader("synthetic-token".repeat(4), {
          now: () => at,
          fetcher: (url) => {
            if (reason === "redirect") {
              return new Response(null, { status: 302 });
            }
            if (url.endsWith("/verify")) {
              return Response.json({
                success: true,
                result: {
                  id: "a".repeat(32),
                  status: reason === "inactive" ? "disabled" : "active",
                  expires_on: reason === "missing_expiry"
                    ? undefined
                    : new Date(
                      at + (reason === "expired"
                            ? -1
                            : reason === "over90days"
                            ? 91
                            : 89) * 86400000,
                    ).toISOString(),
                },
              });
            }
            if (url.endsWith("/graphql")) {
              return reason === "analytics_error"
                ? Response.json({ errors: [{ message: "suppressed" }] })
                : Response.json({
                  data: {
                    viewer: {
                      accounts: [{
                        accountTag: reason === "foreign_account"
                          ? "foreign"
                          : CAPACITY_ACCOUNT,
                        workersInvocationsAdaptive: [],
                      }],
                    },
                  },
                });
            }
            if (url.endsWith("/workers/scripts")) {
              return new Response(null, { status: 200 });
            }
            return reason === "billing_denied"
              ? new Response(null, { status: 403 })
              : Response.json({ success: true, result: [] });
          },
        }),
      );
    },
  );
}
