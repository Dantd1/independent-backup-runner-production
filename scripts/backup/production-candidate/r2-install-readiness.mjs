import { requireMetadata as check } from "./r2-metadata-protocol.mjs";
import { limitedBody } from "./limited-body.mjs";

// Negative requests prove the actual handlers loaded before any funded scan.
export async function waitR2InstallReadiness(io, { attempts = 12 } = {}) {
  check(
    Number.isInteger(attempts) && attempts > 0 && attempts <= 12,
    "r2_readiness_limit_rejected",
  );
  const ready = {
    coordinatorProduction: false,
    coordinatorStaging: false,
    production: false,
    staging: false,
  };
  let checks = 0;
  for (let n = 0; n < attempts; n++) {
    for (const role of ["production", "staging"]) {
      const name = role === "production"
        ? "coordinatorProduction"
        : "coordinatorStaging";
      if (!ready[name]) {
        checks++;
        ready[name] = await io.coordinatorReady(role);
      }
    }
    if (ready.coordinatorProduction && ready.coordinatorStaging) {
      for (const role of ["production", "staging"]) {
        if (!ready[role]) {
          checks++;
          ready[role] = await io.exporterReady(role);
        }
      }
    }
    if (Object.values(ready).every(Boolean)) {
      return {
        status: "all_r2_handlers_ready",
        negativeChecks: checks,
        sourceScans: 0,
      };
    }
    if (n + 1 < attempts) await io.pause(30000);
  }
  check(false, "r2_all_handlers_propagation_pending");
}

export function classifyR2ExporterReadiness(http, status) {
  if (http === 403 && status === "r2_metadata_authentication_denied") {
    return true;
  }
  if (
    http === 503 &&
    ["r2_metadata_disabled", "r2_metadata_unavailable"].includes(status)
  ) return false;
  check(false, "r2_exporter_readiness_rejected");
}

export async function readR2ExporterReadiness(response) {
  const type = response.headers.get("content-type") ?? "";
  const responseKind = type.includes("application/json")
    ? "json"
    : type.includes("text/html")
    ? "html"
    : "other";
  const failure = (safeCode) =>
    Object.assign(Error(safeCode), {
      safeCode,
      remoteStatus: response.status,
      responseKind,
      responseLimitBytes: 1024,
    });
  let bytes;
  try {
    try {
      bytes = await limitedBody(response, 1024);
    } catch (error) {
      throw failure(
        error?.safeCode === "bounded_body_limit"
          ? "r2_exporter_readiness_response_too_large"
          : "r2_exporter_readiness_response_unreadable",
      );
    }
    const text = new TextDecoder().decode(bytes);
    let value;
    if (
      ["Metadata exporter disabled", "Backup exporter disabled"].includes(text)
    ) {
      value = { status: "r2_metadata_disabled" };
    } else {
      try {
        value = JSON.parse(text);
      } catch {
        throw failure("r2_exporter_readiness_non_json");
      }
    }
    try {
      return classifyR2ExporterReadiness(response.status, value?.status);
    } catch {
      throw failure("r2_exporter_readiness_rejected");
    }
  } finally {
    bytes?.fill(0);
  }
}
