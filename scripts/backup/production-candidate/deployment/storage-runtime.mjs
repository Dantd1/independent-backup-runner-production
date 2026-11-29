import {
  createReadExporter,
  createStorageExportSource,
  safeExportFailure,
} from "../exporters.mjs";
import { productionContract, validateBindings } from "../policy.mjs";
import { normalizeStorageRuntimeRequest } from "./storage-request.mjs";
import { createLeaseAuthorizer } from "../lease-authorizer.mjs";

export async function handleStorageBackupRequest(request, env, sqlFactory) {
  const recurring = env.BACKUP_RECURRING_ENABLED === "true";
  if (
    (env.BACKUP_EXPORT_ENABLED !== "true" && !recurring) ||
    (recurring && env.BACKUP_EXPORT_ENABLED === "true")
  ) {
    return new Response("Backup exporter disabled", { status: 503 });
  }
  let key, runtimeKey, sql, diagnosticStage = "runtime_init";
  try {
    const config = JSON.parse(env.BACKUP_EXPORT_CONFIG);
    const c = productionContract(config.anchors), p = c.production;
    validateBindings(c, config.observed);
    if (env.SUPABASE_URL !== `https://${p.projectRef}.supabase.co`) {
      throw Error();
    }
    const role = env.BACKUP_EXPORT_DB_ROLE;
    const direct =
      env.BACKUP_EXPORT_DB_HOST === `db.${p.projectRef}.supabase.co`;
    const pooler = /^[a-z0-9-]+\.pooler\.supabase\.com$/.test(
      env.BACKUP_EXPORT_DB_HOST || "",
    );
    if (
      !/^xfinder_backup_export_[a-z0-9_]{1,32}$/.test(role || "") ||
      (!direct && !pooler) ||
      !env.BACKUP_EXPORT_DB_PASSWORD ||
      !env.BACKUP_EXPORT_DB_CA?.includes("-----BEGIN CERTIFICATE-----") ||
      !/^[a-f0-9]{64}$/.test(env.BACKUP_EXPORT_HMAC_HEX || "") ||
      !(env.XFINDER_SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_ROLE_KEY)
    ) throw Error();
    key = Uint8Array.from(
      env.BACKUP_EXPORT_HMAC_HEX.match(/../g),
      (hex) => parseInt(hex, 16),
    );
    runtimeKey = new TextEncoder().encode(
      env.XFINDER_SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_ROLE_KEY,
    );
    sql = sqlFactory({
      host: env.BACKUP_EXPORT_DB_HOST,
      username: direct ? role : role + "." + p.projectRef,
      password: env.BACKUP_EXPORT_DB_PASSWORD,
      database: "postgres",
      port: 5432,
      max: 1,
      prepare: false,
      ssl: { ca: env.BACKUP_EXPORT_DB_CA, rejectUnauthorized: true },
      connect_timeout: 10,
      idle_timeout: 5,
      onnotice: () => {},
      connection: {
        default_transaction_read_only: "on",
        statement_timeout: "15000",
      },
    });
    const source = createStorageExportSource(config, { sql, runtimeKey });
    diagnosticStage = "request_normalization";
    return await createReadExporter(config, {
      kind: "storage",
      key,
      expiresAt: env.BACKUP_EXPORT_EXPIRES_AT,
      source,
      authorizeLease: recurring
        ? createLeaseAuthorizer(config, env, "storage")
        : undefined,
      onReadFailure: (diagnostic) =>
        console.info(
          JSON.stringify({ event: "backup_read_failure", ...diagnostic }),
        ),
    })(normalizeStorageRuntimeRequest(request, {
      publicUrl: env.SUPABASE_URL,
      projectRef: p.projectRef,
      functionId: config.observed.storageFunctionId,
      deploymentId: env.DENO_DEPLOYMENT_ID,
    }));
  } catch (error) {
    console.info(
      JSON.stringify({
        event: "backup_runtime_failure",
        ...safeExportFailure(error, diagnosticStage),
      }),
    );
    return Response.json({ error: "backup_export_unavailable" }, {
      status: 503,
    });
  } finally {
    key?.fill(0);
    runtimeKey?.fill(0);
    await sql?.end?.({ timeout: 2 }).catch(() => {});
  }
}
