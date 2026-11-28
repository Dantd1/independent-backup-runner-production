import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assertCatalogStable,
  createSourceReaders,
  safeCatalogDiagnostic,
} from "../sources.mjs";
import { fixture } from "../fixture.mjs";
const sample = () => ({
  storage: {
    buckets: [{ id: "private-bucket", public: false }],
    objects: [{
      bucket: "private-bucket",
      name: "private-a",
      size: 3,
      etag: "v1",
    }, { bucket: "private-bucket", name: "private-b", size: 4, etag: "v2" }],
  },
  sites: {
    objects: [{
      key: "private-site",
      size: 2,
      etag: "r1",
      httpMetadata: { contentType: "image/png", cacheControl: "public" },
    }],
    keys: [{
      name: "private-host",
      metadata: { a: 1, b: 2 },
      expiration: 1234567890,
    }],
  },
});
test("resource/property order does not cause false catalog drift and input order is preserved", () => {
  const before = sample(), after = structuredClone(before);
  after.storage.objects.reverse();
  after.sites.objects[0].httpMetadata = {
    cacheControl: "public",
    contentType: "image/png",
  };
  after.sites.keys[0] = {
    expiration: 1234567890,
    metadata: { b: 2, a: 1 },
    name: "private-host",
  };
  const original = JSON.stringify(after);
  assert.doesNotThrow(() => assertCatalogStable(before, after));
  assert.equal(JSON.stringify(after), original);
});
test("actual object, bucket, R2 and KV metadata changes remain rejected without identifying values", () => {
  for (
    const mutate of [
      (c) => c.storage.objects[0].etag = "secret-value",
      (c) => c.storage.buckets[0].public = true,
      (c) => c.sites.objects[0].httpMetadata.cacheControl = "private",
      (c) => c.sites.keys[0].expiration++,
    ]
  ) {
    const before = sample(), after = structuredClone(before);
    mutate(after);
    assert.throws(() => assertCatalogStable(before, after), (e) => {
      assert.equal(e.safeCode, "source_catalog_changed");
      assert.equal(JSON.stringify(e).includes("private-"), false);
      assert.equal(JSON.stringify(e).includes("secret-value"), false);
      assert.equal(
        Object.values(e.catalogDiagnostic).reduce((n, g) => n + g.changed, 0),
        1,
      );
      return true;
    });
  }
});
test("added and removed resources are counted while arbitrary diagnostic fields are suppressed", () => {
  const before = sample(), after = structuredClone(before);
  after.storage.objects.pop();
  after.sites.keys.push({ name: "secret-key" });
  assert.throws(() => assertCatalogStable(before, after), (e) => {
    assert.equal(e.catalogDiagnostic.storageObjects.removed, 1);
    assert.equal(e.catalogDiagnostic.siteKeys.added, 1);
    const d = safeCatalogDiagnostic({
      ...e.catalogDiagnostic,
      secret: "value",
    });
    assert.equal("secret" in d, false);
    return true;
  });
  assert.equal(
    safeCatalogDiagnostic({ storageObjects: { before: "secret" } }),
    undefined,
  );
});
test("complete reader accepts reordered catalog but still rejects a real metadata edit", async () => {
  for (const realChange of [false, true]) {
    const config = fixture(), p = config.anchors.production;
    let catalogs = 0;
    const request = ({ source, operation }) => {
      if (operation === "metadata") {
        return Response.json({
          environment: "production",
          readOnly: true,
          keyId: config.observed.credentials[source].issuerId,
          expiresAt: new Date(Date.now() + 60000).toISOString(),
          projectRef: p.projectRef,
          r2Bucket: p.r2Bucket,
          kvNamespace: p.kvNamespace,
        });
      }
      if (operation === "catalog") {
        const c = sample();
        catalogs++;
        if (catalogs > 1) {
          c.storage.objects.reverse();
          if (realChange) c.storage.objects[0].etag = "changed";
        }
        return Response.json({ catalog: c.storage });
      }
      if (operation === "sites.catalog") {
        return Response.json({ objects: [], keys: [] });
      }
      throw Error("unexpected payload read");
    };
    const r = createSourceReaders(config, {
      request,
      maxRequests: 20,
      maxBytes: 100000,
      maxObjectBytes: 1000,
    });
    const operation = r.captureSelected({
      prepare: () => [],
      consume: () => {
        throw Error("unexpected payload");
      },
    });
    if (realChange) {
      await assert.rejects(
        operation,
        (e) => e.safeCode === "source_catalog_changed",
      );
    } else {assert.equal(
        (await operation).status,
        "incremental_source_verified",
      );}
  }
});
