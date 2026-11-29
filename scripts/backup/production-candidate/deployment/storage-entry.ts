// Standalone deployment entry must retain the reviewed exact dependency pin.
// deno-lint-ignore no-import-prefix
import postgres from "npm:postgres@3.4.7";
import { handleStorageBackupRequest } from "./storage-runtime.mjs";

// Review artifact only; not installed under functions/ or deployed.
Deno.serve((request) =>
  handleStorageBackupRequest(request, {
    BACKUP_EXPORT_ENABLED: Deno.env.get("BACKUP_EXPORT_ENABLED"),
    BACKUP_RECURRING_ENABLED: Deno.env.get("BACKUP_RECURRING_ENABLED"),
    BACKUP_LEASE_AUTHORITY_URL: Deno.env.get("BACKUP_LEASE_AUTHORITY_URL"),
    BACKUP_EXPORT_CONFIG: Deno.env.get("BACKUP_EXPORT_CONFIG"),
    BACKUP_EXPORT_DB_HOST: Deno.env.get("BACKUP_EXPORT_DB_HOST"),
    BACKUP_EXPORT_DB_ROLE: Deno.env.get("BACKUP_EXPORT_DB_ROLE"),
    BACKUP_EXPORT_DB_PASSWORD: Deno.env.get("BACKUP_EXPORT_DB_PASSWORD"),
    BACKUP_EXPORT_DB_CA: Deno.env.get("BACKUP_EXPORT_DB_CA"),
    BACKUP_EXPORT_HMAC_HEX: Deno.env.get("BACKUP_EXPORT_HMAC_HEX"),
    BACKUP_EXPORT_EXPIRES_AT: Deno.env.get("BACKUP_EXPORT_EXPIRES_AT"),
    SUPABASE_SERVICE_ROLE_KEY: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"),
    XFINDER_SUPABASE_SERVICE_ROLE_KEY: Deno.env.get(
      "XFINDER_SUPABASE_SERVICE_ROLE_KEY",
    ),
    SUPABASE_URL: Deno.env.get("SUPABASE_URL"),
    DENO_DEPLOYMENT_ID: Deno.env.get("DENO_DEPLOYMENT_ID"),
  }, postgres)
);
