// Async provider/storage fixtures retain production promise boundaries.
// deno-lint-ignore-file require-await
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createGitHubCapacitySource,
  REVIEWED_BACKUP_WORKFLOWS,
} from "../github-capacity-source.mjs";
import { createSharedConsumptionAuthority } from "../shared-consumption.mjs";
import { validationEnv } from "./capacity-validation-env.mjs";

function setup(mode, config = {}) {
  const at = Date.parse("2026-11-30T15:00:00Z"), data = new Map(), calls = [];
  let tail = Promise.resolve();
  const view = (m) => ({
    get: async (k) => structuredClone(m.get(k)),
    put: async (k, v) => m.set(k, structuredClone(v)),
    delete: async (k) => m.delete(k),
  });
  const storage = {
    ...view(data),
    transaction(fn) {
      const p = tail.then(async () => {
        const copy = new Map(structuredClone([...data]));
        const result = await fn(view(copy));
        data.clear();
        for (const x of copy) data.set(...x);
        return result;
      });
      tail = p.catch(() => {});
      return p;
    },
  };
  data.set("monthly-backup-budget/2026-11", {
    version: 2,
    month: "2026-11",
    observedSpendUpperMicroUSD: 1000000,
    reservedMicroUSD: 1000,
    reservationCount: 1,
  });
  data.set("monthly-backup-admission/2026-11", {
    version: 1,
    month: "2026-11",
    validUntilUTC: "2026-12-01T00:00:00Z",
  });
  const env = {
    BILLING_ACCOUNT_REFERENCE: "syntheticaccount",
    GITHUB_CAPACITY_COLLECTION_ENABLED: "true",
    AUTOMATIC_CAPACITY_RENEWAL_ENABLED: "true",
    CAPTURE_ENABLED: "true",
    AUTOMATIC_DISPATCH_ENABLED: "true",
    ...(config.auth
      ? {
        GITHUB_CAPACITY_AUTH_MODE: "existing-dispatch-token-v1",
        BACKUP_REPOSITORY: "Dantd1/independent-backup-runner-production",
        GITHUB_DISPATCH_TOKEN: "github_pat_synthetic_not_a_real_secret_123456",
        GITHUB_DISPATCH_EXPIRES_AT: new Date(at + 86400000).toISOString(),
      }
      : {}),
  };
  const authority = createSharedConsumptionAuthority(storage, {
    accountReference: env.BILLING_ACCOUNT_REFERENCE,
    requireMonthlyAdmission: true,
    now: () => at,
  });
  const source = createGitHubCapacitySource(env, {
    authority,
    now: () => at,
    fetcher: async (url, options) => {
      calls.push(url);
      assert.equal(options.method, "GET");
      assert.equal(
        options.headers.Authorization,
        config.auth ? "Bearer " + env.GITHUB_DISPATCH_TOKEN : undefined,
      );
      assert.equal(options.redirect, "manual");
      if (
        mode === "http" && (!config.failAt || calls.length === config.failAt)
      ) {
        return new Response("private provider body", {
          status: config.status ?? 403,
          headers: config.headers,
        });
      }
      if (mode === "json") {
        return new Response("private provider body", { status: 200 });
      }
      if (mode === "redirect") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://example.invalid" },
        });
      }
      const approved = REVIEWED_BACKUP_WORKFLOWS.find((r) =>
        url.startsWith("https://api.github.com/repos/" + r.repository) &&
        !url.includes(r.repository + "-")
      );
      assert(approved);
      if (!url.includes("/contents/")) {
        return Response.json({
          full_name: mode === "identity"
            ? "other/repository"
            : approved.repository,
          private: mode === "private",
          visibility: mode === "private" ? "private" : "public",
          archived: mode === "archived",
          disabled: false,
          default_branch: mode === "branch" ? "main" : "automation",
        });
      }
      const files = Object.entries(approved.files).map(([name, sha]) => ({
        name,
        sha,
        path: ".github/workflows/" + name,
        type: "file",
        size: 1000,
      }));
      if (mode === "changed") files[0].sha = "a".repeat(40);
      if (mode === "extra") {
        files.push({
          name: "unreviewed.yml",
          sha: "b".repeat(40),
          path: ".github/workflows/unreviewed.yml",
          type: "file",
          size: 1,
        });
      }
      if (mode === "missing") files.pop();
      if (mode === "symlink") files[0].type = "symlink";
      if (mode === "duplicate") files.push(files[0]);
      return Response.json(files);
    },
  });
  return { source, env, data, calls };
}

