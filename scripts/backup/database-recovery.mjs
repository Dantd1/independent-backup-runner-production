// Private recovery tooling: never publish credentials, restored SQL or diagnostics.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import process from "node:process";
import { DATABASE_CATALOG_SQL, requireSafe } from "./core.mjs";
import {
  productionContract,
  validateBindings,
} from "./production-candidate/policy.mjs";
import {
  compareManagedMetadata,
  configurationChecks,
  RESTRICTED_METADATA_SQL,
  restrictedAclSql,
  restrictedBootstrapSql,
  restrictedConfigurationSql,
} from "./production-candidate/restricted-dump.mjs";
// Keep recovery independent of source clients, credentials and network drivers.
const DATABASE_IMAGE = "public.ecr.aws/supabase/postgres:17.6.1.166";
const quote = (s) => '"' + s.replaceAll('"', '""') + '"';
const literal = (s) => "'" + s.replaceAll("'", "''") + "'";
export async function restoreDatabase(
  dump,
  context,
  progress = () => {},
  options = {},
) {
  requireSafe(
    context?.format === "xfinder-postgres-context-v1" &&
      context.environment === "staging" &&
      context.projectRef === "qlwmpfdvctjutstrfloo" &&
      context.counts?.length > 0 && context.roles?.length > 0 &&
      Buffer.from(dump.subarray(0, 5)).toString() === "PGDMP",
    "restore_scope_denied",
  );
  return restoreIsolatedDatabase(dump, context, progress, options);
}

// Separate production source boundary; the destination is always disposable,
// local, without network, and never the source project.
export async function restoreProductionDatabase(
  config,
  dump,
  context,
  progress = () => {},
  options = {},
) {
  const contract = productionContract(config.anchors);
  validateBindings(contract, config.observed);
  requireSafe(
    context?.format === "xfinder-postgres-context-v1" &&
      context.environment === "production" &&
      context.projectRef === contract.production.projectRef &&
      context.counts?.length > 0 && context.roles?.length > 0 &&
      Buffer.from(dump.subarray(0, 5)).toString() === "PGDMP",
    "production_restore_scope_denied",
  );
  return restoreIsolatedDatabase(dump, context, progress, options);
}

