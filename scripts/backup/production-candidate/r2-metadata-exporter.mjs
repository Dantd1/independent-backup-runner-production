import { limitedBody } from "./limited-body.mjs";
import { requireMetadata as check } from "./r2-metadata-protocol.mjs";
import {
  R2_METADATA_PATH,
  R2_METADATA_SELECTOR,
  R2_METADATA_SELECTOR_HEADER,
  R2_PRODUCTION_METADATA_PATH,
  validR2MetadataPath,
} from "./r2-metadata-endpoints.mjs";

export { R2_METADATA_PATH };
export const r2MetadataSigningText = (
  time,
  nonce,
  resourceId,
  body,
  endpointPath = R2_METADATA_PATH,
) =>
  "xfinder-r2-metadata-v1\n" + time + "\n" + nonce + "\n" + resourceId +
  "\n" + endpointPath + "\n" + body;

// Unregistered handler. Installation must bind the authenticated authority port.
export function createR2MetadataExporter({
  origin,
  resourceId,
  issuerId,
  key,
  expiresAt,
  scan,
  endpointPath = R2_METADATA_PATH,
  enabled = () => false,
  now = Date.now,
} = {}) {
  check(
    typeof origin === "string" && new URL(origin).origin === origin &&
      origin.startsWith("https://") &&
      /^[a-z0-9-]{1,80}$/.test(resourceId ?? "") &&
      validR2MetadataPath(resourceId, endpointPath) &&
      /^[a-zA-Z0-9_.-]{1,128}$/.test(issuerId ?? "") &&
      key instanceof Uint8Array && key.byteLength >= 32 &&
      typeof scan === "function" && typeof enabled === "function",
    "r2_metadata_exporter_configuration_required",
  );
  const secret = new Uint8Array(key);
  let closed = false;
  const reply = (status, value) =>
    Response.json(value, {
      status,
      headers: {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  const handle = async (request) => {
    let bytes;
    try {
      const at = now(), expiry = Date.parse(expiresAt);
      if (
        closed || enabled() !== true || !(expiry > at) ||
        expiry - at > 90 * 86400000
      ) return reply(503, { status: "r2_metadata_disabled" });
      const url = new URL(request.url);
      if (
        url.origin !== origin || url.pathname !== endpointPath ||
        url.search || request.method !== "POST" ||
        request.headers.has("origin") ||
        request.headers.has("cookie") ||
        endpointPath === R2_PRODUCTION_METADATA_PATH &&
          request.headers.get(R2_METADATA_SELECTOR_HEADER) !==
            R2_METADATA_SELECTOR
      ) return reply(403, { status: "r2_metadata_protocol_denied" });
      const time = request.headers.get("x-r2-capacity-time"),
        nonce = request.headers.get("x-r2-capacity-nonce"),
        signature = request.headers.get("x-r2-capacity-signature");
      if (
        !/^\d{13}$/.test(time ?? "") || Math.abs(at - Number(time)) > 30000 ||
        !/^[a-f0-9-]{36}$/.test(nonce ?? "") ||
        !/^[a-f0-9]{64}$/.test(signature ?? "") ||
        request.headers.get("x-r2-capacity-key-id") !== issuerId
      ) return reply(403, { status: "r2_metadata_authentication_denied" });
      bytes = await limitedBody(request, 1024, 5000);
      const body = new TextDecoder("utf8", { fatal: true }).decode(bytes);
      const hmac = await crypto.subtle.importKey(
        "raw",
        secret,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["verify"],
      );
      if (
        !await crypto.subtle.verify(
          "HMAC",
          hmac,
          Uint8Array.from(signature.match(/../g), (hex) => parseInt(hex, 16)),
          new TextEncoder().encode(
            r2MetadataSigningText(time, nonce, resourceId, body, endpointPath),
          ),
        )
      ) return reply(403, { status: "r2_metadata_authentication_denied" });
      const input = JSON.parse(body);
      if (
        !input || Array.isArray(input) ||
        Object.keys(input).join(",") !== "operationId" ||
        !/^capacity-r2-[a-z0-9-]{1,65}$/.test(input.operationId ?? "")
      ) return reply(403, { status: "r2_metadata_input_denied" });
      if (closed || enabled() !== true || Date.parse(expiresAt) <= now()) {
        return reply(503, { status: "r2_metadata_disabled" });
      }
      // The durable operation latch prevents replayed signatures from rereading R2.
      const result = await scan(input);
      if (!result.executed) {
        return reply(409, { status: "r2_metadata_operation_closed" });
      }
      check(result.resourceId === resourceId, "r2_metadata_source_mismatch");
      return reply(200, result);
    } catch {
      return reply(503, { status: "r2_metadata_unavailable" });
    } finally {
      bytes?.fill(0);
    }
  };
  handle.close = () => {
    closed = true;
    secret.fill(0);
  };
  return handle;
}
