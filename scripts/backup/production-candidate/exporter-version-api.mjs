import { Buffer } from "node:buffer";
import { requireSafe as check } from "./http.mjs";
import { limitedBody } from "./limited-body.mjs";
import { CAPACITY_ACCOUNT } from "./cloudflare-capacity-reader.mjs";

const targets = new Set([
  "xfinder-backup-export-production",
  "xfinder-backup-export-staging",
]);
const uuid = (s) =>
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s ?? "");

// No automatic credential discovery, reserve, upload, deployment or fallback.
// The protected caller must meter this transport within its shared reservation.
export function createExporterVersionApi(
  { token, worker: scopedWorker, fetcher, onReceipt = () => {} },
) {
  check(
    typeof token === "string" && token.length >= 32,
    "exporter_version_api_identity_required",
  );
  check(
    targets.has(scopedWorker) && typeof fetcher === "function",
    "exporter_version_metered_worker_required",
  );
  let closed = false, requests = 0, sentBytes = 0, receivedBytes = 0;
  async function call(worker, operation, versionId, body) {
    check(
      !closed && worker === scopedWorker,
      "exporter_version_api_scope_rejected",
    );
    const workerPath = "/accounts/" + CAPACITY_ACCOUNT + "/workers/workers/" +
      worker;
    const scriptPath = "/accounts/" + CAPACITY_ACCOUNT + "/workers/scripts/" +
      worker;
    const route = operation === "upload"
      ? { method: "POST", path: workerPath + "/versions?deploy=false" }
      : operation === "readVersion" && uuid(versionId)
      ? {
        method: "GET",
        path: workerPath + "/versions/" + versionId + "?include=modules",
      }
      : operation === "deploy" && uuid(versionId)
      ? { method: "POST", path: scriptPath + "/deployments" }
      : ["deployments", "versions", "settings"].includes(operation)
      ? { method: "GET", path: scriptPath + "/" + operation }
      : null;
    check(route && requests < 32, "exporter_version_request_limit_or_scope");
    const payload = body === undefined ? undefined : JSON.stringify(body);
    sentBytes += payload ? Buffer.byteLength(payload) : 0;
    check(sentBytes <= 4 * 1048576, "exporter_version_send_limit");
    requests++;
    const response = await fetcher(
      "https://api.cloudflare.com/client/v4" + route.path,
      {
        method: route.method,
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
        headers: {
          Authorization: "Bearer " + token,
          ...(payload ? { "content-type": "application/json" } : {}),
        },
        body: payload,
      },
    );
    const bytes = await limitedBody(
      response,
      Math.min(2 * 1048576, 12 * 1048576 - receivedBytes),
      15000,
    );
    receivedBytes += bytes.length;
    let value;
    try {
      value = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      check(false, "exporter_version_provider_json_unavailable");
    }
    if (!response.ok || value.success !== true) {
      const codes = (value.errors ?? []).map((e) => e.code)
        .filter(Number.isSafeInteger).slice(0, 8);
      onReceipt({
        worker,
        operation,
        http: response.status,
        providerCodes: codes,
      });
      throw Object.assign(Error("exporter_version_provider_refused"), {
        safeCode: "exporter_version_provider_refused",
        remoteStatus: response.status,
        providerCodes: codes,
      });
    }
    return value.result;
  }
  async function head(worker) {
    const deployments = await call(worker, "deployments");
    const listed = await call(worker, "versions");
    const latest = Array.isArray(listed) ? listed[0] : listed.items?.[0];
    check(
      uuid(latest?.id) && Array.isArray(deployments.deployments?.[0]?.versions),
      "exporter_version_head_unavailable",
    );
    return {
      latestVersionId: latest.id,
      deployment: deployments.deployments[0].versions,
    };
  }
  return {
    head,
    async snapshot(worker, { expectedActiveVersionId } = {}) {
      let h;
      if (expectedActiveVersionId === undefined) h = await head(worker);
      else {
        check(
          uuid(expectedActiveVersionId),
          "exporter_version_expected_id_required",
        );
        const d = await call(worker, "deployments");
        check(
          d.deployments?.[0]?.versions?.length === 1 &&
            d.deployments[0].versions[0].version_id ===
              expectedActiveVersionId &&
            d.deployments[0].versions[0].percentage === 100,
          "exporter_version_expected_deployment_unconfirmed",
        );
        // Confirmation performs no write; latest is irrelevant here. Keep
        // deployment, code/config and effective settings readback within cap.
        h = { deployment: d.deployments[0].versions };
      }
      check(
        h.deployment.length === 1 && h.deployment[0].percentage === 100,
        "exporter_version_split_deployment_rejected",
      );
      const version = await call(
        worker,
        "readVersion",
        h.deployment[0].version_id,
      );
      const s = await call(worker, "settings");
      return {
        accountId: CAPACITY_ACCOUNT,
        worker,
        ...h,
        version,
        effectiveMetadataEnabled: s.bindings?.find((b) =>
          b.name === "R2_METADATA_ENABLED" && b.type === "plain_text"
        )?.text,
        scriptSettings: Object.fromEntries(
          ["logpush", "tail_consumers", "observability"]
            .map((k) => [k, s[k]]),
        ),
      };
    },
    readVersion: (worker, id) => call(worker, "readVersion", id),
    upload: (worker, body) => call(worker, "upload", undefined, body),
    deploy: (worker, id) =>
      call(worker, "deploy", id, {
        strategy: "percentage",
        versions: [{ version_id: id, percentage: 100 }],
      }),
    usage: () => ({ requests, sentBytes, receivedBytes }),
    dispose() {
      token = null;
      closed = true;
    },
  };
}
