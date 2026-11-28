// Hosted Supabase uses an internal HTTP origin. Bind normalization to server
// environment identity, never to caller-controlled forwarding headers.
export function normalizeStorageRuntimeRequest(request, {
  publicUrl,
  projectRef,
  functionId,
  deploymentId,
} = {}) {
  const url = new URL(request.url);
  const parts = typeof deploymentId === "string" ? deploymentId.split("_") : [];
  const bound = /^[a-z0-9]{20}$/.test(projectRef || "") &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(
      functionId || "",
    ) &&
    publicUrl === `https://${projectRef}.supabase.co` &&
    parts.length === 3 && parts[0] === projectRef && parts[1] === functionId &&
    /^[1-9]\d*$/.test(parts[2]);
  if (
    !bound || url.pathname !== "/production-backup-export" ||
    (url.protocol !== "http:" && url.origin !== publicUrl) ||
    url.username || url.password || url.search || url.hash ||
    request.method !== "POST" || request.headers.has("origin") ||
    request.headers.has("cookie")
  ) return request;
  return new Request(
    `${publicUrl}/functions/v1/production-backup-export`,
    request,
  );
}
