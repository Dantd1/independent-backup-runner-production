import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  installationPlan,
  installationPlanDigest,
  verifyInstallationFiles,
} from "./install.mjs";

const check = (ok, code) => {
  if (!ok) throw Object.assign(Error(code), { safeCode: code });
};
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
export async function prepareInstallation(
  bundleDirectory,
  target,
  outputDirectory,
  artifactSha256,
) {
  const base = await realpath(path.resolve(bundleDirectory));
  const requestedOutput = path.resolve(outputDirectory);
  const output = path.join(
    await realpath(path.dirname(requestedOutput)),
    path.basename(requestedOutput),
  );
  const platformKey = (p) => process.platform === "win32" ? p.toLowerCase() : p;
  const baseKey = platformKey(base), outputKey = platformKey(output);
  check(
    outputKey !== baseKey && !outputKey.startsWith(baseKey + path.sep) &&
      !baseKey.startsWith(outputKey + path.sep),
    "private_installation_directory_required",
  );
  check(
    /^[a-f0-9]{64}$/.test(artifactSha256 || ""),
    "review_artifact_digest_required",
  );
  const manifestBytes = await readFile(
    path.join(base, "package-manifest.json"),
  );
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  check(
    manifest.format === "generic-backup-public-review-v1" &&
      manifest.configurationIncluded === false &&
      manifest.credentialsIncluded === false,
    "generic_package_required",
  );
  await verifyInstallationFiles({ files: manifest.files }, base);
  const plan = {
    ...installationPlan(target),
    artifactSha256,
    publicManifestSha256: digest(manifestBytes),
    files: [],
  };
  await mkdir(output, { recursive: false });
  const runtime = path.join(output, "runtime");
  await mkdir(runtime);
  for (const file of manifest.files) {
    const dest = path.join(runtime, file.path);
    await mkdir(path.dirname(dest), { recursive: true });
    await copyFile(path.join(base, file.path), dest);
    plan.files.push(file);
  }
  const t = plan.target;
  check(
    /^[a-f0-9]{32}$/.test(t.kvNamespace || "") &&
      /^[a-z0-9-]+-production$/.test(t.r2Bucket || ""),
    "installation_binding_required",
  );
  const q = (s) => '"' + s.replaceAll('"', '""') + '"';
  const guard = `do $guard$ begin
 if not exists(select 1 from private.xfinder_environment where id=1 and environment='production' and project_ref='${t.projectRef}') then raise exception 'backup_installation_wrong_project'; end if;
 if current_setting('xfinder.backup_installation_authorization',true) is distinct from '${t.projectRef}:reviewed' then raise exception 'backup_installation_specific_authorization_required'; end if;
end $guard$;`;
  const generated = {
    "wrangler.production.json": JSON.stringify(
      {
        name: t.workerName,
        account_id: t.cfAccount,
        main: "scripts/backup/production-candidate/deployment/sites-worker.mjs",
        compatibility_date: "2026-08-29",
        compatibility_flags: ["nodejs_compat"],
        workers_dev: false,
        routes: [{
          pattern: new URL(t.sitesOrigin).hostname +
            "/internal/production-backup-export",
          zone_name: new URL(t.sitesOrigin).hostname,
        }],
        r2_buckets: [{ binding: "BACKUP_FILES", bucket_name: t.r2Bucket }],
        kv_namespaces: [{ binding: "BACKUP_STATE", id: t.kvNamespace }],
        vars: {
          BACKUP_EXPORT_ENABLED: "false",
          BACKUP_R2_BUCKET_NAME: t.r2Bucket,
          BACKUP_KV_NAMESPACE_ID: t.kvNamespace,
        },
      },
      null,
      2,
    ),
    "supabase/config.toml":
      '[functions.production-backup-export]\nverify_jwt = false\nentrypoint = "../scripts/backup/production-candidate/deployment/storage-entry.ts"\n',
    "roles.foundation.review.sql":
      `-- REVIEW ONLY. NOLOGIN; no password/credential is issued. Not a migration.
-- Requires separate DDL/release approval; the installer never executes this SQL.
begin;
${guard}
create role ${
        q(t.dumpRole)
      } nologin nosuperuser nocreatedb nocreaterole noreplication inherit bypassrls connection limit 2;
grant pg_read_all_data to ${q(t.dumpRole)};
alter role ${q(t.dumpRole)} set default_transaction_read_only=on;
alter role ${q(t.dumpRole)} set statement_timeout='10min';
alter role ${q(t.dumpRole)} set idle_in_transaction_session_timeout='15min';
create role ${
        q(t.exportRole)
      } nologin nosuperuser nocreatedb nocreaterole noreplication inherit bypassrls connection limit 2;
grant usage on schema storage,private to ${q(t.exportRole)};
grant select on storage.buckets,storage.objects,private.xfinder_environment to ${
        q(t.exportRole)
      };
alter role ${q(t.exportRole)} set default_transaction_read_only=on;
alter role ${q(t.exportRole)} set statement_timeout='15s';
commit;
`,
    "roles.rollback.review.sql":
      `-- REVIEW ONLY: stops only the two new logins. No DROP/data/keyring deletion.
begin;
${guard}
alter role ${q(t.dumpRole)} nologin;
alter role ${q(t.exportRole)} nologin;
commit;
`,
  };
  for (const [name, body] of Object.entries(generated)) {
    const file = path.join(runtime, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body, { encoding: "utf8", flag: "wx", mode: 0o600 });
    plan.files.push({
      path: name,
      bytes: Buffer.byteLength(body),
      sha256: digest(body),
    });
  }
  await writeFile(
    path.join(output, "installation-plan.json"),
    JSON.stringify(plan, null, 2),
    { flag: "wx", mode: 0o600 },
  );
  const approval = {
    approved: false,
    scope: null,
    reference: null,
    expiresAt: null,
    artifactSha256,
    installationPlanSha256: installationPlanDigest(plan),
    projectRef: t.projectRef,
    cfAccount: t.cfAccount,
    repository: t.repository,
    workerName: t.workerName,
    sitesOrigin: t.sitesOrigin,
    releaseVersion: t.releaseVersion ?? null,
    releaseApproval: null,
    previousStateRecorded: false,
    resourcesAbsentOrExactBaselineReviewed: false,
    exportersConfirmedDisabled: false,
    zeroIncrementalCostVerified: false,
  };
  await writeFile(
    path.join(output, "approval-template.json"),
    JSON.stringify(approval, null, 2),
    { flag: "wx", mode: 0o600 },
  );
  await writeFile(
    path.join(output, "escrow-proof-template.json"),
    JSON.stringify(
      {
        projectRef: t.projectRef,
        reference: null,
        independentCiphertextStored: false,
        recoveryVerified: false,
      },
      null,
      2,
    ),
    { flag: "wx", mode: 0o600 },
  );
  // No secret file is generated. Material will arrive only over protected stdin.
  await verifyInstallationFiles(plan, runtime);
  check((await lstat(runtime)).isDirectory(), "installation_directory_missing");
  return {
    status: "private_installation_prepared_not_authorized",
    files: plan.files.length,
    artifactSha256,
    installationPlanSha256: installationPlanDigest(plan),
  };
}
