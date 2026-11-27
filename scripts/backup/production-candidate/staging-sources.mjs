import { createHmac } from "node:crypto";
import { boundedHttp, requireSafe as check } from "./http.mjs";
import { STAGING_REHEARSAL as s } from "./staging-rehearsal.mjs";
const safeName = (x) =>
  typeof x === "string" && x.length > 0 && x.length <= 4096 &&
  !/[\u0000-\u001f\\]/.test(x) && !x.split("/").some((y) =>
    y === "." || y === ".."
  );
export const wireEtag = (x) =>
  String(x || "").replace(/^W\//, "").replace(/^"|"$/g, "");

export function createStagingSourceAdapters(
  options,
) {
  return stagingAdapters(options, false);
}

export function createStagingCompleteSourceTransport(options) {
  return stagingAdapters(options, true);
}

function stagingAdapters(
  { keys, fetcher, now = Date.now, limits } = {},
  complete,
) {
  const cap = complete ? { ...limits } : {
    maxRequests: 40,
    maxBytes: 64 * 1024 * 1024,
    maxObjectBytes: 2 * 1024 * 1024,
  };
  check(
    cap && Object.keys(cap).length === 3 &&
      ["maxRequests", "maxBytes", "maxObjectBytes"].every((k) =>
        Number.isSafeInteger(cap[k]) && cap[k] > 0
      ) &&
      cap.maxRequests <= 40000 && cap.maxBytes <= 2 * 1024 * 1024 * 1024 &&
      cap.maxObjectBytes <= 64 * 1024 * 1024 &&
      cap.maxObjectBytes <= cap.maxBytes,
    "staging_transport_limits_required",
  );
  const http = boundedHttp({
    fetcher,
    maxRequests: cap.maxRequests,
    maxBytes: cap.maxBytes,
    timeoutMs: 45000,
  });
  const readers = {};
  for (const kind of ["storage", "sites"]) {
    check(
      typeof keys?.[kind]?.keyId === "string" &&
        Buffer.isBuffer(keys[kind].secret) && keys[kind].secret.length >= 32,
      "staging_source_key_required",
    );
    readers[kind] = {
      keyId: keys[kind].keyId,
      secret: Buffer.from(keys[kind].secret),
    };
  }
  let closed = false;
  async function call(kind, operation, args = {}, limit = 16 * 1024 * 1024) {
    check(!closed, "staging_source_closed");
    const fields = operation === "storage.get"
      ? ["bucket", "name"]
      : ["r2.get", "kv.get"].includes(operation)
      ? ["name"]
      : [];
    check(
      ["storage", "sites"].includes(kind) && args && typeof args === "object" &&
        !Array.isArray(args) &&
        (kind === "storage"
          ? ["metadata", "catalog", "storage.get"]
          : ["metadata", "sites.catalog", "r2.get", "kv.get"]).includes(
            operation,
          ) &&
        Object.keys(args).length === fields.length &&
        fields.every((k) => safeName(args[k])),
      "staging_source_read_operation_denied",
    );
    const body = JSON.stringify({ operation, ...args }), time = String(now());
    return http.request(s[kind + "Endpoint"], {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "x-backup-key-id": readers[kind].keyId,
        "x-backup-time": time,
        "x-backup-signature": createHmac("sha256", readers[kind].secret).update(
          time + "\n" + body,
        ).digest("hex"),
      },
    }, Math.min(limit, cap.maxBytes));
  }
  async function json(kind, operation) {
    const r = await call(kind, operation);
    try {
      return JSON.parse(r.bytes.toString("utf8"));
    } finally {
      r.bytes.fill(0);
    }
  }
  async function verify(kind) {
    const m = await json(kind, "metadata");
    check(
      m.environment === "staging" && m.readOnly === true &&
        m.keyId === readers[kind].keyId && Date.parse(m.expiresAt) > now(),
      "staging_source_marker_rejected",
    );
    if (kind === "sites") {
      check(
        m.r2Bucket === s.r2Bucket && m.kvNamespace === s.kvNamespace,
        "staging_sites_binding_rejected",
      );
    }
  }
  async function catalogs() {
    await verify("storage");
    await verify("sites");
    const storage = await json("storage", "catalog"),
      sites = await json("sites", "sites.catalog");
    check(
      Array.isArray(storage.catalog?.objects) && Array.isArray(sites.objects) &&
        Array.isArray(sites.keys),
      "staging_catalog_shape_rejected",
    );
    return {
      storage: storage.catalog.objects,
      r2: sites.objects,
      kv: sites.keys,
    };
  }
  function select(catalog, capturedAt) {
    const limit = 2 * 1024 * 1024;
    const storage =
      catalog.storage.filter((x) =>
        x.bucket === "places" && Number(x.size) > 0 &&
        Number(x.size) <= limit &&
        Number.isFinite(Date.parse(x.updated)) &&
        Date.parse(x.updated) <= Date.parse(capturedAt)
      )
        .sort((a, b) => String(a.name).localeCompare(String(b.name)))[0];
    const r2 =
      catalog.r2.filter((x) => Number(x.size) > 0 && Number(x.size) <= limit)
        .sort((a, b) => String(a.key).localeCompare(String(b.key)))[0];
    // Host records are the existing public routing representation used by Sites.
    // Do not invent a marker key or copy preview/control tokens into the sample.
    const kv =
      catalog.kv.filter((x) => /^host:[a-z0-9.-]+$/.test(x.name)).sort((a, b) =>
        a.name.localeCompare(b.name)
      )[0];
    check(storage && r2 && kv, "staging_representative_sample_missing");
    return [{ kind: "storage", item: storage }, { kind: "r2", item: r2 }, {
      kind: "kv",
      item: kv,
    }];
  }
  async function read(record) {
    check(
      ["storage", "r2", "kv"].includes(record?.kind),
      "staging_source_record_rejected",
    );
    const source = record.kind === "storage" ? "storage" : "sites";
    await verify(source);
    const args = record.kind === "storage"
      ? { bucket: record.item.bucket, name: record.item.name }
      : { name: record.item.key || record.item.name };
    const r = await call(source, record.kind + ".get", args, 2 * 1024 * 1024);
    if (record.kind !== "kv") {
      try {
        check(
          r.bytes.length === Number(record.item.size) &&
            (!record.item.etag ||
              wireEtag(r.headers.get("etag")) === wireEtag(record.item.etag)),
          "staging_source_version_changed",
        );
      } catch (error) {
        r.bytes.fill(0);
        throw error;
      }
    }
    return r.bytes;
  }
  function close() {
    closed = true;
    http.close();
    Object.values(readers).forEach((x) => x.secret.fill(0));
  }
  if (complete) {
    return Object.freeze({
      async request(input) {
        check(
          input && typeof input === "object" &&
            Object.keys(input).every((k) =>
              ["source", "operation", "bucket", "name"].includes(k)
            ),
          "staging_transport_request_rejected",
        );
        const { source, operation, ...args } = input;
        check(
          typeof operation === "string",
          "staging_transport_request_rejected",
        );
        const limit = operation === "metadata"
          ? 16384
          : operation?.endsWith(".get")
          ? cap.maxObjectBytes
          : 16 * 1024 * 1024;
        const result = await call(source, operation, args, limit);
        try {
          return new Response(result.bytes, {
            status: result.status,
            headers: result.headers,
          });
        } finally {
          result.bytes.fill(0);
        }
      },
      usage: http.usage,
      close,
    });
  }
  return Object.freeze({
    catalogs,
    select,
    read,
    usage: http.usage,
    close,
  });
}
