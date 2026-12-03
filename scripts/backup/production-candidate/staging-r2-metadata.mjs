import { createR2MetadataAuthorityClient } from "./r2-metadata-client.mjs";
import {
  createR2MetadataExporter,
  R2_METADATA_PATH,
} from "./r2-metadata-exporter.mjs";
import { createR2MetadataScan } from "./r2-metadata-scan.mjs";
import {
  createStagingMetadataServiceFetcher,
  STAGING_METADATA_SERVICE_BINDING,
} from "./staging-metadata-service.mjs";

// Compose with the reviewed existing staging handler; never replace its keyring.
export function createStagingR2MetadataBridge(
  { legacyFetch, anchors, now = Date.now } = {},
) {
  if (typeof legacyFetch !== "function") {
    throw Error("staging_legacy_handler_required");
  }
  const reviewed = structuredClone(anchors);
  if (
    !reviewed ||
    !/^[a-z0-9][a-z0-9.-]{0,62}$/.test(reviewed.bucketName ?? "") ||
    !/^[a-f0-9]{32}$/.test(reviewed.kvNamespace ?? "") ||
    [reviewed.origin, reviewed.authorityOrigin].some((value) => {
      try {
        const url = new URL(value);
        return url.protocol !== "https:" || url.origin !== value ||
          !!url.username || !!url.password;
      } catch {
        return true;
      }
    })
  ) throw Error("staging_metadata_anchors_required");
  return async (request, env, ctx) => {
    if (new URL(request.url).pathname !== R2_METADATA_PATH) {
      return await legacyFetch(request, env, ctx);
    }
    const denied = () =>
      Response.json({ status: "r2_metadata_unavailable" }, {
        status: 503,
        headers: { "cache-control": "no-store" },
      });
    if (env.R2_METADATA_ENABLED !== "true") return denied();
    let key, authority, handler;
    try {
      if (
        env.ENVIRONMENT !== "staging" ||
        env.SOURCE_BUCKET_NAME !== reviewed.bucketName ||
        env.SOURCE_KV_ID !== reviewed.kvNamespace ||
        env.R2_METADATA_ORIGIN !== reviewed.origin ||
        env.BACKUP_METADATA_AUTHORITY_URL !== reviewed.authorityOrigin ||
        typeof env.BACKUP_METADATA_AUTHORITY_KEY !== "string" ||
        env.BACKUP_METADATA_AUTHORITY_KEY.length < 32
      ) return denied();
      const authorityExpiry = Date.parse(
        env.BACKUP_METADATA_AUTHORITY_EXPIRES_AT,
      );
      if (
        !(authorityExpiry > now()) || authorityExpiry - now() > 90 * 86400000
      ) return denied();
      // Reuse the existing staging budget identity in separate signature domains.
      // Never export or distribute the legacy file-reader keyring for metadata.
      key = new TextEncoder().encode(env.BACKUP_METADATA_AUTHORITY_KEY);
      const fetcher = createStagingMetadataServiceFetcher(
        env[STAGING_METADATA_SERVICE_BINDING],
        reviewed.authorityOrigin,
      );
      authority = createR2MetadataAuthorityClient({
        url: env.BACKUP_METADATA_AUTHORITY_URL,
        key,
        role: "staging",
        resourceId: "staging-sites",
        fetcher,
        now,
      });
      handler = createR2MetadataExporter({
        origin: env.R2_METADATA_ORIGIN,
        resourceId: "staging-sites",
        issuerId: "staging", // Existing identity role, not a new issuer/token ID.
        key,
        expiresAt: new Date(authorityExpiry).toISOString(),
        enabled: () => env.R2_METADATA_ENABLED === "true",
        now,
        scan: createR2MetadataScan({
          resourceId: "staging-sites",
          bucketName: env.SOURCE_BUCKET_NAME,
          environment: "staging",
          r2: env.SOURCE_R2,
          authority,
          now,
          // Legacy staging metadata attests configured bindings, not a stored KV marker.
          // Read-only provider preflight must verify the actual installed bindings.
          verifyMarker: () => ({
            environment: "staging",
            r2Bucket: env.SOURCE_BUCKET_NAME,
          }),
        }),
      });
      return await handler(request);
    } catch {
      return denied();
    } finally {
      handler?.close();
      authority?.dispose();
      key?.fill(0);
    }
  };
}
