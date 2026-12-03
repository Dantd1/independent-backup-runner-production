import { limitedBody } from "./limited-body.mjs";
import {
  R2_METADATA_SELECTOR,
  R2_METADATA_SELECTOR_HEADER,
  R2_PRODUCTION_METADATA_PATH,
  validR2MetadataPath,
} from "./r2-metadata-endpoints.mjs";
import {
  R2_METADATA_PURPOSE,
  requireMetadata as check,
} from "./r2-metadata-protocol.mjs";
import {
  R2_METADATA_PATH,
  r2MetadataSigningText,
} from "./r2-metadata-exporter.mjs";

const roles = { sites: "production-sites", staging: "staging-sites" };
const publicDenials = new Set([
  "r2_metadata_disabled",
  "r2_metadata_protocol_denied",
  "r2_metadata_authentication_denied",
  "r2_metadata_input_denied",
  "r2_metadata_operation_closed",
  "r2_metadata_unavailable",
  "r2_metadata_scope_rejected",
  "r2_metadata_probe_closed_or_mismatched",
  "r2_metadata_scope_denied",
  "backup_export_unavailable",
]);
function origin(value) {
  const u = new URL(value);
  check(
    u.protocol === "https:" && u.origin === value && !u.username && !u.password,
    "r2_metadata_endpoint_rejected",
  );
  return u.origin;
}
function transport({ url, key, fetcher = fetch, now = Date.now }) {
  const base = origin(url);
  check(
    key instanceof Uint8Array && key.byteLength >= 32,
    "r2_metadata_client_key_required",
  );
  const secret = new Uint8Array(key);
  let disposed = false;
  return {
    async post(path, input, headersFor) {
      check(!disposed, "r2_metadata_client_closed");
      const body = JSON.stringify(input);
      check(
        new TextEncoder().encode(body).byteLength <= 1024,
        "r2_metadata_client_body_limit",
      );
      const time = String(now()), nonce = crypto.randomUUID();
      const signing = headersFor(time, nonce, body);
      const hmac = await crypto.subtle.importKey(
        "raw",
        secret,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const signature = [
        ...new Uint8Array(
          await crypto.subtle.sign(
            "HMAC",
            hmac,
            new TextEncoder().encode(signing.text),
          ),
        ),
      ].map((n) => n.toString(16).padStart(2, "0")).join("");
      let response;
      try {
        response = await fetcher(base + path, {
          method: "POST",
          redirect: "manual",
          signal: AbortSignal.timeout(5000),
          headers: {
            "content-type": "application/json",
            ...signing.headers(signature),
          },
          body,
        });
      } catch {
        check(false, "r2_metadata_transport_failed");
      }
      if (response.status !== 200 || response.redirected) {
        let code = "remote_details_suppressed", denied;
        try {
          denied = await limitedBody(response, 1024, 5000);
          const text = new TextDecoder("utf8", { fatal: true }).decode(denied);
          if (text === "Metadata exporter disabled") {
            code = "r2_metadata_disabled";
          } else if (text === "Backup exporter disabled") {
            code = "legacy_exporter_disabled";
          } else {
            const value = JSON.parse(text);
            const candidate = [value.code, value.status, value.error].find(
              (v) => publicDenials.has(v),
            );
            if (candidate) code = candidate;
          }
        } catch {
          /* Never preserve unstructured provider content. */
        } finally {
          denied?.fill(0);
          await response.body?.cancel().catch(() => {});
        }
        throw Object.assign(Error("r2_metadata_authority_denied"), {
          safeCode: "r2_metadata_authority_denied",
          remoteStatus: response.status,
          remoteCode: code,
        });
      }
      const bytes = await limitedBody(response, 16384, 5000);
      try {
        let value;
        try {
          value = JSON.parse(
            new TextDecoder("utf8", { fatal: true }).decode(bytes),
          );
        } catch {
          check(false, "r2_metadata_response_rejected");
        }
        return value;
      } finally {
        bytes.fill(0);
      }
    },
    dispose() {
      disposed = true;
      secret.fill(0);
    },
  };
}

export function createR2MetadataAuthorityClient(
  { role, resourceId, ...options },
) {
  check(
    Object.hasOwn(roles, role) && roles[role] === resourceId,
    "r2_metadata_client_scope_rejected",
  );
  const http = transport(options), result = { dispose: () => http.dispose() };
  for (const method of ["reserve", "consume", "assert", "close"]) {
    result[method] = async (input) => {
      check(
        input?.resourceId === resourceId &&
          input.purpose === R2_METADATA_PURPOSE &&
          /^capacity-r2-[a-z0-9-]{1,65}$/.test(input.operationId ?? ""),
        "r2_metadata_client_scope_rejected",
      );
      const body = {
        operationId: input.operationId,
        resourceId,
        purpose: R2_METADATA_PURPOSE,
        ...(method === "consume"
          ? { action: input.action, sequence: input.sequence }
          : {}),
      };
      const path = "/r2-metadata/" + role + "/" + method;
      return await http.post(path, body, (time, nonce, text) => ({
        text: "xfinder-backup-coordinator-v1\n" + time + "\n" + nonce + "\n" +
          path + "\n" + text,
        headers: (signature) => ({
          "x-coordinator-time": time,
          "x-coordinator-nonce": nonce,
          "x-coordinator-signature": signature,
        }),
      }));
    };
  }
  return result;
}

export function createR2MetadataExportClient(
  { resourceId, issuerId, endpointPath = R2_METADATA_PATH, ...options },
) {
  check(
    Object.values(roles).includes(resourceId) &&
      validR2MetadataPath(resourceId, endpointPath) &&
      /^[a-zA-Z0-9_.-]{1,128}$/.test(issuerId ?? ""),
    "r2_metadata_client_scope_rejected",
  );
  const http = transport(options);
  return {
    async scan({ operationId }) {
      check(
        /^capacity-r2-[a-z0-9-]{1,65}$/.test(operationId ?? ""),
        "r2_metadata_client_scope_rejected",
      );
      const result = await http.post(
        endpointPath,
        { operationId },
        (time, nonce, body) => ({
          text: r2MetadataSigningText(
            time,
            nonce,
            resourceId,
            body,
            endpointPath,
          ),
          headers: (signature) => ({
            ...(endpointPath === R2_PRODUCTION_METADATA_PATH
              ? { [R2_METADATA_SELECTOR_HEADER]: R2_METADATA_SELECTOR }
              : {}),
            "x-r2-capacity-time": time,
            "x-r2-capacity-nonce": nonce,
            "x-r2-capacity-key-id": issuerId,
            "x-r2-capacity-signature": signature,
          }),
        }),
      );
      check(
        result?.executed === true && result.resourceId === resourceId &&
          result.status === "r2_metadata_traversal_complete" &&
          result.fileBodiesRead === false &&
          result.objectNamesReturned === false &&
          result.policyAdmitted === false,
        "r2_metadata_result_rejected",
      );
      return result;
    },
    dispose: () => http.dispose(),
  };
}
