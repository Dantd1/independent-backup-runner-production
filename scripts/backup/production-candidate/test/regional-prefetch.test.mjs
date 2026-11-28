import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { fixture } from "../fixture.mjs";
import { createAuthenticatedReadTransport } from "../http.mjs";
import { createSourceReaders } from "../sources.mjs";

test("regional Storage invocation is verified and never applied to Sites", async () => {
  const config = fixture();
  config.observed.storageRegion = "sa-east-1";
  const seen = [], key = Buffer.alloc(32, 7);
  const transport = createAuthenticatedReadTransport(config, {
    keys: { storage: key, sites: key },
    maxRequests: 5,
    maxBytes: 10000,
    fetcher: (url, options) => {
      seen.push({ url, region: options.headers["x-region"] });
      return Promise.resolve(Response.json({}, {
        headers: { "x-sb-edge-region": "sa-east-1" },
      }));
    },
  });
  try {
    await transport.request({ source: "storage", operation: "metadata" });
    await transport.request({ source: "sites", operation: "metadata" });
    assert.equal(seen[0].region, "sa-east-1");
    assert.equal(seen[1].region, undefined);
    assert.equal(new URL(seen[0].url).search, "");
  } finally {
    transport.close();
    key.fill(0);
  }
});

test("missing or wrong returned region fails closed; unreviewed region fails before I/O", async () => {
  const config = fixture(), key = Buffer.alloc(32, 7);
  config.observed.storageRegion = "sa-east-1";
  for (const region of [null, "us-west-1"]) {
    const t = createAuthenticatedReadTransport(config, {
      keys: { storage: key, sites: key },
      maxRequests: 2,
      maxBytes: 10000,
      fetcher: () =>
        Promise.resolve(
          Response.json({}, {
            headers: region ? { "x-sb-edge-region": region } : {},
          }),
        ),
    });
    try {
      await assert.rejects(
        t.request({ source: "storage", operation: "metadata" }),
        /storage_region_not_honored/,
      );
    } finally {
      t.close();
    }
  }
  config.observed.storageRegion = "us-west-1";
  assert.throws(
    () =>
      createAuthenticatedReadTransport(config, {
        keys: { storage: key, sites: key },
      }),
    /storage_region_not_reviewed/,
  );
  key.fill(0);
});

function sourceFixture(
  { failRead, failConsume = false, maxRequests = 50, readConcurrency = 2 } = {},
) {
  const config = fixture(), now = Date.now(), p = config.anchors.production;
  let active = 0, peak = 0, consuming = 0, consumePeak = 0, reads = 0;
  const consumed = [], held = [];
  const source = createSourceReaders(config, {
    readConcurrency,
    maxRequests,
    maxBytes: 100000,
    maxObjectBytes: 16,
    now: () => now,
    request: async ({ source, operation, name }) => {
      if (operation === "metadata") {
        return Response.json({
          environment: "production",
          readOnly: true,
          projectRef: p.projectRef,
          r2Bucket: p.r2Bucket,
          kvNamespace: p.kvNamespace,
          keyId: config.observed.credentials[source].issuerId,
          expiresAt: new Date(now + 60000).toISOString(),
        });
      }
      if (operation === "catalog") {
        return Response.json({
          catalog: {
            buckets: [{ id: "private" }],
            objects: ["a", "b", "c"].map((name) => ({
              bucket: "private",
              name,
              size: 3,
              etag: "v1",
            })),
          },
        });
      }
      if (operation === "sites.catalog") {
        return Response.json({ objects: [], keys: [] });
      }
      assert.equal(operation, "storage.get");
      reads++;
      active++;
      peak = Math.max(peak, active);
      try {
        await new Promise((r) => setTimeout(r, name === "a" ? 25 : 3));
        if (name === failRead) throw Error("synthetic_read_failure");
        return new Response("abc", { headers: { etag: "v1" } });
      } finally {
        active--;
      }
    },
  });
  return {
    run: () =>
      source.captureSelected({
        prepare: (ds) => ds.map((d) => d.id),
        consume: async (bytes, d) => {
          held.push(bytes);
          consuming++;
          consumePeak = Math.max(consumePeak, consuming);
          try {
            consumed.push(d.metadata.item.name);
            await new Promise((r) => setTimeout(r, 2));
            if (failConsume) throw Error("synthetic_consume_failure");
          } finally {
            consuming--;
          }
        },
      }),
    state: () => ({ active, peak, consumePeak, consumed, held, reads }),
  };
}

test("two reads overlap but consumption stays ordered and buffers are erased", async () => {
  const f = sourceFixture();
  await f.run();
  const s = f.state();
  assert.equal(s.peak, 2);
  assert.equal(s.active, 0);
  assert.equal(s.consumePeak, 1);
  assert.deepEqual(s.consumed, ["a", "b", "c"]);
  assert(s.held.every((bytes) => bytes.every((v) => v === 0)));
});

test("a failed read settles its peer before aborting, without any append", async () => {
  const f = sourceFixture({ failRead: "b" });
  await assert.rejects(f.run(), /source_transport_failed/);
  assert.equal(f.state().active, 0);
  assert.deepEqual(f.state().consumed, []);
});

test("consumer failure wipes prefetched buffers and does not append later records", async () => {
  const f = sourceFixture({ failConsume: true });
  await assert.rejects(f.run(), /synthetic_consume_failure/);
  const s = f.state();
  assert.equal(s.active, 0);
  assert.deepEqual(s.consumed, ["a"]);
  assert(s.held.every((bytes) => bytes.every((v) => v === 0)));
});

test("parallel reads cannot regain request quota, and concurrency above two is rejected", async () => {
  const f = sourceFixture({ maxRequests: 5 });
  await assert.rejects(f.run(), /source_request_budget_exceeded/);
  assert.equal(f.state().reads, 1);
  assert.equal(f.state().active, 0);
  assert.deepEqual(f.state().consumed, []);
  assert.throws(
    () => sourceFixture({ readConcurrency: 3 }),
    /source_concurrency_rejected/,
  );
});
