// HTTP fixtures preserve the transport promise boundary.
// deno-lint-ignore-file require-await
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createR2MetadataAuthorityClient,
  createR2MetadataExportClient,
} from "../r2-metadata-client.mjs";
import { R2_METADATA_PURPOSE } from "../r2-metadata-lease.mjs";

test("authority client pins role, resource, purpose and signed routes", async () => {
  const key = new Uint8Array(32).fill(17), seen = [];
  const client = createR2MetadataAuthorityClient({
    url: "https://authority.test",
    key,
    role: "sites",
    resourceId: "production-sites",
    fetcher: async (url, options) => {
      seen.push(url);
      assert.equal(options.redirect, "manual");
      const body = JSON.parse(options.body);
      assert.equal(body.resourceId, "production-sites");
      assert.equal(body.purpose, R2_METADATA_PURPOSE);
      assert(!Object.hasOwn(body, "maxRequests"));
      assert(/^[a-f0-9]{64}$/.test(options.headers["x-coordinator-signature"]));
      return Response.json({ allowed: true });
    },
  });
  const input = {
    operationId: "capacity-r2-client",
    resourceId: "production-sites",
    purpose: R2_METADATA_PURPOSE,
  };
  try {
    for (const method of ["reserve", "consume", "assert", "close"]) {
      await client[method]({
        ...input,
        action: "marker",
        sequence: 0,
        maxRequests: 99999,
      });
    }
    assert.deepEqual(
      seen.map((u) => new URL(u).pathname),
      ["reserve", "consume", "assert", "close"].map((m) =>
        "/r2-metadata/sites/" + m
      ),
    );
    await assert.rejects(() =>
      client.reserve({ ...input, resourceId: "staging-sites" })
    );
    assert.equal(seen.length, 4);
    client.dispose();
    await assert.rejects(() => client.reserve(input));
    assert.equal(seen.length, 4);
  } finally {
    client.dispose();
    key.fill(0);
  }
});
for (const mode of ["redirect", "denied", "json", "oversized"]) {
  test(
    "metadata client rejects " + mode + " without retry or provider reflection",
    async () => {
      let calls = 0;
      const key = new Uint8Array(32).fill(17);
      const client = createR2MetadataExportClient({
        url: "https://exporter.test",
        key,
        resourceId: "production-sites",
        issuerId: "synthetic",
        fetcher: async () => {
          calls++;
          if (mode === "redirect") {
            return new Response(null, {
              status: 302,
              headers: { location: "https://other.test" },
            });
          }
          if (mode === "denied") {
            return Response.json({ private: "secret-provider-body" }, {
              status: 403,
            });
          }
          return new Response(
            mode === "json" ? "secret-provider-body" : " ".repeat(17000),
          );
        },
      });
      try {
        await assert.rejects(
          () => client.scan({ operationId: "capacity-r2-client" }),
          (e) => !e.message.includes("secret-provider-body"),
        );
        assert.equal(calls, 1);
      } finally {
        client.dispose();
        key.fill(0);
      }
    },
  );
}
test("metadata denial retains only HTTP and an allowlisted public code", async () => {
  for (
    const [body, expected] of [[{
      status: "r2_metadata_protocol_denied",
      private: "secret-provider-body",
    }, "r2_metadata_protocol_denied"], [
      { code: "secret-provider-body" },
      "remote_details_suppressed",
    ]]
  ) {
    const client = createR2MetadataExportClient({
      url: "https://exporter.test",
      key: new Uint8Array(32).fill(17),
      resourceId: "production-sites",
      issuerId: "sites",
      fetcher: async () => Response.json(body, { status: 403 }),
    });
    try {
      await assert.rejects(
        () => client.scan({ operationId: "capacity-r2-diagnostic" }),
        (e) =>
          e.remoteStatus === 403 && e.remoteCode === expected &&
          !JSON.stringify(e).includes("secret-provider-body"),
      );
    } finally {
      client.dispose();
    }
  }
});
test("metadata client refuses endpoint secrets and role escalation before IO", () => {
  const key = new Uint8Array(32).fill(17);
  try {
    assert.throws(() =>
      createR2MetadataAuthorityClient({
        url: "https://authority.test",
        key,
        role: "sites",
        resourceId: "staging-sites",
      })
    );
    for (
      const url of [
        "http://authority.test",
        "https://user:password@authority.test",
        "https://authority.test/?query=1",
      ]
    ) {
      assert.throws(() =>
        createR2MetadataAuthorityClient({
          url,
          key,
          role: "sites",
          resourceId: "production-sites",
        })
      );
    }
  } finally {
    key.fill(0);
  }
});
