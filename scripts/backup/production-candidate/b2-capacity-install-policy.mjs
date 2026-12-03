export function allowB2CapacityInstallRequest(url, options, context) {
  try {
    const u = new URL(url), method = options.method ?? "GET";
    if (
      u.protocol !== "https:" || u.username || u.password || u.port || u.hash
    ) return false;
    if (
      method === "GET" && u.hostname === "api.backblazeb2.com" &&
      u.pathname === "/b2api/v4/b2_authorize_account" && !u.search
    ) return true;
    const api = /^api[0-9]+\.backblazeb2\.com$/.test(u.hostname);
    // B2's authorized downloadUrl uses fNNN, independently of its apiUrl host.
    if (
      method === "GET" &&
      (api || /^f[0-9]+\.backblazeb2\.com$/.test(u.hostname)) &&
      u.pathname === "/b2api/v4/b2_download_file_by_id"
    ) {
      return Boolean(context.fileId) &&
        u.searchParams.get("fileId") === context.fileId &&
        [...u.searchParams.keys()].join(",") === "fileId";
    }
    if (u.search) return false;
    if (api && method === "POST") {
      const body = JSON.parse(options.body),
        operation = u.pathname.split("/").at(-1);
      if (u.pathname !== "/b2api/v4/" + operation) return false;
      if (operation === "b2_delete_key") {
        return Boolean(context.newKeyId) &&
          body.applicationKeyId === context.newKeyId;
      }
      if (operation === "b2_get_file_info") {
        return Boolean(context.fileId) && body.fileId === context.fileId;
      }
      if (
        [
          "b2_get_upload_url",
          "b2_list_file_versions",
          "b2_list_unfinished_large_files",
        ].includes(operation)
      ) return context.bucketIds.includes(body.bucketId);
      if (["b2_list_keys", "b2_list_buckets"].includes(operation)) {
        return body.accountId === context.accountReference;
      }
      if (operation === "b2_create_key") {
        return body.accountId === context.accountReference &&
          body.keyName === context.keyName &&
          Array.isArray(body.capabilities) &&
          [...body.capabilities].sort().join(",") === "listBuckets,listFiles" &&
          !body.bucketIds && !body.bucketId && !body.namePrefix &&
          Number.isSafeInteger(body.validDurationInSeconds) &&
          body.validDurationInSeconds > 0 &&
          body.validDurationInSeconds <= 90 * 86400;
      }
    }
    return method === "POST" &&
      /^(?:pod-[a-z0-9-]+|api[0-9]+)\.(?:backblazeb2|backblaze)\.com$/.test(
        u.hostname,
      ) && options.body instanceof Uint8Array &&
      /^production\/recovery\/b2-capacity-reader-20261129(?:-r2)?\/b2-capacity-reader\.age$/
        .test(context.objectName) &&
      decodeURIComponent(
          new Headers(options.headers).get("x-bz-file-name") ?? "",
        ) === context.objectName;
  } catch {
    return false;
  }
}
