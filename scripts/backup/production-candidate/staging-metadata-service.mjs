import { requireMetadata as check } from "./r2-metadata-protocol.mjs";
export const STAGING_METADATA_SERVICE_BINDING =
  "BACKUP_METADATA_AUTHORITY_SERVICE";
export const STAGING_METADATA_SERVICE_TARGET =
  "xfinder-backup-coordinator-production";
export function assertStagingMetadataServiceBinding(bindings) {
  const found = bindings?.filter((b) =>
    b.name === STAGING_METADATA_SERVICE_BINDING
  );
  check(found?.length === 1, "r2_metadata_service_binding_required");
  const binding = found[0];
  check(
    binding.type === "service" &&
      binding.service === STAGING_METADATA_SERVICE_TARGET &&
      (!Object.hasOwn(binding, "environment") ||
        binding.environment === "production") &&
      Object.keys(binding).every((k) =>
        ["type", "name", "service", "environment"].includes(k)
      ),
    "r2_metadata_service_binding_scope_rejected",
  );
}
export function addStagingMetadataServiceBinding(bindings) {
  check(
    Array.isArray(bindings) &&
      !bindings.some((b) => b.name === STAGING_METADATA_SERVICE_BINDING),
    "r2_metadata_service_binding_already_present",
  );
  return [...structuredClone(bindings), {
    type: "service",
    name: STAGING_METADATA_SERVICE_BINDING,
    service: STAGING_METADATA_SERVICE_TARGET,
  }];
}
export function removeStagingMetadataServiceBinding(bindings) {
  check(Array.isArray(bindings), "r2_metadata_service_bindings_required");
  if (bindings.some((b) => b.name === STAGING_METADATA_SERVICE_BINDING)) {
    assertStagingMetadataServiceBinding(bindings);
  }
  // Inherit every other binding, including secrets; never serialize their values.
  return bindings.filter((b) => b.name !== STAGING_METADATA_SERVICE_BINDING)
    .map((b) => ({ type: "inherit", name: b.name }));
}
export function createStagingMetadataServiceFetcher(binding, origin) {
  check(
    typeof binding?.fetch === "function",
    "r2_metadata_authority_binding_required",
  );
  check(
    new URL(origin).origin === origin && origin.startsWith("https://"),
    "r2_metadata_authority_binding_scope_rejected",
  );
  return (url, options = {}) => {
    const target = new URL(url), headers = new Headers(options.headers);
    check(
      target.origin === origin && !target.username && !target.password &&
        !target.search && !target.hash &&
        /^\/r2-metadata\/staging\/(reserve|consume|assert|close)$/.test(
          target.pathname,
        ) &&
        options.method === "POST" && !headers.has("cookie") &&
        !headers.has("origin"),
      "r2_metadata_authority_binding_scope_rejected",
    );
    // Preserve the binding receiver. No global-fetch fallback, DNS or RPC port.
    return binding.fetch(new Request(url, { ...options, redirect: "manual" }));
  };
}