async function restoreIsolatedDatabase(dump, context, progress, options) {
  const databaseImage = options.databaseImage ?? DATABASE_IMAGE;
  requireSafe(
    [DATABASE_IMAGE, "public.ecr.aws/supabase/postgres:17.6.1.084"].includes(
      databaseImage,
    ),
    "restore_image_denied",
  );
  requireSafe(
    context.dumpProfile === undefined ||
      (context.dumpProfile === "restricted-v1" &&
        context.environment === "production" && context.managed),
    "restore_dump_profile_denied",
  );
  const restricted = context.dumpProfile === "restricted-v1";
  // Validate before creating any disposable target. All SQL stays inside it.
  const bootstrap = restricted ? restrictedBootstrapSql(context.managed) : "";
  const configuration = restricted
    ? restrictedConfigurationSql(context.managed)
    : "";
  const managedAcl = restricted ? restrictedAclSql(context.managed) : "";
  const name = "xfinder-db-recovery-" + randomUUID(), started = Date.now();
  let created = false;
  function command(args, input, text = true) {
    const r = spawnSync("docker", args, {
      input,
      windowsHide: true,
      encoding: text ? "utf8" : undefined,
      maxBuffer: 32 * 1024 * 1024,
      timeout: 180000,
    });
    if (r.status !== 0) {
      const safe = String(r.stderr).match(
        /(?:extension|role|schema|relation|type) "[a-zA-Z0-9_. -]+" (?:does not exist|already exists|is not available)|"[a-zA-Z0-9_. -]+" is an aggregate function/,
      )?.[0];
      const error = Error("restore_subprocess_failed");
      error.safeCode = "restore_subprocess_failed";
      error.safeDetail = safe;
      error.safeSqlState = String(r.stderr).match(
        /ERROR:\s+([0-9A-Z]{5})(?:\s|$)/m,
      )?.[1];
      throw error;
    }
    return text ? r.stdout.trim() : r.stdout;
  }
  const target = (sql, db = "xfinder_recovery") =>
    command([
      "exec",
      "-i",
      name,
      "psql",
      "-h",
      "/tmp",
      "-U",
      "postgres",
      "-d",
      db,
      "-XqAt",
      "-v",
      "ON_ERROR_STOP=1",
      "-v",
      "VERBOSITY=sqlstate",
    ], sql);
  try {
    progress("isolated_destination");
    const dockerContext = JSON.parse(command(["context", "inspect"]))[0];
    const localEndpoint = (value) =>
      typeof value === "string" &&
      (value.startsWith("npipe:////./pipe/") || value.startsWith("unix:///"));
    requireSafe(
      localEndpoint(dockerContext.Endpoints?.docker?.Host) &&
        (!process.env.DOCKER_HOST || localEndpoint(process.env.DOCKER_HOST)),
      "restore_remote_docker_denied",
    );
    command(["image", "inspect", databaseImage]);
    command([
      "run",
      "--pull=never",
      "--detach",
      "--name",
      name,
      "--network",
      "none",
      "--read-only",
      "--memory",
      "2g",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,size=1536m,mode=1777",
      "--user",
      "postgres",
      "--entrypoint",
      "bash",
      databaseImage,
      "-lc",
      "initdb -D /tmp/data --username=postgres --auth-local=trust --auth-host=reject >/tmp/init.log && exec postgres -D /tmp/data -c listen_addresses='" +
      (options.allowLoopbackServices === true && options.verifyRestored
        ? "127.0.0.1"
        : "") +
      "' -c unix_socket_directories=/tmp -c shared_preload_libraries=pg_cron,pg_net,pg_stat_statements -c cron.launch_active_jobs=off -c cron.database_name=xfinder_recovery" +
      (options.enableRealtime === true &&
          options.allowLoopbackServices === true && options.verifyRestored
        ? " -c wal_level=logical -c max_replication_slots=10 -c max_wal_senders=10"
        : ""),
    ]);
    created = true;
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        target("select 1", "postgres");
        ready = true;
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    requireSafe(ready, "restore_not_ready");
    const l = context.catalog.locale;
    requireSafe(l?.[2] === "i" && l[4] === "UTF8", "restore_locale_denied");
    target(
      `create database xfinder_recovery template template0 encoding ${
        literal(l[4])
      } lc_collate ${literal(l[0])} lc_ctype ${
        literal(l[1])
      } locale_provider icu icu_locale ${literal(l[3])}`,
      "postgres",
    );
    const flags = (r) =>
      ["super", "inherit", "createrole", "createdb", "replication", "bypassrls"]
        .map((flag) =>
          (r["rol" + flag] ? "" : "no") +
          (flag === "super" ? "superuser" : flag)
        ).join(" ");
    target(
      context.roles.map((r) =>
        `create role ${quote(r.rolname)} nologin ${flags(r)};`
      ).join("\n") + "\n" +
        context.memberships.map((r) =>
          `grant ${quote(r.parent)} to ${
            quote(r.member)
          } with admin ${r.admin_option},inherit ${r.inherit_option},set ${r.set_option};`
        ).join("\n"),
    );
    if (restricted) target(bootstrap);
    progress("restore_dump");
    // Pre-data creates application tables referenced by topology metadata.
    // Configuration then exists before data checks and post-data FK validation.
    for (
      const section of restricted
        ? ["pre-data", "data", "post-data"]
        : [undefined]
    ) {
      command(
        [
          "exec",
          "-i",
          name,
          "pg_restore",
          "-h",
          "/tmp",
          "-U",
          "postgres",
          "-d",
          "xfinder_recovery",
          "--single-transaction",
          "--exit-on-error",
          ...(section ? ["--section=" + section] : []),
        ],
        dump,
        false,
      );
      if (section === "pre-data") target(configuration);
    }
    if (restricted) target(managedAcl);
    if (restricted) {
      compareManagedMetadata(
        context.managed,
        JSON.parse(
          target("set search_path=pg_catalog;" + RESTRICTED_METADATA_SQL),
        ),
      );
      const canonical = (rows) =>
        JSON.stringify(
          rows.map((row) => JSON.stringify(Object.entries(row).sort())).sort(),
        );
      for (const item of configurationChecks(context.managed)) {
        requireSafe(
          canonical(JSON.parse(target(item.query))) ===
            canonical(item.expected),
          "restricted_restore_configuration_mismatch",
        );
      }
    }
    target(
      context.extensionFunctions.map((f) =>
        `alter function ${quote(f.nspname)}.${
          quote(f.proname)
        }(${f.arguments}) owner to ${quote(f.owner)};`
      ).join("\n"),
    );
    progress("verify_catalog_and_rows");
    let actual = JSON.parse(
      target(
        "set search_path=pg_catalog;set extra_float_digits=3;" +
          DATABASE_CATALOG_SQL,
      ),
    );
    // A bounded local investigation may repair the disposable target, but must
    // rerun the complete catalog comparison before any application checks.
    if (
      JSON.stringify(actual.extensions) !==
        JSON.stringify(context.catalog.extensions) &&
      typeof options.onExtensionMismatch === "function"
    ) {
      requireSafe(
        await options.onExtensionMismatch({
          container: name,
          expected: structuredClone(context.catalog.extensions),
          actual: structuredClone(actual.extensions),
        }) === "recheck",
        "restore_extension_investigation_not_resumed",
      );
      target(
        context.extensionFunctions.map((f) =>
          `alter function ${quote(f.nspname)}.${
            quote(f.proname)
          }(${f.arguments}) owner to ${quote(f.owner)};`
        ).join("\n"),
      );
      actual = JSON.parse(target(
        "set search_path=pg_catalog;set extra_float_digits=3;" +
          DATABASE_CATALOG_SQL,
      ));
    }
    let reparsed = 0;
    for (const row of context.catalog.constraints) {
      const other = actual.constraints.find((r) =>
        r.slice(0, 3).every((v, i) => v === row[i])
      );
      if (
        !other || row[3] === other[3] || !/^CHECK\s*\(/.test(row[3]) ||
        !/^CHECK\s*\(/.test(other[3])
      ) continue;
      const defs = JSON.parse(target(`begin;set local search_path=pg_catalog;
        create temp table xfinder_expected(like ${quote(row[0])}.${
        quote(row[1])
      }) on commit drop;
        create temp table xfinder_actual(like ${quote(row[0])}.${
        quote(row[1])
      }) on commit drop;
        alter table pg_temp.xfinder_expected add constraint xfinder_probe ${
        row[3]
      };
        alter table pg_temp.xfinder_actual add constraint xfinder_probe ${
        other[3]
      };
        select jsonb_build_array((select pg_get_constraintdef(oid) from pg_constraint where conrelid='pg_temp.xfinder_expected'::regclass and conname='xfinder_probe'),(select pg_get_constraintdef(oid) from pg_constraint where conrelid='pg_temp.xfinder_actual'::regclass and conname='xfinder_probe'));rollback;`));
      row[3] = defs[0];
      other[3] = defs[1];
      reparsed++;
    }
    for (const section of Object.keys(context.catalog)) {
      requireSafe(
        JSON.stringify(actual[section]) ===
          JSON.stringify(context.catalog[section]),
        "restore_catalog_mismatch_" + section,
      );
    }
    for (const table of context.counts) {
      requireSafe(
        target(
          `select count(*)::text from ${quote(table.schema)}.${
            quote(table.name)
          }`,
        ) === table.rows,
        "restore_rows_mismatch",
      );
    }
    const excluded = JSON.parse(
      target(
        "select coalesce(jsonb_agg(format('%I.%I',n.nspname,c.relname)),'[]') from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in ('vault','pgsodium','net','cron') and c.relkind='r'",
      ),
    );
    for (const table of excluded) {
      requireSafe(
        target("select count(*)::text from " + table) === "0",
        "excluded_data_present",
      );
    }
    const inspected = JSON.parse(command(["inspect", name]))[0];
    requireSafe(
      inspected.HostConfig.NetworkMode === "none" &&
        inspected.HostConfig.ReadonlyRootfs,
      "restore_isolation_failed",
    );
    // Run cross-resource checks before the isolated database is destroyed.
    const integration = options.verifyRestored
      ? await options.verifyRestored({ query: target, container: name })
      : undefined;
    return {
      ...(integration === undefined ? {} : { integration }),
      tablesVerified: context.counts.length,
      catalogSectionsVerified: Object.keys(actual),
      constraintReparseChecks: reparsed,
      rolesRestoredWithoutPasswords: context.roles.length,
      excludedTablesEmpty: excluded.length,
      destinationNetwork: "none",
      hostPlaintextFiles: false,
      restoreSeconds: Math.ceil((Date.now() - started) / 1000),
    };
  } finally {
    if (created) {
      requireSafe(
        /^xfinder-db-recovery-[a-f0-9-]{36}$/.test(name),
        "restore_cleanup_denied",
      );
      command(["rm", "--force", name]);
    }
  }
}
