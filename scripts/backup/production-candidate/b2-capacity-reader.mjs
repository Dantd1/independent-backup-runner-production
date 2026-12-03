import { Buffer } from "node:buffer";
import { boundedHttp, requireSafe as check } from "./http.mjs";
import { runSharedReadOperation } from "./shared-consumption.mjs";

const operations = new Set([
  "b2_list_buckets",
  "b2_list_file_versions",
  "b2_list_unfinished_large_files",
]);
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const add = (a, b) => {
  check(
    count(a) && count(b) && Number.isSafeInteger(a + b),
    "b2_capacity_size_rejected",
  );
  return a + b;
};

// This key must not read file bodies, write objects, or use b2_list_parts.
export async function collectB2AccountCapacity(
  { accountReference, keyId, key, expiresAt, expectedBuckets },
  { fetcher = fetch, now = Date.now, identityOnly = false } = {},
) {
  const at = now(), guard = Date.parse(expiresAt);
  check(
    /^[a-z0-9]+$/.test(accountReference ?? "") &&
      /^[a-zA-Z0-9]{1,128}$/.test(keyId ?? "") && Buffer.isBuffer(key) &&
      key.length > 16 && key.length <= 256 &&
      Number.isFinite(guard) && guard > at && guard - at <= 90 * 86400000 &&
      Array.isArray(expectedBuckets) && expectedBuckets.length === 2 &&
      expectedBuckets.every((b) =>
        /^[a-z0-9]+$/.test(b.id) && typeof b.name === "string"
      ) &&
      new Set(expectedBuckets.map((b) => b.id)).size === 2,
    "b2_capacity_reader_input_rejected",
  );
  const http = boundedHttp({
    fetcher,
    maxRequests: 50,
    maxBytes: 64 * 1048576,
    timeoutMs: 15000,
  });
  let token, basic, endpoint;
  async function json(url, options) {
    let result;
    try {
      result = await http.request(url, options, 8 * 1048576);
      return JSON.parse(result.bytes.toString("utf8"));
    } finally {
      result?.bytes.fill(0);
    }
  }
  try {
    const authBytes = Buffer.concat([Buffer.from(keyId + ":"), key]);
    try {
      basic = "Basic " + authBytes.toString("base64");
    } finally {
      authBytes.fill(0);
    }
    const auth = await json(
      "https://api.backblazeb2.com/b2api/v4/b2_authorize_account",
      {
        method: "GET",
        headers: { Authorization: basic },
      },
    );
    basic = null;
    token = auth.authorizationToken;
    auth.authorizationToken = null;
    const storage = auth.apiInfo?.storageApi, allowed = storage?.allowed;
    check(
      auth.accountId === accountReference && typeof token === "string" &&
        token.length > 0 &&
        Object.keys(auth.apiInfo ?? {}).every((k) => k === "storageApi") &&
        Array.isArray(allowed?.capabilities) &&
        [...allowed.capabilities].sort().join(",") ===
          "listBuckets,listFiles" &&
        (allowed.buckets == null ||
          Array.isArray(allowed.buckets) && allowed.buckets.length === 0) &&
        (allowed.namePrefix == null || allowed.namePrefix === "") &&
        Number.isSafeInteger(auth.applicationKeyExpirationTimestamp) &&
        auth.applicationKeyExpirationTimestamp > at &&
        auth.applicationKeyExpirationTimestamp - at <= 90 * 86400000,
      "b2_capacity_reader_scope_rejected",
    );
    endpoint = new URL(storage.apiUrl);
    check(
      endpoint.protocol === "https:" &&
        /^api[0-9]+\.backblazeb2\.com$/.test(endpoint.hostname) &&
        !endpoint.username && !endpoint.password && !endpoint.port &&
        endpoint.pathname === "/" && !endpoint.search && !endpoint.hash,
      "b2_capacity_endpoint_rejected",
    );
    if (identityOnly === true) {
      return {
        identityVerified: true,
        inventoryComplete: false,
        issuerId: keyId,
        accountReference,
        capabilities: ["listBuckets", "listFiles"],
        keyExpiresAt: new Date(
          Math.min(guard, auth.applicationKeyExpirationTimestamp),
        ).toISOString(),
        usage: http.usage(),
      };
    }
    const call = (operation, body) => {
      check(
        operations.has(operation) && now() - at <= 10 * 60000,
        "b2_capacity_operation_rejected",
      );
      return json(endpoint.origin + "/b2api/v4/" + operation, {
        method: "POST",
        headers: { Authorization: token, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    };
    const listed = await call("b2_list_buckets", {
      accountId: accountReference,
      bucketTypes: ["all"],
    });
    check(
      Array.isArray(listed.buckets) &&
        listed.buckets.length === expectedBuckets.length &&
        new Set(listed.buckets.map((b) => b.bucketId)).size ===
          expectedBuckets.length &&
        listed.buckets.every((b) =>
          b.bucketType === "allPrivate" &&
          expectedBuckets.some((e) =>
            e.id === b.bucketId && e.name === b.bucketName
          )
        ),
      "b2_capacity_bucket_set_changed",
    );
    const buckets = [];
    let entries = 0, totalStoredBytes = 0;
    for (const bucket of listed.buckets) {
      let cursor,
        allVersionBytes = 0,
        currentBytes = 0,
        currentFiles = 0,
        uploadVersions = 0,
        hideMarkers = 0;
      const versions = new Set(), names = new Set(), cursors = new Set();
      do {
        const page = await call("b2_list_file_versions", {
          bucketId: bucket.bucketId,
          maxFileCount: 1000,
          ...(cursor
            ? { startFileName: cursor.name, startFileId: cursor.id }
            : {}),
        });
        check(
          Array.isArray(page.files) && page.files.length <= 1000,
          "b2_capacity_versions_rejected",
        );
        for (const file of page.files) {
          check(
            ++entries <= 100000 && typeof file.fileId === "string" &&
              file.fileId.length > 0 &&
              typeof file.fileName === "string" && !versions.has(file.fileId),
            "b2_capacity_versions_rejected",
          );
          versions.add(file.fileId);
          check(
            file.action !== "start",
            "b2_capacity_unfinished_upload_requires_review",
          );
          check(
            file.action === "upload" || file.action === "hide",
            "b2_capacity_versions_rejected",
          );
          const newest = !names.has(file.fileName);
          names.add(file.fileName);
          if (file.action === "upload") {
            allVersionBytes = add(allVersionBytes, file.contentLength);
            uploadVersions++;
            if (newest) {
              currentFiles++;
              currentBytes = add(currentBytes, file.contentLength);
            }
          } else hideMarkers++;
        }
        check(
          Boolean(page.nextFileName) === Boolean(page.nextFileId),
          "b2_capacity_cursor_rejected",
        );
        cursor = page.nextFileName
          ? { name: page.nextFileName, id: page.nextFileId }
          : null;
        if (cursor) {
          const value = JSON.stringify(cursor);
          check(
            !cursors.has(value) && page.files.length > 0,
            "b2_capacity_cursor_rejected",
          );
          cursors.add(value);
        }
      } while (cursor);
      const unfinished = await call("b2_list_unfinished_large_files", {
        bucketId: bucket.bucketId,
        maxFileCount: 1,
      });
      check(
        Array.isArray(unfinished.files),
        "b2_capacity_unfinished_response_rejected",
      );
      check(
        unfinished.files.length === 0 && !unfinished.nextFileId,
        "b2_capacity_unfinished_upload_requires_review",
      );
      buckets.push({
        bucketId: bucket.bucketId,
        bucketName: bucket.bucketName,
        bucketType: bucket.bucketType,
        allVersionBytes,
        currentBytes,
        currentFiles,
        uploadVersions,
        hideMarkers,
        historicalUploadBytes: allVersionBytes - currentBytes,
        unfinishedFiles: 0,
        unfinishedPartBytes: 0,
        totalStoredBytes: allVersionBytes,
      });
      totalStoredBytes = add(totalStoredBytes, allVersionBytes);
    }
    return {
      observedAt: new Date(at).toISOString(),
      completedAt: new Date(now()).toISOString(),
      inventoryComplete: true,
      fileBodiesRead: false,
      buckets,
      totalStoredBytes,
      issuerId: keyId,
      keyExpiresAt: new Date(
        Math.min(guard, auth.applicationKeyExpirationTimestamp),
      ).toISOString(),
      usage: http.usage(),
    };
  } catch (error) {
    // JSON/transport errors must not reflect provider bodies or credentials.
    const known = new Set([
      "b2_capacity_size_rejected",
      "b2_capacity_reader_scope_rejected",
      "b2_capacity_endpoint_rejected",
      "b2_capacity_operation_rejected",
      "b2_capacity_bucket_set_changed",
      "b2_capacity_versions_rejected",
      "b2_capacity_unfinished_upload_requires_review",
      "b2_capacity_cursor_rejected",
      "b2_capacity_unfinished_response_rejected",
      "http_budget_or_closed",
      "http_deadline",
      "http_response_rejected",
    ]);
    check(
      false,
      known.has(error?.safeCode) ? error.safeCode : "b2_capacity_read_failed",
    );
  } finally {
    token = null;
    basic = null;
    http.close();
  }
}

export function runBudgetedB2CapacityReader(
  input,
  {
    authority,
    operationId,
    fetcher = fetch,
    now = Date.now,
    otherCostUpperMicroUSD = 0,
  } = {},
) {
  check(
    Number.isSafeInteger(otherCostUpperMicroUSD) &&
      otherCostUpperMicroUSD >= 0 && otherCostUpperMicroUSD <= 100,
    "b2_capacity_control_cost_invalid",
  );
  return runSharedReadOperation({
    accountReference: input.accountReference,
    operationId,
    participant: "recovery",
    maxDownloadBytes: 64 * 1048576,
    maxRequests: 50,
    leaseMs: 10 * 60000,
    otherCostUpperMicroUSD,
    budget: {
      source: "account_ledger",
      monthUTC: new Date(now()).toISOString().slice(0, 7),
    },
  }, {
    authority,
    now,
    fetcher,
    allowRequest(url, options) {
      const u = new URL(url);
      if (
        u.protocol !== "https:" || u.username || u.password || u.port ||
        u.search || u.hash
      ) return false;
      if (u.hostname === "api.backblazeb2.com") {
        return options.method === "GET" &&
          u.pathname === "/b2api/v4/b2_authorize_account";
      }
      return options.method === "POST" &&
        /^api[0-9]+\.backblazeb2\.com$/.test(u.hostname) &&
        /^\/b2api\/v4\/b2_(list_buckets|list_file_versions|list_unfinished_large_files)$/
          .test(u.pathname);
    },
    work: ({ request }) =>
      collectB2AccountCapacity(input, {
        now,
        fetcher: async (u, o) => {
          const reply = await request(u, o, 8 * 1048576);
          try {
            return new Response(reply.bytes, {
              status: reply.status,
              headers: reply.headers,
            });
          } finally {
            reply.bytes.fill(0);
          }
        },
      }),
  });
}
