import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  restoreDatabase,
  restoreProductionDatabase,
} from "../database-recovery.mjs";
import { productionContract, validateBindings } from "./policy.mjs";
import { requireSafe as check } from "./http.mjs";
import { STAGING_REHEARSAL as s } from "./staging-rehearsal.mjs";

function command(args, input) {
  const result = spawnSync("docker", args, {
    input,
    encoding: "utf8",
    windowsHide: true,
    timeout: 180000,
    maxBuffer: 65536,
  });
  check(result.status === 0, "staging_complete_native_docker_failed");
  return result.stdout.trim();
}
const literal = (value) => "'" + value.replaceAll("'", "''") + "'";

// Bound to the existing local/no-network restorer; no source or B2 credentials.
export async function restoreCompleteStagingNative(
  dump,
  context,
  transferFiles,
) {
  check(
    context?.environment === "staging" && context.projectRef === s.projectRef &&
      typeof transferFiles === "function",
    "staging_complete_native_scope_rejected",
  );
  return restoreNative(dump, context, transferFiles, restoreDatabase);
}

export async function restoreCompleteProductionNative(
  config,
  dump,
  context,
  transferFiles,
) {
  const contract = productionContract(config.anchors);
  validateBindings(contract, config.observed);
  check(
    context?.environment === "production" &&
      context.projectRef === contract.production.projectRef &&
      typeof transferFiles === "function",
    "production_complete_native_scope_rejected",
  );
  return restoreNative(
    dump,
    context,
    transferFiles,
    (...args) => restoreProductionDatabase(config, ...args),
  );
}

async function restoreNative(dump, context, transferFiles, restore) {
  check(
    !process.env.DOCKER_HOST && !process.env.DOCKER_CONTEXT,
    "staging_complete_native_remote_environment_denied",
  );
  const endpoint = command([
    "context",
    "inspect",
    "--format",
    "{{.Endpoints.docker.Host}}",
  ]);
  check(
    endpoint.startsWith("npipe:////./pipe/") || endpoint.startsWith("unix:///"),
    "staging_complete_native_local_docker_required",
  );
  let container, result;
  try {
    result = await restore(dump, context, () => {}, {
      verifyRestored: async ({ container: name, query }) => {
        check(
          /^xfinder-db-recovery-[a-f0-9-]{36}$/.test(name),
          "staging_complete_native_container_rejected",
        );
        container = name;
        const host = JSON.parse(
          command(["inspect", "--format", "{{json .HostConfig}}", container]),
        );
        check(
          host.NetworkMode === "none" && host.ReadonlyRootfs === true,
          "staging_complete_native_isolation_failed",
        );
        const root = "/tmp/xfinder-complete-" + randomUUID();
        command(["exec", container, "mkdir", "-m", "700", root]);
        let files = 0, storageLinks = 0;
        try {
          const summary = await transferFiles(async (bytes, meta) => {
            check(
              Buffer.isBuffer(bytes) &&
                ["storage", "r2", "kv"].includes(meta?.kind),
              "staging_complete_native_file_rejected",
            );
            // Sequential generated paths never include source names or shell input.
            const file = root + "/" + String(files);
            const digest = command([
              "exec",
              "-i",
              container,
              "sh",
              "-c",
              'umask 077; cat > "$1" && sha256sum "$1" && rm -f -- "$1"',
              "xfinder-file",
              file,
            ], bytes).split(/\s+/)[0];
            check(
              digest === createHash("sha256").update(bytes).digest("hex"),
              "staging_complete_native_file_integrity_failed",
            );
            if (meta.kind === "storage") {
              const { bucket, name: object } = meta.item ?? {};
              check(
                typeof bucket === "string" &&
                  /^[a-zA-Z0-9_-]{1,128}$/.test(bucket) &&
                  typeof object === "string" && object.length > 0 &&
                  object.length <= 4096 && !object.includes("\0"),
                "staging_complete_native_storage_identity_rejected",
              );
              check(
                query(
                  "select exists(select 1 from storage.objects where bucket_id=" +
                    literal(bucket) +
                    " and name=" + literal(object) + ")",
                ) === "t",
                "staging_complete_native_storage_link_missing",
              );
              storageLinks++;
            }
            files++;
            return true;
          });
          check(
            query("select count(*)::text from storage.objects") ===
              String(storageLinks),
            "complete_native_storage_catalog_incomplete",
          );
          return {
            ...summary,
            storageLinksVerified: storageLinks,
            serialFilesVerified: files,
            destinationNetwork: "none",
          };
        } finally {
          command(["exec", container, "rmdir", root]);
        }
      },
    });
  } finally {
    if (container) {
      check(
        command([
          "ps",
          "-a",
          "--filter",
          "name=^/" + container + "$",
          "--format",
          "{{.Names}}",
        ]) === "",
        "staging_complete_native_cleanup_unconfirmed",
      );
    }
  }
  return { ...result, destinationRemoved: true };
}
