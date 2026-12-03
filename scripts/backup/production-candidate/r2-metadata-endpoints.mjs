import { requireMetadata as check } from "./r2-metadata-protocol.mjs";

export const R2_METADATA_PATH = "/internal/backup-r2-capacity";
export const R2_PRODUCTION_METADATA_PATH = "/internal/production-backup-export";
export const R2_METADATA_SELECTOR_HEADER = "x-r2-capacity-operation";
export const R2_METADATA_SELECTOR = "r2-capacity-metadata-v1";
export const R2_METADATA_ENDPOINTS = Object.freeze({
  production: Object.freeze({
    origin: "https://xfindersites.fun",
    path: R2_PRODUCTION_METADATA_PATH,
  }),
  staging: Object.freeze({
    origin: "https://xfinder-backup-export-staging.daniel-251.workers.dev",
    path: R2_METADATA_PATH,
  }),
});
export function validR2MetadataPath(resourceId, path) {
  return path === R2_METADATA_PATH ||
    resourceId === "production-sites" && path === R2_PRODUCTION_METADATA_PATH;
}
export function reviewR2EndpointRouting(
  { role, worker, subdomain, routes = [] },
) {
  check(
    Object.hasOwn(R2_METADATA_ENDPOINTS, role),
    "r2_endpoint_role_rejected",
  );
  check(
    worker === "xfinder-backup-export-" + role,
    "r2_endpoint_worker_rejected",
  );
  if (role === "production") {
    check(
      subdomain?.enabled === false &&
        routes.some((r) =>
          r.pattern === "xfindersites.fun" + R2_PRODUCTION_METADATA_PATH &&
          r.script === worker
        ),
      "r2_existing_production_route_required",
    );
  } else check(subdomain?.enabled === true, "r2_staging_subdomain_required");
  return {
    status: "existing_r2_endpoint_reviewed",
    role,
    ...R2_METADATA_ENDPOINTS[role],
    routingMutationRequired: false,
  };
}
