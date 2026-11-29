import test from "node:test";
import assert from "node:assert/strict";
import { createSharedAuthorityClient } from "../shared-authority-client.mjs";
import { createCoordinatorClient } from "../coordinator-client.mjs";

test("shared client binds participant and account before network and exposes only own methods", async () => {
  let calls = 0;
  const c = createSharedAuthorityClient({
    participant: "staging",
    accountReference: "synthetic-account",
    url: "https://synthetic.invalid",
    key: Buffer.alloc(32, 1),
    fetcher: async (url, options) => {
      calls++;
      assert.equal(new URL(url).pathname, "/consumer/staging/reserve");
      assert.equal(JSON.parse(options.body).participant, "staging");
      return Response.json({ execute: true });
    },
  });
  const input = {
    participant: "staging",
    accountReference: "synthetic-account",
  };
  assert.throws(
    () => c.reserve({ ...input, participant: "vault" }),
    /binding_rejected/,
  );
  assert.throws(
    () => c.reserve({ ...input, accountReference: "foreign" }),
    /binding_rejected/,
  );
  assert.equal((await c.reserve(input)).execute, true);
  assert.equal(calls, 1);
  c.dispose();
  await assert.rejects(c.reserve(input), /client_closed/);
  assert.equal(calls, 1);
});
test("shared client rejects unknown roles and URL fragments before credentials are used", () => {
  assert.throws(
    () =>
      createSharedAuthorityClient({
        participant: "runner",
        accountReference: "account",
      }),
    /binding_required/,
  );
  assert.throws(
    () =>
      createCoordinatorClient({
        url: "https://synthetic.invalid/#unexpected",
        key: Buffer.alloc(32, 1),
      }),
    /endpoint_rejected/,
  );
});
