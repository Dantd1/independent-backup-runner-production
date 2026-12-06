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

function setup(mode) {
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
      assert.equal(options.headers.Authorization, undefined);
      assert.equal(options.redirect, "manual");
      if (mode === "http") {
        return new Response("private provider body", { status: 403 });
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
