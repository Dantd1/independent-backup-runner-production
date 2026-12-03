import {
  R2_METADATA_PURPOSE,
  requireMetadata as check,
} from "./r2-metadata-protocol.mjs";

// This port is bound by exporter installation, never by a request URL/bucket.
export function createR2MetadataScan({
  resourceId,
  bucketName,
  environment,
  r2,
  verifyMarker,
  authority,
  now = Date.now,
} = {}) {
  check(
    /^[a-z0-9-]{1,80}$/.test(resourceId ?? "") &&
      /^[a-z0-9][a-z0-9.-]{0,62}$/.test(bucketName ?? "") &&
      ["production", "staging"].includes(environment) &&
      typeof r2?.list === "function" && typeof verifyMarker === "function" &&
      ["reserve", "consume", "assert", "close"].every((m) =>
        typeof authority?.[m] === "function"
      ),
    "r2_metadata_source_configuration_required",
  );
  return async ({ operationId }) => {
    const scope = { operationId, resourceId, purpose: R2_METADATA_PURPOSE };
    let started;
    try {
      started = await authority.reserve(scope);
    } catch {
      check(false, "r2_metadata_lease_unavailable");
    }
    if (!started.execute) return { executed: false, status: started.status };
    let timer;
    const keys = new Set(), cursors = new Set();
    try {
      const grant = started.grant;
      check(
        grant?.purpose === scope.purpose && grant.resourceId === resourceId &&
          grant.bucketName === bucketName &&
          grant.environment === environment &&
          grant.expiresAt > now() && grant.issuedAt <= now() &&
          grant.expiresAt - now() <= 300000 &&
          Number.isSafeInteger(grant.maxPages) && grant.maxPages > 0 &&
          grant.maxPages <= 32 && Number.isSafeInteger(grant.maxObjects) &&
          grant.maxObjects > 0 && grant.maxObjects <= 20000,
        "r2_metadata_grant_rejected",
      );
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(
          () =>
            reject(Object.assign(Error("r2_metadata_timeout"), {
              safeCode: "r2_metadata_timeout",
            })),
          grant.expiresAt - now(),
        );
      });
      timeout.catch(() => {});
      const read = async (action, sequence, work) => {
        check(
          (await authority.consume({ ...scope, action, sequence })).allowed ===
            true,
          "r2_metadata_read_denied",
        );
        check(now() < grant.expiresAt, "r2_metadata_timeout");
        const value = await Promise.race([
          Promise.resolve().then(work),
          timeout,
        ]);
        check(
          (await authority.assert(scope)).allowed === true,
          "r2_metadata_recheck_denied",
        );
        return value;
      };
      const marker = await read("marker", 0, () => verifyMarker());
      check(
        marker?.environment === environment && marker.r2Bucket === bucketName,
        "r2_metadata_marker_rejected",
      );
      const classes = {
        Standard: { objects: 0, bytes: 0 },
        InfrequentAccess: { objects: 0, bytes: 0 },
      };
      let cursor;
      for (let n = 0; n < grant.maxPages; n++) {
        const page = await read(
          "list",
          n + 1,
          () =>
            r2.list({
              limit: 1000,
              include: [],
              ...(cursor ? { cursor } : {}),
            }),
        );
        check(
          Array.isArray(page?.objects) && page.objects.length <= 1000 &&
            typeof page.truncated === "boolean",
          "r2_metadata_page_rejected",
        );
        for (const o of page.objects) {
          check(
            typeof o?.key === "string" && o.key.length > 0 &&
              o.key.length <= 4096 && !keys.has(o.key) &&
              Number.isSafeInteger(o.size) && o.size >= 0 &&
              Object.hasOwn(classes, o.storageClass),
            "r2_metadata_object_rejected",
          );
          keys.add(o.key);
          check(keys.size <= grant.maxObjects, "r2_metadata_object_limit");
          const c = classes[o.storageClass];
          c.objects++;
          c.bytes += o.size;
          check(Number.isSafeInteger(c.bytes), "r2_metadata_size_overflow");
        }
        if (!page.truncated) {
          return {
            executed: true,
            status: "r2_metadata_traversal_complete",
            resourceId,
            bucketName,
            environment,
            startedAt: new Date(grant.issuedAt).toISOString(),
            observedAt: new Date(now()).toISOString(),
            pages: n + 1,
            sourceCalls: n + 2,
            objects: keys.size,
            classes,
            listTraversalComplete: true,
            nonAtomicPagination: true,
            standardOnlyObserved: classes.InfrequentAccess.objects === 0,
            fileBodiesRead: false,
            objectNamesReturned: false,
            policyAdmitted: false,
          };
        }
        check(
          typeof page.cursor === "string" && page.cursor.length > 0 &&
            page.cursor.length <= 4096 && !cursors.has(page.cursor),
          "r2_metadata_cursor_rejected",
        );
        cursors.add(page.cursor);
        cursor = page.cursor;
      }
      check(false, "r2_metadata_page_limit");
    } catch (error) {
      const allowed = [
        "r2_metadata_grant_rejected",
        "r2_metadata_timeout",
        "r2_metadata_read_denied",
        "r2_metadata_recheck_denied",
        "r2_metadata_marker_rejected",
        "r2_metadata_page_rejected",
        "r2_metadata_object_rejected",
        "r2_metadata_object_limit",
        "r2_metadata_size_overflow",
        "r2_metadata_cursor_rejected",
        "r2_metadata_page_limit",
        "r2_metadata_disabled",
        "r2_metadata_scope_rejected",
        "r2_metadata_lease_closed_or_expired",
        "r2_metadata_call_rejected",
        "r2_metadata_probe_closed_or_mismatched",
      ];
      check(
        false,
        allowed.includes(error?.safeCode)
          ? error.safeCode
          : "r2_metadata_scan_failed",
      );
    } finally {
      clearTimeout(timer);
      keys.clear();
      cursors.clear();
      let closed = false;
      try {
        closed = (await authority.close(scope)).closed === true;
      } catch { /* Never reflect transport/provider details. */ }
      check(closed, "r2_metadata_closure_pending");
    }
  };
}
