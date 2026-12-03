import assert from "node:assert/strict";
import { test } from "node:test";
import {
  validateDispatchIssuerReview,
  verifyDispatchTokenReadiness,
} from "../dispatch-token-readiness.mjs";

const at = Date.parse("2026-11-29T13:00:00Z");
const review = () => ({
  issuer: "github_fine_grained",
  owner: "Dantd1",
  issuerId: "12345",
  observedAt: new Date(at).toISOString(),
  expiresAt: "2027-02-26T00:00:00Z",
  repositories: ["Dantd1/independent-backup-runner-production"],
  permissions: { actions: "write", metadata: "read" },
  accountPermissionsEmpty: true,
  organizationPermissionsEmpty: true,
});
const token = "github_pat_SYNTHETIC_ONLY_DO_NOT_USE_123456";
const workflow = {
  id: 11,
  path: ".github/workflows/production-recurring.yml",
  state: "active",
};
const input = () => ({ token, issuerReview: review() });

test("authenticated read evidence stays distinct from scope, recovery and install", async () => {
  const calls = [];
  const result = await verifyDispatchTokenReadiness(input(), {
    now: () => at,
    fetcher: (url, options) => {
      calls.push(url);
      assert.equal(options.method, "GET");
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.Authorization, "Bearer " + token);
      assert(!url.includes(token));
      return Response.json(
        calls.length === 1 ? { login: "Dantd1" } : workflow,
        {
          headers: {
            "GitHub-Authentication-Token-Expiration": "2027-02-25T23:00:00Z",
          },
        },
      );
    },
  });
  assert.deepEqual(calls, [
    "https://api.github.com/user",
    "https://api.github.com/repos/Dantd1/independent-backup-runner-production/actions/workflows/production-recurring.yml",
  ]);
  assert.equal(result.operationalExpiresAt, "2027-02-25T23:00:00.000Z");
  assert.equal(result.workflowDispatched, false);
  assert.equal(result.installationVerified, false);
  assert.equal(result.independentRecoveryVerified, false);
  assert(!JSON.stringify(result).includes(token));
});

test("public workflow reads cannot replace missing or broadened issuer review", async () => {
  const changes = [
    { permissions: { actions: "read", metadata: "read" } },
    { permissions: { actions: "write", metadata: "read", contents: "read" } },
    { repositories: ["Dantd1/independent-backup-runner"] },
    { repositories: [...review().repositories, "Dantd1/xfinder"] },
    { accountPermissionsEmpty: false },
    { organizationPermissionsEmpty: false },
    { observedAt: new Date(at - 1800001).toISOString() },
    { observedAt: new Date(at + 1).toISOString() },
    { expiresAt: new Date(at + 90 * 86400000 + 1).toISOString() },
    { expiresAt: new Date(at).toISOString() },
    { issuer: "github_classic" },
  ];
  let calls = 0;
  for (const change of changes) {
    await assert.rejects(
      verifyDispatchTokenReadiness({
        token,
        issuerReview: { ...review(), ...change },
      }, {
        now: () => at,
        fetcher: () => {
          calls++;
        },
      }),
      /dispatch_issuer_review_required/,
    );
  }
  assert.equal(calls, 0);
  assert.throws(() => validateDispatchIssuerReview(undefined, at));
});

for (
  const mode of [
    "http",
    "transport",
    "oversize",
    "wrong_account",
    "workflow",
    "expiry",
  ]
) {
  test("readiness rejects safely without dispatch: " + mode, async () => {
    let calls = 0;
    await assert.rejects(
      verifyDispatchTokenReadiness(input(), {
        now: () => at,
        fetcher: (_, options) => {
          calls++;
          assert.equal(options.method, "GET");
          if (mode === "transport") throw Error(token);
          if (mode === "http") return new Response(token, { status: 403 });
          if (mode === "oversize") return new Response(token.repeat(1000));
          return Response.json(
            calls === 1
              ? { login: mode === "wrong_account" ? "someone" : "Dantd1" }
              : {
                ...workflow,
                state: mode === "workflow" ? "disabled_manually" : "active",
              },
            {
              headers: mode === "expiry"
                ? {
                  "GitHub-Authentication-Token-Expiration":
                    "2028-01-01T00:00:00Z",
                }
                : {},
            },
          );
        },
      }),
      (error) => {
        assert(!error.message.includes(token));
        assert(!JSON.stringify(error).includes(token));
        return true;
      },
    );
    assert(calls <= 2);
  });
}

test("missing issuer expiry header does not invent a provider expiration", async () => {
  let calls = 0;
  const result = await verifyDispatchTokenReadiness(input(), {
    now: () => at,
    fetcher: () =>
      Response.json(++calls === 1 ? { login: "Dantd1" } : workflow),
  });
  assert.equal(result.providerExpiryHeaderPresent, false);
  assert.equal(result.operationalExpiresAt, "2027-02-26T00:00:00.000Z");
});
