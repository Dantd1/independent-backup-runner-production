import {
  productionContract,
  productionSitesOrigin,
  validateBindings,
} from "./policy.mjs";
const check = (ok, code) => {
  if (!ok) throw Object.assign(Error(code), { safeCode: code });
};
const encoder = new TextEncoder();
export function safeExportFailure(error, stage) {
  const stages = [
    "marker",
    "catalog",
    "object",
    "object_body",
    "runtime_init",
    "request_normalization",
  ];
  const codes = [
    "export_deadline",
    "export_object_missing",
    "export_object_limit",
    "export_size_limit",
    "export_body_missing",
    "export_marker_denied",
    "storage_marker_denied",
    "export_catalog_limit",
    "storage_download_failed",
  ];
  const states = [
    "08000",
    "08001",
    "08003",
    "08004",
    "08006",
    "08P01",
    "28000",
    "28P01",
    "42501",
    "53300",
    "53400",
    "57014",
    "57P01",
    "57P02",
    "57P03",
  ];
  return {
    stage: stages.includes(stage) ? stage : "other",
    code: codes.includes(error?.safeCode) ? error.safeCode : "read_failed",
    ...(states.includes(error?.code) ? { sqlstate: error.code } : {}),
    ...(Number.isInteger(error?.upstreamStatus) &&
        error.upstreamStatus >= 100 && error.upstreamStatus <= 599
      ? { upstreamStatus: error.upstreamStatus }
      : {}),
  };
}
const nameSafe = (s) =>
  typeof s === "string" && s.length > 0 && s.length <= 4096 &&
  !/[\u0000-\u001f\\]/.test(s) && !s.split("/").some((p) =>
    p === "." || p === ".."
  );
const wireEtag = (s) =>
  typeof s === "string" && s.length > 0
    ? (s.startsWith('"') || s.startsWith('W/"') ? s : '"' + s + '"')
    : null;
