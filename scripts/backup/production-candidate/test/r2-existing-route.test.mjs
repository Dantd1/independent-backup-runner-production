import test from "node:test";
import assert from "node:assert/strict";
import { createR2MetadataExporter } from "../r2-metadata-exporter.mjs";
import { createR2MetadataExportClient } from "../r2-metadata-client.mjs";
import {
  R2_METADATA_ENDPOINTS,
  R2_METADATA_PATH,
  R2_METADATA_SELECTOR,
  R2_METADATA_SELECTOR_HEADER,
  R2_PRODUCTION_METADATA_PATH,
  reviewR2EndpointRouting,
} from "../r2-metadata-endpoints.mjs";
test("production uses the existing exact route and keeps workers.dev disabled", () => {
  const input = {
    role: "production",
    worker: "xfinder-backup-export-production",
    subdomain: { enabled: false },
    routes: [{
      pattern: "xfindersites.fun" + R2_PRODUCTION_METADATA_PATH,
      script: "xfinder-backup-export-production",
    }],
  };
  assert.equal(
    reviewR2EndpointRouting(input).origin,
    R2_METADATA_ENDPOINTS.production.origin,
  );
  for (
    const mutation of [
      (x) => x.routes = [],
      (x) => x.routes[0].pattern += "*",
      (x) => x.routes[0].script = "public-sites",
      (x) => x.subdomain.enabled = true,
    ]
  ) {
    const copy = structuredClone(input);
    mutation(copy);
    assert.throws(() => reviewR2EndpointRouting(copy));
  }
});
test("staging requires its existing enabled subdomain", () => {
  assert.equal(
    reviewR2EndpointRouting({
      role: "staging",
      worker: "xfinder-backup-export-staging",
      subdomain: { enabled: true },
    }).path,
    R2_METADATA_PATH,
  );
  assert.throws(() =>
    reviewR2EndpointRouting({
      role: "staging",
      worker: "xfinder-backup-export-staging",
      subdomain: { enabled: false },
    })
  );
});
for (
  const mode of [
    "success",
    "missing-selector",
    "wrong-selector",
    "wrong-signed-path",
    "query",
    "wrong-origin",
    "legacy-signature",
    "disabled",
  ]
) {
  test("signed existing-route transport " + mode, async () => {
    const key = new Uint8Array(32).fill(17);
    let scans = 0;
    const handler = createR2MetadataExporter({
      origin: "https://xfindersites.fun",
      endpointPath: R2_PRODUCTION_METADATA_PATH,
      resourceId: "production-sites",
      issuerId: "sites",
      key,
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
      enabled: () => mode !== "disabled",
      scan: () => {
        scans++;
        return {
          executed: true,
          status: "r2_metadata_traversal_complete",
          resourceId: "production-sites",
          fileBodiesRead: false,
          objectNamesReturned: false,
          policyAdmitted: false,
        };
      },
    });
    const client = createR2MetadataExportClient({
      url: "https://xfindersites.fun",
      endpointPath: mode === "wrong-signed-path"
        ? R2_METADATA_PATH
        : R2_PRODUCTION_METADATA_PATH,
      resourceId: "production-sites",
      issuerId: "sites",
      key,
      fetcher: async (url, init) => {
        const headers = new Headers(init.headers);
        const target = new URL(url);
        if (mode === "missing-selector") {
          headers.delete(R2_METADATA_SELECTOR_HEADER);
        }
        if (mode === "wrong-selector") {
          headers.set(R2_METADATA_SELECTOR_HEADER, "legacy-files");
        }
        if (mode === "wrong-signed-path") {
          target.pathname = R2_PRODUCTION_METADATA_PATH;
          headers.set(R2_METADATA_SELECTOR_HEADER, R2_METADATA_SELECTOR);
        }
        if (mode === "query") {
          target.search = "?mode=metadata";
        }
        if (mode === "wrong-origin") target.hostname = "another.invalid";
        if (mode === "legacy-signature") {
          const k = await crypto.subtle.importKey(
            "raw",
            key,
            { name: "HMAC", hash: "SHA-256" },
            false,
            ["sign"],
          );
          const sig = new Uint8Array(
            await crypto.subtle.sign(
              "HMAC",
              k,
              new TextEncoder().encode(
                headers.get("x-r2-capacity-time") + "\n" + init.body,
              ),
            ),
          );
          headers.set(
            "x-r2-capacity-signature",
            [...sig].map((x) => x.toString(16).padStart(2, "0")).join(""),
          );
        }
        return await handler(new Request(target, { ...init, headers }));
      },
    });
    try {
      if (mode === "success") {
        await client.scan({ operationId: "capacity-r2-existing-route" });
      } else {await assert.rejects(
          client.scan({ operationId: "capacity-r2-existing-route" }),
        );}
      assert.equal(scans, mode === "success" ? 1 : 0);
    } finally {
      client.dispose();
      handler.close();
      key.fill(0);
    }
  });
}
test("staging cannot adopt the production legacy transport path", () => {
  assert.throws(() =>
    createR2MetadataExportClient({
      url: "https://staging.invalid",
      endpointPath: R2_PRODUCTION_METADATA_PATH,
      resourceId: "staging-sites",
      issuerId: "staging",
      key: new Uint8Array(43),
    })
  );
});
