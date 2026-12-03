// Portable HTTP fixtures keep the asynchronous handler boundary.
// deno-lint-ignore-file require-await
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createR2MetadataExporter,
  R2_METADATA_PATH,
  r2MetadataSigningText,
} from "../r2-metadata-exporter.mjs";

for (
  const mode of [
    "valid",
    "signature",
    "resource",
    "input",
    "cookie",
    "origin",
    "time",
    "issuer",
    "expired",
    "disabled",
    "closed",
    "large",
    "capture-domain",
  ]
) {
  test("metadata HTTP isolation: " + mode, async () => {
    const at = Date.parse("2026-11-30T16:00:00Z"),
      key = new Uint8Array(32).fill(17);
    let reads = 0;
    const used = new Set();
    const handle = createR2MetadataExporter({
      origin: "https://synthetic-exporter.test",
      resourceId: "production-sites",
      issuerId: "synthetic-key-id",
      key,
      expiresAt: new Date(at + (mode === "expired" ? -1 : 3600000))
        .toISOString(),
      enabled: () => mode !== "disabled",
      now: () => at,
      scan: async ({ operationId }) => {
        if (used.has(operationId)) return { executed: false };
        used.add(operationId);
        reads++;
        return {
          executed: true,
          resourceId: "production-sites",
          fileBodiesRead: false,
          objectNamesReturned: false,
          policyAdmitted: false,
        };
      },
    });
    let body = JSON.stringify({
      operationId: "capacity-r2-http-test",
      ...(mode === "input" ? { bucketName: "other-bucket" } : {}),
    });
    if (mode === "large") body = " ".repeat(1025) + body;
    const time = String(at - (mode === "time" ? 60000 : 0)),
      nonce = crypto.randomUUID();
    const signingKey = await crypto.subtle.importKey(
      "raw",
      key,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signed = mode === "capture-domain"
      ? "xfinder-backup-coordinator-v1\n" + time + "\n" + nonce + "\n" +
        R2_METADATA_PATH + "\n" + body
      : r2MetadataSigningText(
        time,
        nonce,
        mode === "resource" ? "staging-sites" : "production-sites",
        body,
      );
    let signature = [
      ...new Uint8Array(
        await crypto.subtle.sign(
          "HMAC",
          signingKey,
          new TextEncoder().encode(signed),
        ),
      ),
    ].map((n) => n.toString(16).padStart(2, "0")).join("");
    if (mode === "signature") signature = "0".repeat(64);
    const options = {
      method: "POST",
      body,
      headers: {
        "x-r2-capacity-time": time,
        "x-r2-capacity-nonce": nonce,
        "x-r2-capacity-signature": signature,
        "x-r2-capacity-key-id": mode === "issuer"
          ? "other-issuer"
          : "synthetic-key-id",
        ...(mode === "cookie" ? { cookie: "synthetic=1" } : {}),
        ...(mode === "origin" ? { origin: "https://browser.test" } : {}),
      },
    };
    if (mode === "closed") handle.close();
    try {
      const response = await handle(
        new Request(
          "https://synthetic-exporter.test" + R2_METADATA_PATH,
          options,
        ),
      );
      assert.equal(response.headers.get("cache-control"), "no-store");
      if (mode === "valid") {
        assert.equal(response.status, 200);
        assert.equal(reads, 1);
        assert.equal(
          (await handle(
            new Request(
              "https://synthetic-exporter.test" + R2_METADATA_PATH,
              options,
            ),
          )).status,
          409,
        );
        assert.equal(reads, 1);
      } else {
        assert(response.status >= 400);
        assert.equal(reads, 0);
      }
    } finally {
      handle.close();
      key.fill(0);
    }
  });
}
