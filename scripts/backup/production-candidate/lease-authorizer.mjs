import { limitedBody } from "./limited-body.mjs";
// Portable Cloudflare/Deno online authority. No source is read on authority failure.
export function createLeaseAuthorizer(
  config,
  env,
  kind,
  { fetcher = fetch, now = Date.now } = {},
) {
  const origin = config.observed?.leaseAuthorityOrigin;
  const authorityKey = env.BACKUP_LEASE_AUTHORITY_KEY ??
    env.BACKUP_EXPORT_HMAC_HEX;
  if (
    typeof origin !== "string" || new URL(origin).origin !== origin ||
    !origin.startsWith("https://") ||
    env.BACKUP_LEASE_AUTHORITY_URL !== origin ||
    typeof authorityKey !== "string" ||
    authorityKey.length < 32
  ) throw Error("lease_authority_configuration_required");
  return async ({ request, recheck = false }) => {
    const operationId = request.headers.get("x-backup-operation-id");
    if (!/^[a-z0-9-]{1,100}$/.test(operationId || "")) return false;
    const path = "/authorize-" + kind,
      timestamp = String(now()),
      nonce = crypto.randomUUID(),
      body = JSON.stringify({ operationId, recheck });
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(authorityKey),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signature = [
      ...new Uint8Array(
        await crypto.subtle.sign(
          "HMAC",
          key,
          new TextEncoder().encode(
            "xfinder-backup-coordinator-v1\n" + timestamp + "\n" + nonce +
              "\n" + path + "\n" + body,
          ),
        ),
      ),
    ].map((b) => b.toString(16).padStart(2, "0")).join("");
    const response = await fetcher(origin + path, {
      method: "POST",
      // Workers supports manual redirects; signed lease queries must never follow Location.
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
      headers: {
        "content-type": "application/json",
        "x-coordinator-time": timestamp,
        "x-coordinator-nonce": nonce,
        "x-coordinator-signature": signature,
      },
      body,
    });
    if (!response.ok || response.redirected) {
      await response.body?.cancel().catch(() => {});
      return false;
    }
    const bytes = await limitedBody(response, 16384);
    try {
      const result = JSON.parse(new TextDecoder().decode(bytes));
      return result.allowed === true && result.expiresAt > now();
    } finally {
      bytes.fill(0);
    }
  };
}
