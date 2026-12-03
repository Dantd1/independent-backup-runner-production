import { Buffer } from "node:buffer";
import { createB2Destination, createB2Reader } from "./b2.mjs";
import { runSharedB2Operation } from "./shared-b2-operation.mjs";
import { requireSafe as check } from "./http.mjs";

export async function escrowCapacityReader(
  {
    config,
    keys,
    cipher,
    operationId,
    accountReference,
    credential = "capacity-reader",
  },
  {
    authority,
    fetcher = fetch,
    now = Date.now,
    onUploaded = () => {},
    verifyRecovered,
  } = {},
) {
  check(
    Buffer.isBuffer(cipher) && cipher.length > 0 && cipher.length <= 16384 &&
      typeof verifyRecovered === "function",
    "capacity_escrow_input_rejected",
  );
  const targets = {
    "capacity-reader":
      "production/recovery/capacity-reader-20261129/cloudflare-capacity-reader.age",
    "github-dispatch":
      "production/recovery/dispatch-pat-20261129/github-dispatch.age",
  };
  check(
    Object.hasOwn(targets, credential),
    "credential_escrow_target_rejected",
  );
  const name = targets[credential];
  const until = now() + 30 * 86400000;
  let fileId;
  return await runSharedB2Operation({
    operationId,
    accountReference,
    participant: "vault",
    maxRequests: 32,
    maxDownloadBytes: 2 * 1048576,
    maxUploadBytes: 1048576,
    otherCostUpperMicroUSD: 100,
    leaseMs: 10 * 60000,
    budget: {
      source: "account_ledger",
      monthUTC: new Date(now()).toISOString().slice(0, 7),
    },
  }, {
    authority,
    fetcher,
    now,
    allowRequest(url, options) {
      const u = new URL(url), method = options.method ?? "GET";
      if (
        method === "GET" && u.pathname === "/b2api/v4/b2_authorize_account"
      ) return true;
      if (method === "POST" && u.pathname.endsWith("/b2_get_upload_url")) {
        return JSON.parse(options.body).bucketId ===
          config.anchors.production.b2BucketId;
      }
      if (method === "POST" && u.pathname.endsWith("/b2_get_file_info")) {
        return fileId && JSON.parse(options.body).fileId === fileId;
      }
      if (method === "GET" && u.pathname.endsWith("/b2_download_file_by_id")) {
        return fileId && u.searchParams.get("fileId") === fileId;
      }
      if (method === "POST" && options.body instanceof Uint8Array) {
        const headers = new Headers(options.headers);
        return decodeURIComponent(headers.get("x-bz-file-name") ?? "") ===
            name &&
          options.body.byteLength === cipher.length;
      }
      return false;
    },
    async work({ fetcher: metered, assertLive }) {
      let writer, reader, download;
      try {
        const limits = {
          fetcher: metered,
          now,
          maxRequests: 32,
          maxBytes: 2 * 1048576,
          maxUploadBytes: 1048576,
          timeoutMs: 15000,
        };
        writer = createB2Destination(config, { ...limits, keys });
        const ref = await writer.put(name, cipher, until);
        fileId = ref.fileId;
        const target = {
          name: ref.name,
          fileId: ref.fileId,
          size: ref.size,
          retainUntil: until,
        };
        await onUploaded(target);
        await writer.verifyRetentionVersion(ref, until);
        writer.close();
        writer = undefined;
        reader = createB2Reader(config, {
          ...limits,
          keys: { Reader: keys.Reader },
        });
        await reader.verifyRetentionVersion(ref, until);
        download = await reader.getVersion(ref, 16384);
        check(download.equals(cipher), "capacity_escrow_readback_mismatch");
        await assertLive();
        const recovered = await verifyRecovered(download);
        check(
          recovered?.verified === true,
          "capacity_remote_recovery_required",
        );
        return {
          target,
          retentionVerified: true,
          independentReaderUsed: true,
          recovered,
        };
      } finally {
        download?.fill(0);
        writer?.close();
        reader?.close();
      }
    },
  });
}
