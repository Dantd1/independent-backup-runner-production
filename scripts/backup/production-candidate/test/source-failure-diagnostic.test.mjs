import { test } from "node:test";
import { Buffer } from "node:buffer";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { fixture } from "../fixture.mjs";
import { createSourceReaders } from "../sources.mjs";
import { createReadExporter, safeExportFailure } from "../exporters.mjs";
test("source wrapper preserves only allowlisted HTTP diagnostics", async () => {
  const reader = createSourceReaders(fixture(), {
    maxRequests: 10,
    maxBytes: 10000,
    maxObjectBytes: 1000,
    request: () => {
      throw Object.assign(Error("secret"), {
        httpDiagnostic: {
          status: 503,
          operation: "other_request",
          url: "secret",
          body: "secret",
        },
      });
    },
  });
  await assert.rejects(
    reader.captureSelected({ prepare: () => [], consume: () => {} }),
    (e) =>
      e.safeCode === "source_transport_failed" &&
      JSON.stringify(e.httpDiagnostic) ===
        '{"status":503,"operation":"other_request"}' &&
      !JSON.stringify(e).includes("secret"),
  );
});
test("export diagnostics omit arbitrary messages, values and invalid codes", () => {
  assert.deepEqual(
    safeExportFailure({
      safeCode: "secret",
      code: "secret",
      message: "secret",
      upstreamStatus: "secret",
    }, "secret"),
    { stage: "other", code: "read_failed" },
  );
  assert.deepEqual(
    safeExportFailure({
      safeCode: "storage_download_failed",
      code: "53300",
      upstreamStatus: 503,
      body: "secret",
    }, "object"),
    {
      stage: "object",
      code: "storage_download_failed",
      sqlstate: "53300",
      upstreamStatus: 503,
    },
  );
});
test("only authenticated read failures invoke diagnostics; callback failure cannot change response", async () => {
  const config = fixture(),
    key = Buffer.alloc(32, 7),
    now = Date.now(),
    events = [];
  const handler = createReadExporter(config, {
    kind: "storage",
    key,
    now: () => now,
    expiresAt: new Date(now + 60000).toISOString(),
    source: {
      verify: () => {
        throw Object.assign(Error("secret-resource"), { code: "53300" });
      },
    },
    onReadFailure: (v) => {
      events.push(v);
      throw Error("secret-callback");
    },
  });
  const body = JSON.stringify({ operation: "metadata" }),
    timestamp = String(now);
  const make = (signature) =>
    new Request(
      `https://${config.anchors.production.projectRef}.supabase.co/functions/v1/production-backup-export`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-backup-key-id": config.observed.credentials.storage.issuerId,
          "x-backup-time": timestamp,
          "x-backup-signature": signature,
        },
        body,
      },
    );
  assert.equal((await handler(make("0".repeat(64)))).status, 403);
  assert.equal(events.length, 0);
  const sig = createHmac("sha256", key).update(timestamp + "\n" + body).digest(
    "hex",
  );
  const r = await handler(make(sig));
  assert.equal(r.status, 503);
  assert.deepEqual(await r.json(), { error: "export_read_unavailable" });
  assert.deepEqual(events, [{
    operation: "metadata",
    stage: "marker",
    code: "read_failed",
    sqlstate: "53300",
  }]);
  assert.equal(JSON.stringify(events).includes("secret"), false);
  key.fill(0);
});
