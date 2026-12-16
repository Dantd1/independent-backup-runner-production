import { requireSafe as check } from "./http.mjs";
import { runSharedReadOperation } from "./shared-consumption.mjs";
import { capacityOperationEnabled } from "./capacity-validation-scope.mjs";
import { captureGitHubResponseDiagnostic } from "./github-response-diagnostic.mjs";

// Public CODE blobs reviewed 2026-12-16; these are not credential derivatives.
export const REVIEWED_BACKUP_WORKFLOWS = Object.freeze([
  Object.freeze({
    repository: "Dantd1/independent-backup-runner",
    files: Object.freeze({
      "backup.yml": "419ed7c426ab51ebd7a20d92d6788b710bf38998",
    }),
  }),
  Object.freeze({
    repository: "Dantd1/independent-backup-runner-production",
    files: Object.freeze({
      "commission.yml": "41a1114ce1e326d3ca5914bcfe06ead279f34360",
      "leased-commission.yml": "808657bd0aada3dde336dced9bc0451f84b23392",
      "production-recurring.yml": "28f22dc59f839a40b359c0a96b816238393d6f98",
      "verify-native-client.yml": "79dd4bbc1228a7804db7169924c0adb10e3829ea",
    }),
  }),
]);
const urls = new Set(REVIEWED_BACKUP_WORKFLOWS.flatMap((r) => [
  "https://api.github.com/repos/" + r.repository,
  "https://api.github.com/repos/" + r.repository +
  "/contents/.github/workflows?ref=automation",
]));

export function createGitHubCapacitySource(
  env,
  { authority, fetcher = fetch, now = Date.now } = {},
) {
  function authentication() {
    const mode = env.GITHUB_CAPACITY_AUTH_MODE ?? "public";
    check(
      ["public", "existing-dispatch-token-v1"].includes(mode),
      "github_capacity_auth_mode_rejected",
    );
    if (mode === "public") return undefined;
    check(
      env.BACKUP_REPOSITORY === "Dantd1/independent-backup-runner-production" &&
        typeof env.GITHUB_DISPATCH_TOKEN === "string" &&
        /^[A-Za-z0-9_]{20,512}$/.test(env.GITHUB_DISPATCH_TOKEN) &&
        Date.parse(env.GITHUB_DISPATCH_EXPIRES_AT) > now() &&
        Date.parse(env.GITHUB_DISPATCH_EXPIRES_AT) - now() <= 90 * 86400000,
      "github_capacity_existing_credential_unavailable",
    );
    return "Bearer " + env.GITHUB_DISPATCH_TOKEN;
  }
  function enabled() {
    return env.GITHUB_CAPACITY_COLLECTION_ENABLED === "true" &&
      typeof env.BILLING_ACCOUNT_REFERENCE === "string" &&
      typeof authority?.reserve === "function";
  }
  function gate(operationId) {
    check(
      enabled() && capacityOperationEnabled(env, operationId, now()) &&
        /^capacity-auto-[0-9]{1,16}-github$/.test(operationId ?? ""),
      "github_capacity_collection_disabled",
    );
  }
  return {
    get supported() {
      try {
        authentication();
        return enabled();
      } catch {
        return false;
      }
    },
    async collect({ operationId }) {
      gate(operationId);
      const authorization = authentication();
      const at = now();
      let ordinal = 0, failedHttp;
      let result;
      try {
        result = await runSharedReadOperation({
          accountReference: env.BILLING_ACCOUNT_REFERENCE,
          operationId,
          participant: "recovery",
          maxDownloadBytes: 128 * 1024,
          maxRequests: 4,
          leaseMs: 300000,
          otherCostUpperMicroUSD: 100,
          budget: {
            source: "account_ledger",
            monthUTC: new Date(at).toISOString().slice(0, 7),
          },
        }, {
          authority,
          now,
          fetcher: async (url, options) => {
            const response = await fetcher(url, options);
            if (!response.ok || response.redirected) {
              failedHttp = captureGitHubResponseDiagnostic(response, {
                ordinal,
                environment:
                  url.includes("independent-backup-runner-production")
                    ? "production"
                    : "staging",
                endpoint: url.includes("/contents/")
                  ? "workflow_directory"
                  : "repository",
                authenticated: authorization !== undefined,
              });
            }
            return response;
          },
          allowRequest: (url, options) => {
            gate(operationId);
            check(
              authentication() === authorization,
              "github_capacity_credential_changed",
            );
            return urls.has(url) && options.method === "GET" &&
              options.headers?.Authorization === authorization;
          },
          work: async ({ request }) => {
            async function get(url) {
              ordinal++;
              const r = await request(url, {
                method: "GET",
                redirect: "manual",
                headers: {
                  accept: "application/vnd.github+json",
                  "user-agent": "xfinder-backup-capacity",
                  "x-github-api-version": "2026-03-10",
                  ...(authorization ? { Authorization: authorization } : {}),
                },
              }, 64 * 1024);
              try {
                check(r.status === 200, "github_capacity_http_rejected");
                try {
                  return JSON.parse(
                    new TextDecoder("utf8", { fatal: true }).decode(r.bytes),
                  );
                } catch {
                  check(false, "github_capacity_json_rejected");
                }
              } finally {
                r.bytes.fill(0);
              }
            }
            const repositories = [];
            for (const approved of REVIEWED_BACKUP_WORKFLOWS) {
              const base = "https://api.github.com/repos/" +
                  approved.repository,
                repo = await get(base);
              check(
                repo.full_name === approved.repository &&
                  repo.private === false && repo.visibility === "public" &&
                  repo.archived === false && repo.disabled === false &&
                  repo.default_branch === "automation",
                "github_capacity_repository_changed",
              );
              const files = await get(
                base + "/contents/.github/workflows?ref=automation",
              );
              check(
                Array.isArray(files) &&
                  files.length === Object.keys(approved.files).length &&
                  new Set(files.map((f) => f.name)).size === files.length &&
                  files.every((f) =>
                    f.type === "file" &&
                    f.path === ".github/workflows/" + f.name &&
                    Object.hasOwn(approved.files, f.name) &&
                    f.sha === approved.files[f.name] &&
                    Number.isSafeInteger(f.size) && f.size > 0 &&
                    f.size <= 65536
                  ),
                "github_capacity_workflow_review_required",
              );
              repositories.push({
                name: approved.repository,
                visibility: "public",
                runner: "ubuntu-24.04",
                artifacts: false,
                cache: false,
                workflowsVerified: true,
              });
            }
            gate(operationId);
            const observedAt = new Date(at).toISOString();
            return {
              verified: true,
              allParticipantsIncluded: true,
              observedAt,
              panel: { observedAt },
              github: { observedAt, repositories },
              reviewedCodeOnly: true,
              authenticationUsed: authorization !== undefined,
            };
          },
        });
      } catch (e) {
        // The shared transport already cancelled the body and closed its lease.
        throw Object.assign(
          Error(e.safeCode ?? "github_capacity_read_failed"),
          {
            safeCode: e.safeCode ?? "github_capacity_read_failed",
            httpDiagnostic: e.httpDiagnostic,
            ...(failedHttp ? { githubDiagnostic: failedHttp } : {}),
          },
        );
      }
      check(result.executed === true, "github_capacity_budget_denied");
      return { ...result.value, usage: result.usage };
    },
  };
}
