import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import {
  assertMetadataOnly,
  productionContract,
  productionSitesOrigin,
  validateBindings,
} from "../policy.mjs";

const check = (ok, code) => {
  if (!ok) throw Object.assign(Error(code), { safeCode: code });
};
export function installationPlan(target) {
  assertMetadataOnly(target);
  check(
    target?.environment === "production" &&
      /^[a-z]{20}$/.test(target.projectRef || "") &&
      /^[a-f0-9]{32}$/.test(target.cfAccount || "") &&
      /^[a-z0-9-]+\/[a-z0-9-]+$/i.test(target.repository || "") &&
      target.repository !== target.stagingRepository &&
      target.projectRef !== target.stagingProjectRef &&
      target.workerName === "xfinder-backup-export-production" &&
      /^xfinder_backup_dump_[a-z0-9_]{1,32}$/.test(target.dumpRole || "") &&
      /^xfinder_backup_export_[a-z0-9_]{1,32}$/.test(target.exportRole || "") &&
      target.dumpRole !== target.exportRole &&
      typeof target.sitesOrigin === "string",
    "installation_target_rejected",
  );
  const origin = productionSitesOrigin(target);
  return {
    format: "backup-installation-review-v1",
    target: { ...target, sitesOrigin: origin },
    actions: [
      "publish-generic",
      "deploy-disabled-code",
      "install-escrowed-inputs",
    ],
    defaults: {
      exportEnabled: false,
      scheduleEnabled: false,
      monitorEnabled: false,
    },
    issuesCredentials: false,
    databaseDDLAutomaticallyExecuted: false,
    approvalRequired: true,
  };
}
export function installationPlanDigest(plan) {
  assertMetadataOnly(plan);
  return createHash("sha256").update(JSON.stringify(plan)).digest("hex");
}
export async function verifyInstallationFiles(plan, directory) {
  check(
    Array.isArray(plan.files) && plan.files.length > 0,
    "installation_file_manifest_required",
  );
  const root = path.resolve(directory);
  for (const entry of plan.files) {
    check(
      typeof entry.path === "string" && !entry.path.includes("\\") &&
        !entry.path.split("/").some((p) => p === ".." || !p) &&
        !path.isAbsolute(entry.path) && /^[a-f0-9]{64}$/.test(entry.sha256),
      "installation_file_path_rejected",
    );
    const file = path.resolve(root, entry.path);
    check(file.startsWith(root + path.sep), "installation_file_path_rejected");
    // Check every component so a symlinked parent cannot escape the private root.
    let part = root;
    for (const segment of entry.path.split("/")) {
      part = path.join(part, segment);
      check(
        !(await lstat(part)).isSymbolicLink(),
        "installation_symlink_rejected",
      );
    }
    const bytes = await readFile(file);
    check(
      bytes.length === entry.bytes &&
        createHash("sha256").update(bytes).digest("hex") === entry.sha256,
      "installation_file_integrity_rejected",
    );
  }
}
function authorize(plan, approval, scope, now, artifactSha256) {
  installationPlan(plan.target);
  check(
    /^[a-f0-9]{64}$/.test(artifactSha256 || "") &&
      approval?.approved === true && approval.scope === scope &&
      approval.artifactSha256 === artifactSha256 &&
      approval.installationPlanSha256 === installationPlanDigest(plan) &&
      approval.projectRef === plan.target.projectRef &&
      approval.cfAccount === plan.target.cfAccount &&
      approval.repository === plan.target.repository &&
      approval.workerName === plan.target.workerName &&
      approval.sitesOrigin === plan.target.sitesOrigin &&
      typeof approval.reference === "string" && approval.reference.length > 0 &&
      Date.parse(approval.expiresAt) > now &&
      Date.parse(approval.expiresAt) - now <= 1800000 &&
      approval.zeroIncrementalCostVerified === true,
    "installation_specific_approval_required",
  );
  if (scope !== "publish-generic") {
    check(
      typeof approval.releaseVersion === "string" &&
        /^\d+\.\d+\.\d+$/.test(approval.releaseVersion) &&
        (!plan.target.releaseVersion ||
          approval.releaseVersion === plan.target.releaseVersion) &&
        approval.releaseApproval ===
          "Aprovar producao v" + approval.releaseVersion &&
        approval.previousStateRecorded === true,
      "installation_release_and_rollback_review_required",
    );
  }
}
export function verifyInputApproval(
  plan,
  approval,
  { artifactSha256, escrowProof, now = Date.now() },
) {
  authorize(plan, approval, "install-escrowed-inputs", now, artifactSha256);
  check(
    escrowProof?.independentCiphertextStored === true &&
      escrowProof.recoveryVerified === true &&
      escrowProof.projectRef === plan.target.projectRef &&
      typeof escrowProof.reference === "string" &&
      escrowProof.reference.length > 0,
    "installation_escrow_recovery_required",
  );
  check(
    approval.exportersConfirmedDisabled === true,
    "installation_exporters_must_remain_disabled",
  );
}
// stdout/stderr may contain credentials or provider diagnostics. Never forward them.
export function executePrivate(
  { executable, args, cwd, stdin, env, timeoutMs = 120000 },
) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd,
      env: env ?? process.env,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdin.on("error", () => {});
    child.on("error", () => {
      clearTimeout(timer);
      reject(Error("private_command_failed"));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(Error("private_command_failed"));
    });
    child.stdin.end(stdin);
  });
}
async function runSteps(steps, execute, progress, expiresAt, clock) {
  const completed = [];
  for (const step of steps) {
    try {
      const remaining = expiresAt - clock();
      check(
        Number.isFinite(remaining) && remaining > 0,
        "installation_window_expired",
      );
      await execute({
        ...step.command,
        timeoutMs: Math.max(
          1,
          Math.min(step.command.timeoutMs ?? 120000, remaining),
        ),
      });
      completed.push(step.id);
      await progress({ status: "step_completed", id: step.id });
    } catch {
      // No retry: a timeout may follow a successful provider write.
      await progress({
        status: "stopped_inspect_before_retry",
        completed,
        pending: step.id,
      });
      throw Object.assign(Error("installation_stopped_inspect_before_retry"), {
        safeCode: "installation_stopped_inspect_before_retry",
      });
    }
  }
  return completed;
}
export async function publishGeneric(plan, approval, {
  artifactSha256,
  directory,
  now = Date.now(),
  execute = executePrivate,
  progress = async () => {},
  clock = Date.now,
} = {}) {
  authorize(plan, approval, "publish-generic", now, artifactSha256);
  const manifestBytes = await readFile(
    path.join(directory, "package-manifest.json"),
  );
  check(
    createHash("sha256").update(manifestBytes).digest("hex") ===
      plan.publicManifestSha256,
    "publication_manifest_not_reviewed",
  );
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  check(
    manifest.format === "generic-backup-public-review-v1" &&
      manifest.configurationIncluded === false &&
      manifest.credentialsIncluded === false,
    "generic_package_required",
  );
  await verifyInstallationFiles({ files: manifest.files }, directory);
  let existingGit = false;
  try {
    await lstat(path.join(directory, ".git"));
    existingGit = true;
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  check(!existingGit, "publication_existing_git_inspect_before_retry");
  const cmd = (id, executable, args) => ({
    id,
    command: { executable, args, cwd: directory },
  });
  const completed = await runSteps(
    [
      cmd("local_automation_branch", "git", [
        "init",
        "--initial-branch=automation",
      ]),
      cmd("stage_manifest_only", "git", [
        "add",
        "--",
        ...manifest.files.map((f) => f.path),
        "package-manifest.json",
      ]),
      cmd("commit_generic_code", "git", [
        "-c",
        "commit.gpgsign=false",
        "-c",
        "user.name=Backup package",
        "-c",
        "user.email=backup-package@users.noreply.github.com",
        "commit",
        "-m",
        "chore: publish reviewed generic backup runner",
      ]),
      cmd("publish_public_repository", "gh", [
        "repo",
        "create",
        plan.target.repository,
        "--public",
        "--source",
        ".",
        "--remote",
        "origin",
        "--push",
      ]),
      {
        id: "create_empty_branch_limited_environment",
        command: {
          executable: "gh",
          cwd: directory,
          args: [
            "api",
            "--method",
            "PUT",
            `repos/${plan.target.repository}/environments/backup-production`,
            "--input",
            "-",
          ],
          stdin: Buffer.from(
            JSON.stringify({
              deployment_branch_policy: {
                protected_branches: false,
                custom_branch_policies: true,
              },
            }),
          ),
        },
      },
      {
        id: "limit_environment_to_automation_branch",
        command: {
          executable: "gh",
          cwd: directory,
          args: [
            "api",
            "--method",
            "POST",
            `repos/${plan.target.repository}/environments/backup-production/deployment-branch-policies`,
            "--input",
            "-",
          ],
          stdin: Buffer.from(
            JSON.stringify({ name: "automation", type: "branch" }),
          ),
        },
      },
      cmd("publication_capture_gate_closed", "gh", [
        "variable",
        "set",
        "PRODUCTION_BACKUP_REVIEW_APPROVED",
        "--body",
        "false",
        "--repo",
        plan.target.repository,
      ]),
      cmd("publication_cost_gate_closed", "gh", [
        "variable",
        "set",
        "PRODUCTION_BACKUP_ZERO_COST_VERIFIED",
        "--body",
        "false",
        "--repo",
        plan.target.repository,
      ]),
    ],
    execute,
    progress,
    Date.parse(approval.expiresAt),
    clock,
  );
  return {
    status: "generic_publication_submitted_repository_verification_pending",
    completed,
    captureEnabled: false,
  };
}
export async function installDisabledCode(plan, approval, {
  artifactSha256,
  directory,
  node,
  wrangler,
  now = Date.now(),
  execute = executePrivate,
  progress = async () => {},
  clock = Date.now,
  verify = verifyInstallationFiles,
} = {}) {
  authorize(plan, approval, "deploy-disabled-code", now, artifactSha256);
  check(
    approval.resourcesAbsentOrExactBaselineReviewed === true &&
      approval.exportersConfirmedDisabled === true &&
      directory && node && wrangler,
    "installation_code_inputs_required",
  );
  await verify(plan, directory);
  const t = plan.target;
  const step = (id, executable, args) => ({
    id,
    command: { executable, args, cwd: directory },
  });
  const completed = await runSteps(
    [
      step("github_capture_gate_closed", "gh", [
        "variable",
        "set",
        "PRODUCTION_BACKUP_REVIEW_APPROVED",
        "--body",
        "false",
        "--repo",
        t.repository,
      ]),
      step("github_cost_gate_closed", "gh", [
        "variable",
        "set",
        "PRODUCTION_BACKUP_ZERO_COST_VERIFIED",
        "--body",
        "false",
        "--repo",
        t.repository,
      ]),
      step("supabase_dedicated_exporter", "supabase", [
        "functions",
        "deploy",
        "production-backup-export",
        "--project-ref",
        t.projectRef,
        "--no-verify-jwt",
        "--workdir",
        directory,
      ]),
      step("cloudflare_disabled_exporter", node, [
        wrangler,
        "deploy",
        "--config",
        "wrangler.production.json",
      ]),
    ],
    execute,
    progress,
    Date.parse(approval.expiresAt),
    clock,
  );
  return {
    status: "code_installed_disabled_verification_pending",
    completed,
    captureEnabled: false,
  };
}

const allowedInputs = {
  github: [
    "PRODUCTION_STORAGE_HMAC_HEX",
    "PRODUCTION_SITES_HMAC_HEX",
    "PRODUCTION_B2_READER",
    "PRODUCTION_B2_WRITER",
    "PRODUCTION_DB_PASSWORD",
    "PRODUCTION_DB_CA",
    "PRODUCTION_BACKUP_INPUT",
  ],
  cloudflare: [
    "BACKUP_EXPORT_HMAC_HEX",
    "BACKUP_EXPORT_CONFIG",
    "BACKUP_EXPORT_EXPIRES_AT",
  ],
  supabase: [
    "BACKUP_EXPORT_HMAC_HEX",
    "BACKUP_EXPORT_DB_PASSWORD",
    "BACKUP_EXPORT_CONFIG",
    "BACKUP_EXPORT_EXPIRES_AT",
    "BACKUP_EXPORT_DB_HOST",
    "BACKUP_EXPORT_DB_ROLE",
    "BACKUP_EXPORT_DB_CA",
  ],
};
export function validateInputNames(provider, names) {
  check(
    Object.hasOwn(allowedInputs, provider) && Array.isArray(names) &&
      names.length > 0 && new Set(names).size === names.length &&
      names.every((name) => allowedInputs[provider].includes(name)),
    "installation_input_scope_rejected",
  );
}
export async function installEscrowedInputs(plan, approval, materials, {
  artifactSha256,
  escrowProof,
  now = Date.now(),
  env = process.env,
  execute = executePrivate,
  fetcher = fetch,
  progress = async () => {},
  clock = Date.now,
} = {}) {
  verifyInputApproval(plan, approval, { artifactSha256, escrowProof, now });
  check(
    materials && Object.keys(materials).length > 0 &&
      Object.keys(materials).every((k) => Object.hasOwn(allowedInputs, k)),
    "installation_input_scope_rejected",
  );
  const steps = [];
  const t = plan.target;
  // Validate the entire batch before any provider write. No admin tokens or age
  // recovery identities can become runner inputs through this allowlist.
  for (const [provider, values] of Object.entries(materials)) {
    validateInputNames(provider, Object.keys(values || {}));
    check(
      values && Object.keys(values).length > 0 &&
        Object.entries(values).every(([k, v]) =>
          allowedInputs[provider].includes(k) && typeof v === "string" &&
          v.length > 0 && v.length <= 65536
        ),
      "installation_input_scope_rejected",
    );
    for (const key of ["BACKUP_EXPORT_CONFIG", "PRODUCTION_BACKUP_INPUT"]) {
      if (values[key]) {
        const metadata = JSON.parse(values[key]);
        assertMetadataOnly(metadata);
        check(
          metadata.syntheticConfiguration !== true &&
            metadata.execution?.approval?.approved !== true,
          "installation_active_or_synthetic_input_rejected",
        );
        const config = metadata.config ?? metadata;
        const contract = productionContract(config.anchors);
        validateBindings(contract, config.observed);
        check(
          contract.production.projectRef === t.projectRef &&
            contract.production.cfAccount === t.cfAccount &&
            contract.production.repository === t.repository &&
            productionSitesOrigin(contract.production) === t.sitesOrigin,
          "installation_configuration_target_mismatch",
        );
      }
    }
    check(
      provider !== "supabase" || !!env.SUPABASE_ACCESS_TOKEN,
      "installation_local_provider_session_required",
    );
    check(
      provider !== "cloudflare" || !!env.CLOUDFLARE_API_TOKEN,
      "installation_local_provider_session_required",
    );
  }
  for (const [provider, original] of Object.entries(materials)) {
    const values = provider === "supabase"
      ? { BACKUP_EXPORT_ENABLED: "false", ...original }
      : original;
    for (const [name, value] of Object.entries(values)) {
      if (provider === "github") {
        steps.push({
          id: "github_" + name,
          command: {
            executable: "gh",
            args: [
              "secret",
              "set",
              name,
              "--repo",
              t.repository,
              "--env",
              "backup-production",
            ],
            stdin: Buffer.from(value),
          },
        });
      } else {
        const url = provider === "supabase"
          ? `https://api.supabase.com/v1/projects/${t.projectRef}/secrets`
          : `https://api.cloudflare.com/client/v4/accounts/${t.cfAccount}/workers/scripts/${t.workerName}/secrets`;
        steps.push({
          id: provider + "_" + name,
          command: {
            url,
            method: provider === "supabase" ? "POST" : "PUT",
            bearer: provider === "supabase"
              ? env.SUPABASE_ACCESS_TOKEN
              : env.CLOUDFLARE_API_TOKEN,
            body: provider === "supabase"
              ? [{ name, value }]
              : { name, text: value, type: "secret_text" },
          },
        });
      }
    }
  }
  try {
    const completed = await runSteps(
      steps,
      async (command) => {
        if (!command.url) return execute(command);
        const response = await fetcher(command.url, {
          method: command.method,
          redirect: "error",
          signal: AbortSignal.timeout(
            Math.min(30000, Math.ceil(command.timeoutMs)),
          ),
          headers: {
            authorization: "Bearer " + command.bearer,
            "content-type": "application/json",
          },
          body: JSON.stringify(command.body),
        });
        check(
          response.ok && !response.redirected,
          "private_provider_write_failed",
        );
        if (command.url.includes("api.cloudflare.com")) {
          const result = await response.json();
          check(result.success === true, "private_provider_write_failed");
        } else response.body?.cancel().catch(() => {});
      },
      progress,
      Date.parse(approval.expiresAt),
      clock,
    );
    return {
      status: "inputs_installed_disabled_consumer_verification_pending",
      completed,
      captureEnabled: false,
    };
  } finally {
    for (const s of steps) s.command.stdin?.fill(0);
  }
}
