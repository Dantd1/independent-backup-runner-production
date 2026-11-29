import {
  productionContract,
  productionSitesOrigin,
  validateBindings,
} from "../policy.mjs";

// Render reviewable artifacts only. This module has no subprocess/network APIs.
export function renderProductionDeployment(config) {
  const c = productionContract(config.anchors);
  validateBindings(c, config.observed);
  const p = c.production;
  const runtimeInputPolicy = {
    defaultEnabled: false,
    configurationFile: "exporter-config.json",
    storage: {
      plainDefaults: {
        BACKUP_EXPORT_ENABLED: "false",
        BACKUP_RECURRING_ENABLED: "false",
      },
      metadataInputs: [
        "BACKUP_EXPORT_CONFIG",
        "BACKUP_EXPORT_EXPIRES_AT",
        "BACKUP_EXPORT_DB_HOST",
        "BACKUP_EXPORT_DB_ROLE",
        "BACKUP_EXPORT_DB_CA",
        "BACKUP_LEASE_AUTHORITY_URL",
      ],
      protectedInputs: ["BACKUP_EXPORT_HMAC_HEX", "BACKUP_EXPORT_DB_PASSWORD"],
      platformInputs: ["SUPABASE_URL", "DENO_DEPLOYMENT_ID"],
      observedMetadata: ["storageFunctionId"],
      runtimeKeyAlternatives: [
        "XFINDER_SUPABASE_SERVICE_ROLE_KEY",
        "SUPABASE_SERVICE_ROLE_KEY",
      ],
      runtimeKeyConsumer: "Storage exporter only; never the GitHub runner",
      runtimeKeyProvisioning:
        "Reuse existing server key; SUPABASE_SERVICE_ROLE_KEY is platform-provided; no rotation or new copy to the runner",
      databaseRolePattern: "^xfinder_backup_export_[a-z0-9_]{1,32}$",
      databasePort: 5432,
      databaseTls: "verify-full",
    },
    sites: {
      plainDefaults: {
        BACKUP_EXPORT_ENABLED: "false",
        BACKUP_RECURRING_ENABLED: "false",
        BACKUP_R2_BUCKET_NAME: p.r2Bucket,
        BACKUP_KV_NAMESPACE_ID: p.kvNamespace,
      },
      metadataInputs: [
        "BACKUP_EXPORT_CONFIG",
        "BACKUP_EXPORT_EXPIRES_AT",
        "BACKUP_LEASE_AUTHORITY_URL",
      ],
      protectedInputs: ["BACKUP_EXPORT_HMAC_HEX"],
      bindings: {
        BACKUP_FILES: { type: "r2_bucket", bucketName: p.r2Bucket },
        BACKUP_STATE: { type: "kv_namespace", namespaceId: p.kvNamespace },
      },
      requiredEnvironmentMarker: "backup:environment",
    },
    sharedRequirements: [
      "Separate storage/sites HMACs and staging/production credentials",
      "No new credential until independent encrypted escrow and recovery are ready",
      "Keep disabled until actual bindings, identity, scope, expiry and signed read probes pass",
      "Dedicated global reader selected for review only; installation and effective capability approval remain separate",
    ],
  };
  return {
    format: "xfinder-production-backup-deployment-v1",
    enabled: false,
    runtimeInputPolicy,
    files: {
      "exporter-runtime-inputs.json": JSON.stringify(
        runtimeInputPolicy,
        null,
        2,
      ),
      "exporter-config.json": JSON.stringify(
        { anchors: config.anchors, observed: config.observed },
        null,
        2,
      ),
      "wrangler.production.json": JSON.stringify(
        {
          name: "xfinder-backup-export-production",
          account_id: p.cfAccount,
          main:
            "scripts/backup/production-candidate/deployment/sites-worker.mjs",
          compatibility_date: "2026-08-29",
          compatibility_flags: ["nodejs_compat"],
          workers_dev: false,
          routes: [{
            pattern: new URL(productionSitesOrigin(p)).hostname +
              "/internal/production-backup-export",
            zone_name: new URL(productionSitesOrigin(p)).hostname,
          }],
          r2_buckets: [{ binding: "BACKUP_FILES", bucket_name: p.r2Bucket }],
          kv_namespaces: [{ binding: "BACKUP_STATE", id: p.kvNamespace }],
          vars: {
            BACKUP_EXPORT_ENABLED: "false",
            BACKUP_RECURRING_ENABLED: "false",
            BACKUP_R2_BUCKET_NAME: p.r2Bucket,
            BACKUP_KV_NAMESPACE_ID: p.kvNamespace,
          },
        },
        null,
        2,
      ),
      "supabase-function-config.toml":
        '[functions.production-backup-export]\nverify_jwt = false\nentrypoint = "./scripts/backup/production-candidate/deployment/storage-entry.ts"\n',
      "sites-environment-marker.json": JSON.stringify({
        environment: "production",
        r2Bucket: p.r2Bucket,
        kvNamespace: p.kvNamespace,
      }),
    },
    runtimeInputs: {
      storage: [
        "BACKUP_EXPORT_ENABLED",
        "BACKUP_RECURRING_ENABLED",
        "BACKUP_LEASE_AUTHORITY_URL",
        "BACKUP_EXPORT_CONFIG",
        "BACKUP_EXPORT_HMAC_HEX",
        "BACKUP_EXPORT_EXPIRES_AT",
        "BACKUP_EXPORT_DB_HOST",
        "BACKUP_EXPORT_DB_ROLE",
        "BACKUP_EXPORT_DB_PASSWORD",
        "BACKUP_EXPORT_DB_CA",
        "SUPABASE_SERVICE_ROLE_KEY",
        "XFINDER_SUPABASE_SERVICE_ROLE_KEY",
        "SUPABASE_URL",
        "DENO_DEPLOYMENT_ID",
      ],
      sites: [
        "BACKUP_EXPORT_ENABLED",
        "BACKUP_RECURRING_ENABLED",
        "BACKUP_LEASE_AUTHORITY_URL",
        "BACKUP_R2_BUCKET_NAME",
        "BACKUP_KV_NAMESPACE_ID",
        "BACKUP_EXPORT_CONFIG",
        "BACKUP_EXPORT_HMAC_HEX",
        "BACKUP_EXPORT_EXPIRES_AT",
      ],
      capture: [
        "PRODUCTION_STORAGE_HMAC_HEX",
        "PRODUCTION_SITES_HMAC_HEX",
        "PRODUCTION_B2_READER",
        "PRODUCTION_B2_WRITER",
        "PRODUCTION_DB_HOST",
        "PRODUCTION_DB_USER",
        "PRODUCTION_DB_PASSWORD",
        "PRODUCTION_DB_CA_FILE",
        "PRODUCTION_PG_DUMP",
      ],
      recovery: ["PRODUCTION_RECOVERY_IDENTITY", "PRODUCTION_B2_READER"],
    },
    writesRequiringDeploymentApproval: [
      "new dedicated Edge Function",
      "new dedicated Worker and exact internal route",
      "backup:environment marker in production Sites KV",
      "new role and credentials",
      "new exporter secrets/activation flags, with existing platform keys reused only in the exporter",
      "B2 bucket and Object Lock",
      "dedicated executor",
    ],
    sourceApplicationDeploymentIncluded: false,
    scheduleEnabled: false,
    monitorEnabled: false,
  };
}
