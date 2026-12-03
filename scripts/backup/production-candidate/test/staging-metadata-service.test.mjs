import test from "node:test";
import assert from "node:assert/strict";
import {
  addStagingMetadataServiceBinding,
  assertStagingMetadataServiceBinding,
  createStagingMetadataServiceFetcher,
  removeStagingMetadataServiceBinding,
  STAGING_METADATA_SERVICE_BINDING,
} from "../staging-metadata-service.mjs";

test("service configuration preserves legacy bindings and removes only its own port", () => {
  const old = [{ name: "BACKUP_READER_KEYS", type: "secret_text" }, {
    name: "SOURCE_R2",
    type: "r2_bucket",
    bucket_name: "synthetic",
  }];
  const next = addStagingMetadataServiceBinding(old);
  assert.deepEqual(next.slice(0, 2), old);
  assert.equal(old.length, 2);
  assertStagingMetadataServiceBinding(next);
  assert.deepEqual(
    removeStagingMetadataServiceBinding(next),
    old.map((b) => ({ type: "inherit", name: b.name })),
  );
  assert.deepEqual(
    removeStagingMetadataServiceBinding(old),
    old.map((b) => ({ type: "inherit", name: b.name })),
  );
  assert.throws(() => addStagingMetadataServiceBinding(next));
  for (
    const changed of [{ service: "other" }, { entrypoint: "RPC" }, {
      environment: "preview",
    }]
  ) {
    assert.throws(() =>
      removeStagingMetadataServiceBinding([...old, { ...next[2], ...changed }])
    );
  }
  assert.throws(() =>
    assertStagingMetadataServiceBinding([{
      name: STAGING_METADATA_SERVICE_BINDING,
      type: "inherit",
    }])
  );
});
test("provider-normalized production environment is accepted and removable", () => {
  const bindings = addStagingMetadataServiceBinding([{
    name: "BACKUP_READER_KEYS",
    type: "secret_text",
  }]);
  bindings[1].environment = "production";
  assertStagingMetadataServiceBinding(bindings);
  assert.deepEqual(removeStagingMetadataServiceBinding(bindings), [{
    name: "BACKUP_READER_KEYS",
    type: "inherit",
  }]);
  for (const environment of ["staging", "preview", "", null, undefined]) {
    assert.throws(() =>
      assertStagingMetadataServiceBinding([{ ...bindings[1], environment }])
    );
  }
});
test("service binding preserves receiver, signed body and manual redirects", async () => {
  const binding = {
    calls: 0,
    fetch(request) {
      assert.equal(this, binding);
      this.calls++;
      assert.equal(request.redirect, "manual");
      return Response.json({ ok: true });
    },
  };
  const send = createStagingMetadataServiceFetcher(
    binding,
    "https://authority.test",
  );
  assert.equal(
    (await send("https://authority.test/r2-metadata/staging/reserve", {
      method: "POST",
      body: "{}",
    })).status,
    200,
  );
  assert.equal(binding.calls, 1);
});
test("missing binding cannot silently fall back to global fetch", () => {
  assert.throws(() =>
    createStagingMetadataServiceFetcher(undefined, "https://authority.test")
  );
});
test("binding only transports the staging metadata HTTP paths", () => {
  let calls = 0;
  const send = createStagingMetadataServiceFetcher({
    fetch() {
      calls++;
      throw Error("must_not_call");
    },
  }, "https://authority.test");
  for (
    const [url, options] of [
      ["https://other.test/r2-metadata/staging/reserve", { method: "POST" }],
      ["https://authority.test/consumer/recovery/reserve", { method: "POST" }],
      ["https://authority.test/r2-metadata/sites/reserve", { method: "POST" }],
      ["https://authority.test/r2-metadata/staging/reserve?x=1", {
        method: "POST",
      }],
      ["https://authority.test/r2-metadata/staging/reserve", { method: "GET" }],
      ["https://authority.test/r2-metadata/staging/reserve", {
        method: "POST",
        headers: { cookie: "synthetic" },
      }],
    ]
  ) assert.throws(() => send(url, options));
  assert.equal(calls, 0);
});
