import { test } from "node:test";
import assert from "node:assert/strict";
import { allowB2CapacityInstallRequest as allow } from "../b2-capacity-install-policy.mjs";
import { runSharedB2Operation } from "../shared-b2-operation.mjs";
const context = {
  accountReference: "account",
  keyName: "reader",
  newKeyId: "new",
  fileId: "cipher-version",
  bucketIds: ["production", "staging"],
  objectName:
    "production/recovery/b2-capacity-reader-20261129-r2/b2-capacity-reader.age",
};
test("legacy host filter reproduces the exact shared transport rejection before download", async () => {
  for (const corrected of [false, true]) {
    const at = Date.now();
    let calls = 0, closed = 0;
    const request = {
      operationId: "synthetic-readback",
      accountReference: "account",
      participant: "vault",
      maxRequests: 1,
      maxDownloadBytes: 1024,
      maxUploadBytes: 0,
      leaseMs: 60000,
      otherCostUpperMicroUSD: 0,
      budget: {
        source: "account_ledger",
        monthUTC: new Date(at).toISOString().slice(0, 7),
      },
    };
    const authority = {
      reserve: (r) => ({
        execute: true,
        grant: { ...r, issuedAt: at, expiresAt: at + 60000 },
      }),
      assertLive: () => ({ live: true }),
      close: () => {
        closed++;
        return { closed: true };
      },
    };
    const action = runSharedB2Operation(request, {
      authority,
      allowRequest: (url, o) =>
        corrected
          ? allow(url, o, context)
          : /^api[0-9]+\.backblazeb2\.com$/.test(new URL(url).hostname),
      fetcher: () => {
        calls++;
        return new Response("synthetic cipher");
      },
      work: async ({ fetcher }) => {
        const response = await fetcher(
          "https://f005.backblazeb2.com/b2api/v4/b2_download_file_by_id?fileId=cipher-version",
          { method: "GET" },
        );
        return response.text();
      },
    });
    if (corrected) {
      const result = await action;
      assert(result.executed);
      assert.equal(calls, 1);
    } else {
      await assert.rejects(action, /shared_b2_destination_rejected/);
      assert.equal(calls, 0);
    }
    assert.equal(closed, 1);
  }
});
test("authorized fNNN readback is allowed only for the uploaded ciphertext version", () => {
  const url =
    "https://f005.backblazeb2.com/b2api/v4/b2_download_file_by_id?fileId=cipher-version";
  const legacyApiOnly = /^api[0-9]+\.backblazeb2\.com$/.test(
    new URL(url).hostname,
  );
  assert.equal(legacyApiOnly, false);
  assert.equal(allow(url, { method: "GET" }, context), true);
  for (
    const bad of [
      url.replace("cipher-version", "other"),
      url + "&extra=1",
      url.replace("f005.backblazeb2.com", "example.invalid"),
      url.replace("https:", "http:"),
    ]
  ) assert.equal(allow(bad, { method: "GET" }, context), false);
});
test("replacement create/revoke stays within the exact approved identity and scope", () => {
  const post = (op, body) =>
    allow("https://api005.backblazeb2.com/b2api/v4/" + op, {
      method: "POST",
      body: JSON.stringify(body),
    }, context);
  const creation = {
    accountId: "account",
    keyName: "reader",
    capabilities: ["listBuckets", "listFiles"],
    validDurationInSeconds: 7775940,
  };
  assert(post("b2_create_key", creation));
  assert(
    !post("b2_create_key", {
      ...creation,
      capabilities: ["listBuckets", "listFiles", "readFiles"],
    }),
  );
  assert(post("b2_delete_key", { applicationKeyId: "new" }));
  assert(!post("b2_delete_key", { applicationKeyId: "existing" }));
  assert(post("b2_get_file_info", { fileId: "cipher-version" }));
  assert(!post("b2_get_file_info", { fileId: "another" }));
  assert(!post("b2_list_parts", { fileId: "cipher-version" }));
  assert(!post("b2_delete_file_version", { fileId: "cipher-version" }));
});