test("explicit authenticated mode uses the existing token for exactly four approved GETs", async () => {
  const f = setup(undefined, { auth: true });
  const r = await f.source.collect({
    operationId: "capacity-auto-1996143-github",
  });
  assert.equal(r.authenticationUsed, true);
  assert.equal(f.calls.length, 4);
  assert(!JSON.stringify(r).includes(f.env.GITHUB_DISPATCH_TOKEN));
});
for (
  const kind of ["missing", "expired", "invalid_mode", "wrong_repo", "newline"]
) {
  test(
    "authenticated mode refuses " + kind + " before any reserve or network",
    async () => {
      const f = setup(undefined, { auth: true });
      if (kind === "missing") delete f.env.GITHUB_DISPATCH_TOKEN;
      if (kind === "expired") {
        f.env.GITHUB_DISPATCH_EXPIRES_AT = "2026-11-29T00:00:00Z";
      }
      if (kind === "invalid_mode") f.env.GITHUB_CAPACITY_AUTH_MODE = "fallback";
      if (kind === "wrong_repo") f.env.BACKUP_REPOSITORY = "other/repo";
      if (kind === "newline") f.env.GITHUB_DISPATCH_TOKEN += "\r\nInjected: x";
      assert.equal(f.source.supported, false);
      const before = structuredClone([...f.data]);
      await assert.rejects(
        f.source.collect({ operationId: "capacity-auto-1996143-github" }),
      );
      assert.equal(f.calls.length, 0);
      assert.deepEqual([...f.data], before);
    },
  );
}
for (const failAt of [1, 2, 3, 4]) {
  test(
    "403 at ordinal " + failAt +
      " retains sanitized metadata, closes lease and never retries anonymously",
    async () => {
      const f = setup("http", {
        auth: true,
        failAt,
        headers: {
          "x-ratelimit-limit": "5000",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": "1796529900",
          "retry-after": "60",
          "set-cookie": "must_not_appear",
          "location": "https://unsafe.invalid/must_not_appear",
        },
      });
      await assert.rejects(
        f.source.collect({ operationId: "capacity-auto-1996143-github" }),
        (e) => {
          assert.equal(e.safeCode, "http_response_rejected");
          assert.equal(e.githubDiagnostic.ordinal, failAt);
          assert.equal(
            e.githubDiagnostic.environment,
            failAt <= 2 ? "staging" : "production",
          );
          assert.equal(
            e.githubDiagnostic.endpoint,
            failAt % 2 ? "repository" : "workflow_directory",
          );
          assert.equal(e.githubDiagnostic.classification, "primary_rate_limit");
          assert.equal(e.githubDiagnostic.rateLimitRemaining, 0);
          assert(!JSON.stringify(e).includes("private provider body"));
          assert(!JSON.stringify(e).includes("must_not_appear"));
          assert(!JSON.stringify(e).includes(f.env.GITHUB_DISPATCH_TOKEN));
          return true;
        },
      );
      assert.equal(f.calls.length, failAt);
      assert.equal(
        f.data.get("shared-consumer/capacity-auto-1996143-github").closed,
        true,
      );
      await assert.rejects(
        f.source.collect({ operationId: "capacity-auto-1996143-github" }),
      );
      assert.equal(f.calls.length, failAt);
    },
  );
}
test("public GitHub policy uses four GETs, no credentials and the shared reservation", async () => {
  const f = setup();
  const result = await f.source.collect({
    operationId: "capacity-auto-12345-github",
  });
  assert.equal(result.verified, true);
  assert.equal(result.github.repositories.length, 2);
  assert.equal(result.authenticationUsed, false);
  assert.equal(f.calls.length, 4);
  assert.equal(result.usage.requests, 4);
  assert.equal(
    f.data.get("monthly-backup-budget/2026-11").reservedMicroUSD,
    1102,
  );
  await assert.rejects(
    f.source.collect({ operationId: "capacity-auto-12345-github" }),
  );
  assert.equal(f.calls.length, 4);
});

test("capacity-only validation reads public workflows without opening capture", async () => {
  const f = setup(),
    id = validationEnv(f.env, Date.parse("2026-11-30T15:00:00Z"));
  const r = await f.source.collect({ operationId: id + "-github" });
  assert.equal(r.verified, true);
  assert.equal(f.calls.length, 4);
  assert.equal(f.env.CAPTURE_ENABLED, "false");
  assert.equal(f.env.AUTOMATIC_DISPATCH_ENABLED, "false");
  await assert.rejects(
    f.source.collect({ operationId: "capacity-auto-1-github" }),
  );
  assert.equal(f.calls.length, 4);
});
for (
  const mode of [
    "identity",
    "private",
    "archived",
    "branch",
    "changed",
    "extra",
    "missing",
    "symlink",
    "duplicate",
    "http",
    "json",
    "redirect",
  ]
) {
  test(
    "GitHub source fails closed for " + mode + " and preserves reservation",
    async () => {
      const f = setup(mode);
      let error;
      try {
        await f.source.collect({ operationId: "capacity-auto-12345-github" });
      } catch (e) {
        error = e;
      }
      assert(error);
      assert(!error.message.includes("private provider body"));
      assert(f.calls.length <= 4);
      assert.equal(
        f.data.get("monthly-backup-budget/2026-11").reservedMicroUSD,
        1102,
      );
    },
  );
}
for (
  const key of [
    "GITHUB_CAPACITY_COLLECTION_ENABLED",
    "AUTOMATIC_CAPACITY_RENEWAL_ENABLED",
    "CAPTURE_ENABLED",
    "AUTOMATIC_DISPATCH_ENABLED",
  ]
) {
  test(
    "GitHub source requires " + key + " before network/reservation",
    async () => {
      const f = setup();
      f.env[key] = "false";
      await assert.rejects(
        f.source.collect({ operationId: "capacity-auto-12345-github" }),
      );
      assert.equal(f.calls.length, 0);
      assert.equal(
        f.data.get("monthly-backup-budget/2026-11").reservedMicroUSD,
        1000,
      );
    },
  );
}
test("GitHub source cannot accept arbitrary operation or continue without monthly admission", async () => {
  const f = setup();
  await assert.rejects(f.source.collect({ operationId: "another-operation" }));
  assert.equal(f.calls.length, 0);
  f.data.delete("monthly-backup-admission/2026-11");
  await assert.rejects(
    f.source.collect({ operationId: "capacity-auto-12345-github" }),
  );
  assert.equal(f.calls.length, 0);
});
