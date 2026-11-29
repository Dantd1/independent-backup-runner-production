import { createReadExporter, createSitesExportSource } from "../exporters.mjs";
import { productionContract } from "../policy.mjs";
import { createLeaseAuthorizer } from "../lease-authorizer.mjs";

export default {
  async fetch(request, env) {
    const recurring = env.BACKUP_RECURRING_ENABLED === "true";
    if (
      (env.BACKUP_EXPORT_ENABLED !== "true" && !recurring) ||
      (recurring && env.BACKUP_EXPORT_ENABLED === "true")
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
