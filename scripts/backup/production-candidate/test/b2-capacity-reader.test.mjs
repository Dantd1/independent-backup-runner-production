import assert from "node:assert/strict";
import { test } from "node:test";
import { Buffer } from "node:buffer";
import {
  collectB2AccountCapacity,
  runBudgetedB2CapacityReader,
} from "../b2-capacity-reader.mjs";

const at = Date.now();
function fixture(mode) {
  const input = {
    accountReference: "syntheticaccount",
    keyId: "syntheticid",
    key: Buffer.from("synthetic-only-key-not-real"),
    expiresAt: new Date(at + 80 * 86400000).toISOString(),
    expectedBuckets: [{ id: "prod", name: "synthetic-production" }, {
      id: "stg",
      name: "synthetic-staging",
    }],
  };
  const calls = [];
  const fetcher = (url, options) => {
    calls.push({ url, method: options.method, body: options.body });
    const operation = new URL(url).pathname.split("/").at(-1);
    assert(
      [
        "b2_authorize_account",
        "b2_list_buckets",
        "b2_list_file_versions",
        "b2_list_unfinished_large_files",
      ].includes(operation),
    );
    assert.equal(options.redirect, "manual");
    if (mode === "transport") throw Error(input.key.toString());
    if (mode === "json") return new Response(input.key.toString());
    if (mode === "redirect") {
      return new Response(input.key.toString(), {
        status: 302,
        headers: { location: "https://example.invalid/" },
      });
    }
    if (operation === "b2_authorize_account") {
      const allowed = {
        capabilities: ["listFiles", "listBuckets"],
        buckets: null,
        namePrefix: null,
      };
      if (mode === "scope") allowed.capabilities.push("readFiles");
      if (mode === "write") allowed.capabilities.push("writeFiles");
      if (mode === "restricted") {
        allowed.buckets = [{ id: "prod", name: "synthetic-production" }];
      }
      if (mode === "prefix") allowed.namePrefix = "production/";
      return Response.json({
        accountId: mode === "account" ? "another" : input.accountReference,
        authorizationToken: "synthetic-session-only",
        applicationKeyExpirationTimestamp: mode === "master"
          ? null
          : Date.parse(input.expiresAt),
        apiInfo: {
          storageApi: {
            apiUrl: mode === "endpoint"
              ? "https://api001.backblazeb2.com.example.invalid"
              : "https://api001.backblazeb2.com",
            allowed,
          },
        },
      });
    }
    if (operation === "b2_list_buckets") {
      const buckets = input.expectedBuckets.map((b) => ({
        bucketId: b.id,
        bucketName: b.name,
        bucketType: "allPrivate",
      }));
      if (mode === "foreign_bucket") {
        buckets.push({
          bucketId: "foreign",
          bucketName: "foreign",
          bucketType: "allPrivate",
        });
      }
      return Response.json({ buckets });
    }
    const body = JSON.parse(options.body);
    if (operation === "b2_list_unfinished_large_files") {
      return Response.json({
        files: mode === "unfinished" ? [{ fileId: "partially-uploaded" }] : [],
      });
    }
    if (body.bucketId === "stg") {
      return Response.json({
        files: [{
          fileId: "stg1",
          fileName: "one-staging-file",
          action: "upload",
          contentLength: mode === "overflow" ? Number.MAX_SAFE_INTEGER : 7,
        }],
      });
    }
    if (body.startFileName) {
      return Response.json({
        files: [{
          fileId: mode === "duplicate" ? "hide" : "old",
          fileName: "hidden-file",
          action: "upload",
          contentLength: 10,
        }],
      });
    }
    return Response.json({
      files: [{
        fileId: "hide",
        fileName: "hidden-file",
        action: "hide",
        contentLength: 0,
      }, {
        fileId: "new",
        fileName: "current-file",
        action: mode === "start" ? "start" : "upload",
        contentLength: 3,
      }],
      nextFileName: "hidden-file",
      nextFileId: "old",
    });
  };
  return { input, fetcher, calls };
}

test("global metadata includes hidden versions, pins account/buckets, omits file names and content", async () => {
  const f = fixture();
  const r = await collectB2AccountCapacity(f.input, {
    fetcher: f.fetcher,
    now: () => at,
  });
  assert.equal(r.inventoryComplete, true);
  assert.equal(r.fileBodiesRead, false);
  assert.equal(r.totalStoredBytes, 20);
  assert.equal(r.buckets[0].allVersionBytes, 13);
  assert.equal(r.buckets[0].currentBytes, 3);
  assert.equal(r.buckets[0].historicalUploadBytes, 10);
  assert.equal(r.buckets[0].currentFiles, 1);
  assert.equal(r.buckets[0].hideMarkers, 1);
  assert(!JSON.stringify(r).includes("hidden-file"));
  assert(!JSON.stringify(r).includes("synthetic-session-only"));
  assert.equal(f.calls.length, 7);
});

test("recovered reader authentication does not repeat the inventory", async () => {
  const f = fixture();
  const result = await collectB2AccountCapacity(f.input, {
    fetcher: f.fetcher,
    now: () => at,
    identityOnly: true,
  });
  assert.equal(result.identityVerified, true);
  assert.equal(result.inventoryComplete, false);
  assert.equal(f.calls.length, 1);
  assert.equal(result.issuerId, f.input.keyId);
});

for (
  const mode of [
    "scope",
    "write",
    "restricted",
    "prefix",
    "account",
    "master",
    "endpoint",
    "foreign_bucket",
    "unfinished",
    "start",
    "duplicate",
    "overflow",
    "transport",
    "json",
    "redirect",
  ]
) {
  test(
    "rejects uncertain inventory or access without leaking: " + mode,
    async () => {
      const f = fixture(mode);
      await assert.rejects(
        collectB2AccountCapacity(f.input, {
          fetcher: f.fetcher,
          now: () => at,
        }),
        (error) => {
          assert(!error.message.includes(f.input.key.toString()));
          assert(!JSON.stringify(error).includes("synthetic-session-only"));
          return true;
        },
      );
      assert(
        !f.calls.some((c) =>
          c.url.includes("b2_list_parts") || c.url.includes("download")
        ),
      );
      if (
        [
          "scope",
          "write",
          "restricted",
          "prefix",
          "account",
          "master",
          "endpoint",
        ].includes(mode)
      ) assert.equal(f.calls.length, 1);
    },
  );
}

test("budget denial prevents all B2 calls; success and failure close their lease", async () => {
  for (const mode of ["denied", undefined, "unfinished"]) {
    const f = fixture(mode);
    let closed = 0;
    const authority = {
      reserve: (input) =>
        mode === "denied"
          ? { execute: false, status: "blocked_before_ceiling" }
          : {
            execute: true,
            grant: {
              ...input,
              maxUploadBytes: input.maxUploadBytes ?? 0,
              issuedAt: at,
              expiresAt: at + 600000,
            },
          },
      assertLive: () => ({ live: true }),
      close: () => {
        closed++;
        return { closed: true };
      },
    };
    const action = runBudgetedB2CapacityReader(f.input, {
      authority,
      operationId: "synthetic-capacity",
      fetcher: f.fetcher,
      now: () => at,
    });
    if (mode === "unfinished") await assert.rejects(action);
    else {
      const result = await action;
      assert.equal(result.executed, mode !== "denied");
      if (mode === "denied") assert.equal(f.calls.length, 0);
    }
    assert.equal(closed, mode === "denied" ? 0 : 1);
  }
});
