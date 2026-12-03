// Fixture ports preserve the request and authority promise boundaries.
// deno-lint-ignore-file require-await
import { test } from "node:test";
import assert from "node:assert/strict";
import { createStagingR2MetadataBridge } from "../staging-r2-metadata.mjs";
import {
  R2_METADATA_PATH,
  r2MetadataSigningText,
} from "../r2-metadata-exporter.mjs";

for (
  const mode of [
    "legacy",
    "valid",
    "off",
    "wrong-origin",
    "wrong-bucket",
    "missing-authority",
    "missing-service",
    "expired",
    "wrong-id",
  ]
) {
  test("staging bridge preserves keyring and isolation: " + mode, async () => {
    const at = Date.parse("2026-11-30T16:00:00Z"),
      expiry = new Date(at + 3600000).toISOString(),
      id = "11111111-1111-4111-8111-111111111111",
      secret = "synthetic-staging-reader-not-hex-encoding",
      consumerSecret = "synthetic-staging-consumer-key-only";
    let legacy = 0, lists = 0, calls = 0, closed = false;
    const env = {
      ENVIRONMENT: "staging",
      SOURCE_BUCKET_NAME: mode === "wrong-bucket"
        ? "other-bucket"
        : "synthetic-sites-staging",
      SOURCE_KV_ID: "c".repeat(32),
      R2_METADATA_ORIGIN: mode === "wrong-origin"
        ? "https://other.test"
        : "https://staging-exporter.test",
      R2_METADATA_ENABLED: mode === "off" ? "false" : "true",
      BACKUP_READER_KEYS: JSON.stringify({
        [id]: { secret, expiresAt: expiry },
      }),
      BACKUP_METADATA_AUTHORITY_URL: "https://authority.test",
      BACKUP_METADATA_AUTHORITY_KEY: mode === "missing-authority"
        ? undefined
        : consumerSecret,
      BACKUP_METADATA_AUTHORITY_EXPIRES_AT: mode === "expired"
        ? new Date(at - 1).toISOString()
        : expiry,
      SOURCE_R2: {
        list: async () => {
          lists++;
          return {
            objects: [{
              key: "private-fixture",
              size: 2,
              storageClass: "Standard",
            }],
            truncated: false,
          };
        },
      },
    };
    env.BACKUP_METADATA_AUTHORITY_SERVICE = mode === "missing-service"
      ? undefined
      : {
        async fetch(request) {
          const url = request.url;
          calls++;
          assert.equal(request.redirect, "manual");
          assert(new URL(url).pathname.startsWith("/r2-metadata/staging/"));
          const input = await request.json();
          assert.equal(input.resourceId, "staging-sites");
          if (url.endsWith("/reserve")) {
            return Response.json({
              execute: true,
              grant: {
                resourceId: "staging-sites",
                purpose: "r2-capacity-metadata-v1",
                bucketName: "synthetic-sites-staging",
                environment: "staging",
                issuedAt: at,
                expiresAt: at + 60000,
                maxPages: 2,
                maxObjects: 2,
              },
            });
          }
          if (url.endsWith("/close")) {
            closed = true;
            return Response.json({ closed: true });
          }
          return Response.json({ allowed: true });
        },
      };
    const original = env.BACKUP_READER_KEYS;
    const handler = createStagingR2MetadataBridge({
      anchors: {
        bucketName: "synthetic-sites-staging",
        kvNamespace: "c".repeat(32),
        origin: "https://staging-exporter.test",
        authorityOrigin: "https://authority.test",
      },
      now: () => at,
      legacyFetch: async () => {
        legacy++;
        return new Response("legacy-preserved");
      },
    });
    const body = JSON.stringify({ operationId: "capacity-r2-staging-bridge" }),
      time = String(at),
      nonce = crypto.randomUUID();
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(consumerSecret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signature = [
      ...new Uint8Array(
        await crypto.subtle.sign(
          "HMAC",
          key,
          new TextEncoder().encode(
            r2MetadataSigningText(time, nonce, "staging-sites", body),
          ),
        ),
      ),
    ].map((n) => n.toString(16).padStart(2, "0")).join("");
    const request = new Request(
      "https://staging-exporter.test" +
        (mode === "legacy" ? "/" : R2_METADATA_PATH),
      {
        method: "POST",
        body,
        headers: {
          "x-r2-capacity-time": time,
          "x-r2-capacity-nonce": nonce,
          "x-r2-capacity-key-id": mode === "wrong-id"
            ? "other-role"
            : "staging",
          "x-r2-capacity-signature": signature,
        },
      },
    );
    const response = await handler(request, env);
    assert.equal(env.BACKUP_READER_KEYS, original);
    if (mode === "legacy") {
      assert.equal(await response.text(), "legacy-preserved");
      assert.equal(legacy, 1);
      assert.equal(calls, 0);
    } else if (mode === "valid") {
      assert.equal(response.status, 200);
      assert.equal(lists, 1);
      assert.equal(calls, 6);
      assert(closed);
      assert(!(await response.text()).includes(secret));
      assert.equal(legacy, 0);
    } else {
      assert.equal(response.status, mode === "wrong-id" ? 403 : 503);
      assert.equal(calls, 0);
      assert.equal(lists, 0);
      assert.equal(legacy, 0);
    }
  });
}
