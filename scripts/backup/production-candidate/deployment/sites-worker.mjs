import { createReadExporter, createSitesExportSource } from "../exporters.mjs";
import { productionContract } from "../policy.mjs";
import { createLeaseAuthorizer } from "../lease-authorizer.mjs";
import { createR2MetadataAuthorityClient } from "../r2-metadata-client.mjs";
import { createR2MetadataScan } from "../r2-metadata-scan.mjs";
import {
  createR2MetadataExporter,
  R2_METADATA_PATH,
} from "../r2-metadata-exporter.mjs";
import {
  R2_METADATA_SELECTOR,
  R2_METADATA_SELECTOR_HEADER,
  R2_PRODUCTION_METADATA_PATH,
} from "../r2-metadata-endpoints.mjs";

export default {
  async fetch(request, env) {
    const pathname = new URL(request.url).pathname;
    const routedMetadata = pathname === R2_PRODUCTION_METADATA_PATH &&
      request.headers.get(R2_METADATA_SELECTOR_HEADER) === R2_METADATA_SELECTOR;
    const metadata = pathname === R2_METADATA_PATH || routedMetadata;
    if (metadata && env.R2_METADATA_ENABLED !== "true") {
      return new Response("Metadata exporter disabled", { status: 503 });
    }
    const recurring = env.BACKUP_RECURRING_ENABLED === "true";
    if (
      !metadata && ((env.BACKUP_EXPORT_ENABLED !== "true" && !recurring) ||
        (recurring && env.BACKUP_EXPORT_ENABLED === "true"))
    ) {
      return new Response("Backup exporter disabled", { status: 503 });
    }
    let key;
    try {
      const config = JSON.parse(env.BACKUP_EXPORT_CONFIG);
      const p = productionContract(config.anchors).production;
      if (
        env.BACKUP_R2_BUCKET_NAME !== p.r2Bucket ||
        env.BACKUP_KV_NAMESPACE_ID !== p.kvNamespace ||
        !/^[a-f0-9]{64}$/.test(env.BACKUP_EXPORT_HMAC_HEX || "")
      ) throw Error();
      key = Uint8Array.from(
        env.BACKUP_EXPORT_HMAC_HEX.match(/../g),
        (hex) => parseInt(hex, 16),
      );
      const source = createSitesExportSource(config, {
        r2: env.BACKUP_FILES,
        kv: env.BACKUP_STATE,
      });
      if (metadata) {
        const url = config.observed?.leaseAuthorityOrigin;
        if (env.BACKUP_LEASE_AUTHORITY_URL !== url) throw Error();
        const authority = createR2MetadataAuthorityClient({
          url,
          role: "sites",
          resourceId: "production-sites",
          key: new TextEncoder().encode(
            env.BACKUP_LEASE_AUTHORITY_KEY ?? env.BACKUP_EXPORT_HMAC_HEX,
          ),
        });
        let handler;
        try {
          handler = createR2MetadataExporter({
            // Reuse the existing backup route without changing legacy source configuration.
            origin: env.R2_METADATA_ORIGIN,
            endpointPath: routedMetadata
              ? R2_PRODUCTION_METADATA_PATH
              : R2_METADATA_PATH,
            resourceId: "production-sites",
            issuerId: "sites", // Existing authority role; legacy reader ID is unchanged.
            key,
            expiresAt: env.BACKUP_EXPORT_EXPIRES_AT,
            enabled: () => env.R2_METADATA_ENABLED === "true",
            scan: createR2MetadataScan({
              resourceId: "production-sites",
              bucketName: p.r2Bucket,
              environment: "production",
              r2: env.BACKUP_FILES,
              verifyMarker: source.verify,
              authority,
            }),
          });
          return await handler(request);
        } finally {
          handler?.close();
          authority.dispose();
        }
      }
      return await createReadExporter(config, {
        kind: "sites",
        key,
        expiresAt: env.BACKUP_EXPORT_EXPIRES_AT,
        source,
        includeConfigurationMetadata: true,
        authorizeLease: recurring
          ? createLeaseAuthorizer(config, env, "sites")
          : undefined,
      })(request);
    } catch {
      return Response.json({ error: "backup_export_unavailable" }, {
        status: 503,
      });
    } finally {
      key?.fill(0);
    }
  },
};
