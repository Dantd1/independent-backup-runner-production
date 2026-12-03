import { test } from "node:test";
import assert from "node:assert/strict";
import * as age from "age-encryption";
import { diagnoseCapacityReader } from "../capacity-reader-diagnostic.mjs";

const token = "synthetic-diagnostic-token".repeat(3);
const meta = {
  id: "a".repeat(32),
  status: "active",
  expires_on: "2027-01-01T00:00:00Z",
};
const now = () => Date.parse("2026-11-29T08:00:00Z");

test("pending copy remains independently decryptable after a provider refusal", async () => {
  const identity = await age.generateX25519Identity();
  const enc = new age.Encrypter();
  enc.addRecipient(await age.identityToRecipient(identity));
  let cipher;
  const result = await diagnoseCapacityReader(token, {
    sealPending: async (value) => {
      cipher = await enc.encrypt(value);
    },
    fetcher: () => new Response(null, { status: 401 }),
  });
  assert.equal(result.status, "reader_diagnostic_pending");
  const dec = new age.Decrypter();
  dec.addIdentity(identity);
  assert.equal(await dec.decrypt(cipher, "text"), token);
  assert(!JSON.stringify(result).includes(token));
});
for (const target of ["verify_token", "billing_usage", "analytics_query"]) {
  test(
    "failure at " + target + " preserves sealed input and sanitizes response",
    async () => {
      let sealed = false, calls = 0;
      const journal = [];
      const result = await diagnoseCapacityReader(token, {
        now,
        sealPending: (value) => {
          assert.equal(value, token);
          sealed = true;
        },
        onProgress: (v) => journal.push(v),
        fetcher: (url) => {
          assert(sealed);
          calls++;
          const stage = url.endsWith("/verify")
            ? "verify_token"
            : url.endsWith("/graphql")
            ? "analytics_query"
            : "billing_usage";
          if (stage === target) {
            return Response.json({
              errors: [{
                code: 9109,
                message: "MUST_NOT_REPORT " + token,
                source: { token },
              }],
            }, { status: 403 });
          }
          if (stage === "verify_token") {
            return Response.json({ success: true, result: meta });
          }
          return Response.json({ success: true, result: [] });
        },
      });
      assert.equal(result.status, "reader_diagnostic_pending");
      assert.equal(result.diagnostic.stage, target);
      assert.equal(result.diagnostic.http, 403);
      assert.deepEqual(result.diagnostic.providerCodes, [9109]);
      assert.equal(result.pendingCipherStored, true);
      assert(!JSON.stringify({ result, journal }).includes(token));
      assert(!JSON.stringify({ result, journal }).includes("MUST_NOT_REPORT"));
      assert(calls <= 3);
    },
  );
}

test("sealing failure prevents all provider calls", async () => {
  let calls = 0;
  await assert.rejects(
    diagnoseCapacityReader(token, {
      sealPending: () => {
        throw Error("local write failed");
      },
      fetcher: () => {
        calls++;
      },
    }),
    /local write failed/,
  );
  assert.equal(calls, 0);
});

test("network failure never retries and records only the safe stage", async () => {
  let calls = 0;
  const result = await diagnoseCapacityReader(token, {
    sealPending: () => {},
    fetcher: () => {
      calls++;
      throw Error(token);
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.diagnostic.stage, "verify_token");
  assert.equal(result.diagnostic.transportFailed, true);
  assert(!JSON.stringify(result).includes(token));
});

test("HTTP 200 GraphQL error remains a failed diagnostic with stage preserved", async () => {
  const result = await diagnoseCapacityReader(token, {
    now,
    sealPending: () => {},
    fetcher: (url) => {
      if (url.endsWith("/verify")) {
        return Response.json({ success: true, result: meta });
      }
      if (url.endsWith("/graphql")) {
        return Response.json({ errors: [{ message: token }] });
      }
      return Response.json({ success: true, result: [] });
    },
  });
  assert.equal(result.code, "capacity_reader_api_errors");
  assert.equal(result.diagnostic.stage, "analytics_query");
  assert.equal(result.diagnostic.http, 200);
  assert(!JSON.stringify(result).includes(token));
});