async function boundedBody(body, limit, signal) {
  check(!signal.aborted, "export_deadline");
  const reader = body?.getReader();
  check(reader, "export_body_missing");
  const chunks = [];
  let size = 0;
  const deadline = new Promise((_, reject) =>
    signal.addEventListener("abort", () => reject(Error("export_deadline")), {
      once: true,
    })
  );
  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), deadline]);
      if (done) break;
      size += value.byteLength;
      check(size <= limit, "export_size_limit");
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  } finally {
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// Portable Request/Response handler. Deliberately not registered with Deno.serve
// or a deployed Worker. Installation needs separate runtime/binding review.
export function createReadExporter(
  config,
  {
    kind,
    key,
    expiresAt,
    source,
    maxObjectBytes = 16 * 1024 * 1024,
    maxCatalogBytes = 16 * 1024 * 1024,
    timeoutMs = 45000,
    now = () => Date.now(),
    onReadFailure,
    authorizeLease,
    includeConfigurationMetadata = false,
  } = {},
) {
  const contract = productionContract(config.anchors);
  validateBindings(contract, config.observed);
  // Only validated operational metadata; source credentials remain in runtime bindings.
  const configurationMetadata = includeConfigurationMetadata
    ? structuredClone({ anchors: config.anchors, observed: config.observed })
    : undefined;
  check(
    ["storage", "sites"].includes(kind) && key instanceof Uint8Array &&
      key.byteLength >= 32 && source &&
      [maxObjectBytes, maxCatalogBytes, timeoutMs].every((n) =>
        Number.isSafeInteger(n) && n > 0
      ),
    "export_inputs_required",
  );
  const keyId = config.observed.credentials[kind].issuerId,
    secret = new Uint8Array(key),
    p = contract.production;
  const origin = kind === "storage"
    ? `https://${p.projectRef}.supabase.co`
    : productionSitesOrigin(contract.production);
  const path = kind === "storage"
    ? "/functions/v1/production-backup-export"
    : "/internal/production-backup-export";
  const headers = {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  };
  const reply = (status, body) =>
    new Response(JSON.stringify(body), { status, headers });
  const handle = async (request) => {
    let activeBody, diagnosticStage, diagnosticOperation;
    const abort = new AbortController(),
      timer = setTimeout(() => abort.abort(), timeoutMs);
    const deadline = new Promise((_, reject) =>
      abort.signal.addEventListener(
        "abort",
        () => reject(Error("export_deadline")),
        { once: true },
      )
    );
    deadline.catch(() => {});
    const wait = (promise) => Promise.race([promise, deadline]);
    try {
      const url = new URL(request.url);
      if (
        url.origin !== origin || url.pathname !== path || url.search ||
        request.method !== "POST" || request.headers.has("origin") ||
        request.headers.has("cookie")
      ) return reply(403, { error: "read_protocol_denied" });
      const timestamp = request.headers.get("x-backup-time") || "",
        signature = request.headers.get("x-backup-signature") || "";
      const operationId = request.headers.get("x-backup-operation-id");
      if (
        authorizeLease
          ? !/^[a-z0-9-]{1,100}$/.test(operationId || "")
          : operationId !== null
      ) return reply(403, { error: "lease_required_or_mode_mismatch" });
      if (
        request.headers.get("x-backup-key-id") !== keyId ||
        !/^\d{13}$/.test(timestamp) || !/^[a-f0-9]{64}$/.test(signature) ||
        Math.abs(now() - Number(timestamp)) > 60000 ||
        !(Date.parse(expiresAt) > now())
      ) return reply(403, { error: "reader_denied" });
      const bytes = await boundedBody(request.body, 8192, abort.signal);
      let raw;
      try {
        raw = new TextDecoder("utf8", { fatal: true }).decode(bytes);
      } finally {
        bytes.fill(0);
      }
      const cryptoKey = await crypto.subtle.importKey(
        "raw",
        secret,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["verify"],
      );
      const sig = new Uint8Array(
        signature.match(/../g).map((x) => parseInt(x, 16)),
      );
      if (
        !await crypto.subtle.verify(
          "HMAC",
          cryptoKey,
          sig,
          encoder.encode(
            timestamp + "\n" + raw + (authorizeLease ? "\n" + operationId : ""),
          ),
        )
      ) return reply(403, { error: "reader_denied" });
      if (authorizeLease && !await wait(authorizeLease({ request, kind }))) {
        return reply(403, { error: "lease_denied" });
      }
      const body = JSON.parse(raw), operation = body?.operation;
      const allowed = kind === "storage"
        ? ["metadata", "catalog", "storage.get"]
        : ["metadata", "sites.catalog", "r2.get", "kv.get"];
      if (!allowed.includes(operation)) {
        return reply(403, { error: "operation_denied" });
      }
      const fields = operation === "storage.get"
        ? ["operation", "bucket", "name"]
        : ["r2.get", "kv.get"].includes(operation)
        ? ["operation", "name"]
        : ["operation"];
      if (
        Object.keys(body).length !== fields.length || fields.some((f) =>
          !Object.hasOwn(body, f)
        ) ||
        (fields.includes("name") && !nameSafe(body.name)) ||
        (fields.includes("bucket") &&
          !/^[a-z0-9][a-z0-9_-]{0,99}$/.test(body.bucket))
      ) return reply(400, { error: "invalid_read_request" });
      diagnosticOperation = operation;
      diagnosticStage = "marker";
      const marker = await wait(source.verify({ signal: abort.signal }));
      check(
        marker?.environment === "production" && (kind === "storage"
          ? marker.projectRef === p.projectRef
          : marker.r2Bucket === p.r2Bucket &&
            marker.kvNamespace === p.kvNamespace),
        "export_marker_denied",
      );
      if (operation === "metadata") {
        return reply(200, {
          ...marker,
          readOnly: true,
          keyId,
          expiresAt,
          ...(configurationMetadata
            ? { configuration: configurationMetadata }
            : {}),
        });
      }
      if (operation === "catalog" || operation === "sites.catalog") {
        diagnosticStage = "catalog";
        const catalog = await wait(source.catalog({ signal: abort.signal }));
        const encoded = encoder.encode(JSON.stringify(catalog));
        check(encoded.byteLength <= maxCatalogBytes, "export_catalog_limit");
        return new Response(encoded, { headers });
      }
      diagnosticStage = "object";
      const object = await wait(
        source.get(body, { signal: abort.signal, maxBytes: maxObjectBytes }),
      );
      check(object && object.body, "export_object_missing");
      activeBody = object.body;
      if (object.size !== undefined) {
        check(
          Number.isSafeInteger(object.size) && object.size >= 0 &&
            object.size <= maxObjectBytes,
          "export_object_limit",
        );
      }
      diagnosticStage = "object_body";
      const clear = await boundedBody(
        object.body,
        maxObjectBytes,
        abort.signal,
      );
      try {
        return new Response(clear, {
          headers: {
            "content-type": "application/octet-stream",
            "cache-control": "no-store",
            ...(object.etag ? { etag: object.etag } : {}),
          },
        });
      } finally {
        clear.fill(0);
      }
    } catch (error) {
      if (diagnosticStage && typeof onReadFailure === "function") {
        try {
          onReadFailure({
            operation: diagnosticOperation,
            ...safeExportFailure(error, diagnosticStage),
          });
        } catch { /* Diagnostics never change the response. */ }
      }
      return reply(503, { error: "export_read_unavailable" });
    } finally {
      clearTimeout(timer);
      abort.abort();
      activeBody?.cancel().catch(() => {});
    }
  };
  return async (request) => {
    const response = await handle(request);
    if (authorizeLease && response.ok) {
      try {
        if (await authorizeLease({ request, kind, recheck: true })) {
          return response;
        }
      } catch { /* Fail closed after an authority outage. */ }
      await response.body?.cancel().catch(() => {});
      return reply(403, { error: "lease_closed_before_release" });
    }
    return response;
  };
}

const MARKER_SQL =
  "select environment,project_ref from private.xfinder_environment where id=1";
export const STORAGE_CATALOG_SQL = `select jsonb_build_object(
 'buckets',(select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name,'public',public,'file_size_limit',file_size_limit,'allowed_mime_types',allowed_mime_types) order by id),'[]'::jsonb) from storage.buckets),
 'objects',(select coalesce(jsonb_agg(jsonb_build_object('id',id,'bucket',bucket_id,'name',name,'updated',updated_at,'size',metadata->'size','mime',metadata->'mimetype','etag',metadata->'eTag') order by bucket_id,name,id),'[]'::jsonb) from storage.objects)) as catalog`;
export function createStorageExportSource(
  config,
  { sql, runtimeKey, fetcher = fetch, maxObjects = 20000 } = {},
) {
  const { production: p } = productionContract(config.anchors);
  validateBindings(productionContract(config.anchors), config.observed);
  check(
    typeof sql?.begin === "function" && runtimeKey instanceof Uint8Array &&
      runtimeKey.length >= 16 && Number.isSafeInteger(maxObjects) &&
      maxObjects > 0,
    "storage_export_inputs_required",
  );
  const verify = ({ signal } = {}) =>
    sql.begin("isolation level repeatable read read only", async (tx) => {
      check(!signal?.aborted, "export_deadline");
      await tx.unsafe("set local row_security=off");
      const [m] = await tx.unsafe(MARKER_SQL);
      check(
        m?.environment === "production" && m.project_ref === p.projectRef,
        "storage_marker_denied",
      );
      return { environment: "production", projectRef: p.projectRef };
    });
  return {
    verify,
    catalog: ({ signal } = {}) =>
      sql.begin("isolation level repeatable read read only", async (tx) => {
        check(!signal?.aborted, "export_deadline");
        await tx.unsafe("set local row_security=off");
        const [m] = await tx.unsafe(MARKER_SQL);
        check(
          m?.environment === "production" && m.project_ref === p.projectRef,
          "storage_marker_denied",
        );
        const [{ catalog }] = await tx.unsafe(STORAGE_CATALOG_SQL);
        check(
          Array.isArray(catalog?.objects) &&
            catalog.objects.length <= maxObjects,
          "storage_catalog_limit",
        );
        return {
          catalog: {
            ...catalog,
            objects: catalog.objects.map((o) => ({
              ...o,
              etag: wireEtag(o.etag),
            })),
          },
        };
      }),
    async get({ bucket, name }, { signal }) {
      check(
        nameSafe(name) && /^[a-z0-9][a-z0-9_-]{0,99}$/.test(bucket),
        "storage_object_denied",
      );
      await verify({ signal });
      const path = [bucket, ...name.split("/")].map(encodeURIComponent).join(
        "/",
      );
      const response = await fetcher(
        `https://${p.projectRef}.supabase.co/storage/v1/object/` + path,
        {
          headers: {
            apikey: new TextDecoder().decode(runtimeKey),
            ...(new TextDecoder().decode(runtimeKey).split(".").length === 3
              ? {
                Authorization: "Bearer " + new TextDecoder().decode(runtimeKey),
              }
              : {}),
          },
          redirect: "error",
          signal,
        },
      );
      if (!response.ok || response.redirected) {
        response.body?.cancel().catch(() => {});
        throw Object.assign(Error("storage_download_failed"), {
          safeCode: "storage_download_failed",
          upstreamStatus: response.status,
        });
      }
      const length = response.headers.get("content-length");
      return {
        body: response.body,
        etag: response.headers.get("etag"),
        ...(length !== null ? { size: Number(length) } : {}),
      };
    },
  };
}
export function createSitesExportSource(
  config,
  { r2, kv, maxPages = 100, maxObjects = 20000 } = {},
) {
  const { production: p } = productionContract(config.anchors);
  validateBindings(productionContract(config.anchors), config.observed);
  check(
    r2 && kv &&
      [maxPages, maxObjects].every((n) => Number.isSafeInteger(n) && n > 0),
    "sites_export_inputs_required",
  );
  async function verify({ signal } = {}) {
    check(!signal?.aborted, "export_deadline");
    const marker = await kv.get("backup:environment", { type: "json" });
    check(!signal?.aborted, "export_deadline");
    check(
      marker?.environment === "production" && marker.r2Bucket === p.r2Bucket &&
        marker.kvNamespace === p.kvNamespace,
      "sites_marker_denied",
    );
    return {
      environment: marker.environment,
      r2Bucket: marker.r2Bucket,
      kvNamespace: marker.kvNamespace,
    };
  }
  async function pages(kind, signal) {
    const result = [], seen = new Set();
    let cursor;
    for (let n = 0; n < maxPages; n++) {
      check(!signal?.aborted, "export_deadline");
      const page = kind === "r2"
        ? await r2.list({
          limit: 1000,
          ...(cursor ? { cursor } : {}),
          include: ["httpMetadata", "customMetadata"],
        })
        : await kv.list({ limit: 1000, ...(cursor ? { cursor } : {}) });
      const values = kind === "r2" ? page.objects : page.keys;
      check(Array.isArray(values), "sites_invalid_page");
      result.push(...values);
      check(result.length <= maxObjects, "sites_catalog_limit");
      const complete = kind === "r2" ? !page.truncated : page.list_complete;
      if (complete) return result;
      check(
        typeof page.cursor === "string" && page.cursor.length > 0 &&
          !seen.has(page.cursor),
        "sites_cursor_rejected",
      );
      seen.add(page.cursor);
      cursor = page.cursor;
    }
    check(false, "sites_page_limit");
  }
  return {
    verify,
    async catalog({ signal } = {}) {
      await verify({ signal });
      const objects = (await pages("r2", signal)).map((o) => {
        check(o.storageClass === "Standard", "nonfree_r2_class_denied");
        const httpMetadata = { ...o.httpMetadata };
        if (httpMetadata.cacheExpiry instanceof Date) {
          httpMetadata.cacheExpiry = httpMetadata.cacheExpiry.toISOString();
        }
        return {
          key: o.key,
          size: o.size,
          etag: o.httpEtag,
          httpEtag: o.httpEtag,
          uploaded: o.uploaded?.toISOString(),
          metadataFormat: "xfinder-r2-metadata-v1",
          storageClass: o.storageClass,
          httpMetadata,
          customMetadata: o.customMetadata || {},
        };
      });
      return {
        objects,
        keys: (await pages("kv", signal)).sort((a, b) =>
          a.name.localeCompare(b.name)
        ),
      };
    },
    async get({ operation, name }, { signal } = {}) {
      await verify({ signal });
      check(nameSafe(name), "sites_object_denied");
      if (operation === "r2.get") {
        const o = await r2.get(name);
        check(o?.body && o.storageClass === "Standard", "r2_object_denied");
        return { body: o.body, size: o.size, etag: o.httpEtag };
      }
      check(operation === "kv.get", "sites_operation_denied");
      const value = await kv.get(name, { type: "arrayBuffer" });
      check(value instanceof ArrayBuffer, "kv_object_missing");
      return { body: new Response(value).body, size: value.byteLength };
    },
  };
}
