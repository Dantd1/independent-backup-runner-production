import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createStagingCompleteSourceTransport } from "../staging-sources.mjs";
import { createStagingCompleteSourceReaders } from "../sources.mjs";
import { STAGING_REHEARSAL as s } from "../staging-rehearsal.mjs";
const now = Date.parse("2026-11-26T12:00:00Z");
function fixture({ change = () => {}, limits = {}, fail = false } = {}) {
  const keys = {
    storage: { keyId: "synthetic-storage", secret: Buffer.alloc(32, 1) },
    sites: { keyId: "synthetic-sites", secret: Buffer.alloc(32, 2) },
  };
  const calls = [];
  const transport = createStagingCompleteSourceTransport({
    keys,
    now: () => now,
    limits: {
      maxRequests: 30,
      maxBytes: 100000,
      maxObjectBytes: 10000,
      ...limits,
    },
    fetcher: async (url, request) => {
      assert([s.storageEndpoint, s.sitesEndpoint].includes(url));
      assert.equal(request.method, "POST");
      const source = url === s.storageEndpoint ? "storage" : "sites";
      const body = JSON.parse(request.body);
      const expected = createHmac("sha256", keys[source].secret).update(
        String(now) + "\n" + request.body,
      ).digest("hex");
      assert(request.headers["x-backup-signature"] === expected);
      assert(request.headers["x-backup-key-id"] === keys[source].keyId);
      assert(request.headers["x-backup-time"] === String(now));
      calls.push({ source, operation: body.operation });
      if (fail) throw Error("synthetic-sensitive-provider-diagnostic");
      let result;
      if (body.operation === "metadata") {
        result = {
          environment: "staging",
          readOnly: true,
          keyId: keys[source].keyId,
          expiresAt: new Date(now + 60000).toISOString(),
          projectRef: s.projectRef,
          r2Bucket: s.r2Bucket,
          kvNamespace: s.kvNamespace,
        };
      } else if (body.operation === "catalog") {
        result = {
          catalog: {
            buckets: [{ id: "private" }],
            objects: [{
              bucket: "private",
              name: "synthetic",
              size: 3,
              etag: '"v1"',
            }],
          },
        };
      } else if (body.operation === "sites.catalog") {
        result = {
          objects: [{ key: "synthetic", size: 3, etag: '"v1"' }],
          keys: [{ name: "host:synthetic" }],
        };
      } else result = "abc";
      const response = {
        result,
        headers: { etag: '"v1"' },
        operation: body.operation,
      };
      change(response);
      return new Response(
        typeof response.result === "string"
          ? response.result
          : JSON.stringify(response.result),
        { headers: response.headers },
      );
    },
  });
  const target = {
    environment: "staging",
    projectRef: s.projectRef,
    cfAccount: s.accountId,
    r2Bucket: s.r2Bucket,
    kvNamespace: s.kvNamespace,
    b2Name: "xfinder-backup-staging-20000101",
    b2BucketId: "000000000000000000000000",
    prefix:
      "staging/candidate-integrated-v1/11111111-1111-4111-8111-111111111111/",
  };
  const reader = createStagingCompleteSourceReaders(target, {
    readerIds: { storage: keys.storage.keyId, sites: keys.sites.keyId },
    request: transport.request,
    maxRequests: 30,
    maxBytes: 100000,
    maxObjectBytes: 10000,
    now: () => now,
  });
  return { transport, reader, calls, keys };
}
test("signed bounded transport connects the complete staging reader to fixed simulated exporters", async () => {
  const f = fixture();
  try {
    let consumed = 0;
    const result = await f.reader.captureSelected({
      prepare: (ds) => ds.map((d) => d.id),
      consume: (bytes) => {
        assert.equal(bytes.toString(), "abc");
        consumed++;
      },
    });
    assert.equal(result.records, 3);
    assert.equal(consumed, 3);
    assert.equal(f.transport.usage().requests, 12);
    assert(f.transport.usage().bytes > 0);
    assert.equal(f.calls.filter((c) => c.operation === "kv.get").length, 2);
    assert.equal(f.keys.storage.secret[0], 1);
  } finally {
    f.transport.close();
  }
  await assert.rejects(
    f.transport.request({ source: "storage", operation: "metadata" }),
    /staging_source_closed/,
  );
});
test("complete transport rejects mutation, foreign source, extra endpoint and unsafe paths before fetch", async () => {
  const f = fixture();
  try {
    for (
      const request of [{ source: "storage", operation: "delete" }, {
        source: "production",
        operation: "metadata",
      }, {
        source: "sites",
        operation: "storage.get",
        bucket: "private",
        name: "synthetic",
      }, {
        source: "storage",
        operation: "metadata",
        url: "https://invalid.example",
      }, {
        source: "storage",
        operation: "storage.get",
        bucket: "private",
        name: "../private",
      }, { source: "sites", operation: {} }]
    ) await assert.rejects(f.transport.request(request));
    assert.equal(f.calls.length, 0);
  } finally {
    f.transport.close();
  }
});
test("transport budgets and oversized bodies stop the reader without retries", async () => {
  for (
    const config of [{ limits: { maxRequests: 1 } }, {
      change: (r) => {
        if (r.operation === "storage.get") r.result = "x".repeat(10001);
      },
    }]
  ) {
    const f = fixture(config);
    try {
      await assert.rejects(f.reader.validateReadback());
      if (config.limits) assert.equal(f.calls.length, 1);
    } finally {
      f.transport.close();
    }
  }
});
test("metadata rejection and transport failures never deliver plaintext or expose provider diagnostics", async () => {
  for (
    const config of [{
      change: (r) => {
        if (r.operation === "metadata") r.result.environment = "production";
      },
    }, { fail: true }]
  ) {
    const f = fixture(config);
    try {
      let consumed = 0;
      await assert.rejects(
        f.reader.validateReadback({ consume: () => consumed++ }),
        (error) => !String(error).includes("synthetic-sensitive"),
      );
      assert.equal(consumed, 0);
      assert.equal(f.calls.length, 1);
    } finally {
      f.transport.close();
    }
  }
  assert.throws(
    () =>
      createStagingCompleteSourceTransport({
        limits: { maxRequests: 1, maxBytes: 1, maxObjectBytes: 2 },
      }),
    /staging_transport_limits_required/,
  );
});
