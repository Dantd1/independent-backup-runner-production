import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { Buffer } from "node:buffer";
import { fixture } from "../fixture.mjs";
import { createReadExporter } from "../exporters.mjs";
import { normalizeStorageRuntimeRequest } from "../deployment/storage-request.mjs";

function setup(kind = "storage", options = {}) {
  const config = fixture(), now = Date.now(), key = Buffer.alloc(32, 7);
  const origin = `https://${config.anchors.production.projectRef}.supabase.co`;
  let verified = 0;
  const handler = createReadExporter(config, {
    kind,
    key,
    expiresAt: new Date(now + 60000).toISOString(),
    now: () => now,
    ...options,
    source: {
      verify: () => {
        verified++;
        return Promise.resolve({
          environment: "production",
          projectRef: config.anchors.production.projectRef,
        });
      },
    },
  });
  return {
    config,
    handler,
    normalize: (request, override = {}) =>
      normalizeStorageRuntimeRequest(request, {
        publicUrl: origin,
        projectRef: config.anchors.production.projectRef,
        functionId: "11111111-2222-4333-8444-555555555555",
        deploymentId: config.anchors.production.projectRef +
          "_11111111-2222-4333-8444-555555555555_1",
        ...override,
      }),
    verified: () => verified,
    close: () => key.fill(0),
    request(
      path,
      { host = origin, headers = {}, invalidSignature = false } = {},
    ) {
      const body = JSON.stringify({ operation: "metadata" });
      const timestamp = String(now);
      return new Request(host + path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-backup-key-id": config.observed.credentials[kind].issuerId,
          "x-backup-time": timestamp,
          "x-backup-signature": invalidSignature
            ? "0".repeat(64)
            : createHmac("sha256", key).update(timestamp + "\n" + body).digest(
              "hex",
            ),
          ...headers,
        },
        body,
      });
    },
  };
}

test("operational configuration metadata stays behind the existing signature check", async () => {
  const f = setup("storage", { includeConfigurationMetadata: true });
  try {
    const denied = await f.handler(
      f.request("/functions/v1/production-backup-export", {
        invalidSignature: true,
      }),
    );
    assert.equal(denied.status, 403);
    assert(!JSON.stringify(await denied.json()).includes("configuration"));
    const reply = await f.handler(
      f.request("/functions/v1/production-backup-export"),
    );
    assert.equal(reply.status, 200);
    const data = await reply.json();
    assert.deepEqual(data.configuration, {
      anchors: f.config.anchors,
      observed: f.config.observed,
    });
    assert.equal(data.configuration.quota, undefined);
  } finally {
    f.close();
  }
});

test("Storage keeps strict external routing and normalizes only bound runtime ingress", async () => {
  const f = setup();
  try {
    assert.equal(
      (await f.handler(f.request("/production-backup-export"))).status,
      403,
    );
    assert.equal(
      (await f.handler(f.request("/functions/v1/production-backup-export")))
        .status,
      200,
    );
    assert.equal(
      (await f.handler(
        f.normalize(
          f.request("/production-backup-export", {
            host: "http://internal.invalid:9000",
          }),
        ),
      )).status,
      200,
    );
    assert.equal(f.verified(), 2);
  } finally {
    f.close();
  }
});

test("Storage route compatibility never accepts another origin, query, subpath or browser headers", async () => {
  const f = setup();
  try {
    for (
      const [path, options] of [
        ["/production-backup-export/extra", {}],
        ["/production-backup-export?query=1", {}],
        ["/production-backup-export", { host: "https://foreign.invalid" }],
        ["/production-backup-export", { headers: { cookie: "synthetic=1" } }],
        ["/production-backup-export", {
          headers: { origin: "https://foreign.invalid" },
        }],
      ]
    ) {
      assert.equal(
        (await f.handler(f.normalize(f.request(path, options)))).status,
        403,
      );
    }
    assert.equal(f.verified(), 0);
  } finally {
    f.close();
  }
});

test("function-relative Storage route still rejects invalid HMAC before reading source metadata", async () => {
  const f = setup();
  try {
    assert.equal(
      (await f.handler(f.normalize(
        f.request("/production-backup-export", {
          host: "http://internal.invalid:9000",
          invalidSignature: true,
        }),
      ))).status,
      403,
    );
    assert.equal(f.verified(), 0);
  } finally {
    f.close();
  }
});

test("Sites never inherits Storage function-relative route compatibility", async () => {
  const f = setup("sites");
  try {
    assert.equal(
      (await f.handler(f.request("/production-backup-export"))).status,
      403,
    );
    assert.equal(f.verified(), 0);
  } finally {
    f.close();
  }
});

test("native HTTP normalization requires the exact server project and function deployment identity", async () => {
  const f = setup();
  try {
    for (
      const override of [
        { deploymentId: undefined },
        { functionId: undefined },
        { projectRef: "s".repeat(20) },
        { publicUrl: "https://foreign.invalid" },
        { functionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" },
        {
          deploymentId: "p".repeat(20) +
            "_11111111-2222-4333-8444-555555555555_0",
        },
        {
          deploymentId: "p".repeat(20) +
            "_11111111-2222-4333-8444-555555555555_invalid",
        },
      ]
    ) {
      const request = f.request("/production-backup-export", {
        host: "http://internal.invalid:9000",
        headers: { "x-forwarded-host": "p".repeat(20) + ".supabase.co" },
      });
      assert.equal(
        (await f.handler(f.normalize(request, override))).status,
        403,
      );
    }
    assert.equal(f.verified(), 0);
  } finally {
    f.close();
  }
});

test("existing external canonical requests stay unchanged without runtime normalization", async () => {
  const f = setup();
  try {
    const request = f.request("/functions/v1/production-backup-export");
    assert.equal(f.normalize(request, { deploymentId: undefined }), request);
    assert.equal((await f.handler(request)).status, 200);
  } finally {
    f.close();
  }
});
