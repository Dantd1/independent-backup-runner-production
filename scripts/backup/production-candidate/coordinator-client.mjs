import { createHmac, randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import { requireSafe as check } from "./http.mjs";
import { limitedBody } from "./limited-body.mjs";
import {
  GITHUB_REVIEW_BLOCKED,
  reviewGithubFailureReply,
} from "./automatic-review-github-diagnostic.mjs";
export function createCoordinatorClient(
  { url, key, fetcher = fetch, now = Date.now, localTest = false },
) {
  const base = new URL(url);
  check(
    base.pathname === "/" && !base.username && !base.password && !base.search &&
      !base.hash &&
      (base.protocol === "https:" ||
        localTest && base.hostname === "127.0.0.1" &&
          base.protocol === "http:"),
    "coordinator_endpoint_rejected",
  );
  check(Buffer.isBuffer(key) && key.length >= 32, "coordinator_key_required");
  const secret = Buffer.from(key);
  let closed = false;
  const call = async (path, input = {}) => {
    check(!closed, "coordinator_client_closed");
    const timestamp = String(now()),
      nonce = randomUUID(),
      body = JSON.stringify(input);
    check(Buffer.byteLength(body) <= 16384, "coordinator_body_limit");
    const signature = createHmac("sha256", secret).update(
      "xfinder-backup-coordinator-v1\n" + timestamp + "\n" + nonce + "\n" +
        path + "\n" + body,
    ).digest("hex");
    const response = await fetcher(new URL(path, base).href, {
      method: "POST",
      // Workers supports manual redirects; never forward signed requests elsewhere.
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
      headers: {
        "content-type": "application/json",
        "x-coordinator-time": timestamp,
        "x-coordinator-nonce": nonce,
        "x-coordinator-signature": signature,
      },
      body,
    });
    if (
      response.redirected || response.status >= 300 && response.status < 400
    ) {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(Error("coordinator_redirect_rejected"), {
        safeCode: "coordinator_redirect_rejected",
        remoteStatus: response.status,
      });
    }
    const bytes = Buffer.from(await limitedBody(response, 65536));
    try {
      const result = JSON.parse(bytes.toString());
      if (!response.ok || response.redirected) {
        const githubReadDiagnostic =
          path === "/consumer/recovery/automatic/reconcile-failure" &&
            ["reconcile", "diagnose"].includes(input?.action) &&
            response.status === 409 &&
            result.status === GITHUB_REVIEW_BLOCKED &&
            [
              "automatic_review_github_read_refused",
              "automatic_review_github_transport_failed",
            ].includes(result.code)
            ? reviewGithubFailureReply({
              safeCode: result.code,
              githubReadDiagnostic: result.githubReadDiagnostic,
            })?.githubReadDiagnostic
            : undefined;
        throw Object.assign(Error("coordinator_remote_denied"), {
          safeCode: "coordinator_remote_denied",
          remoteStatus: response.status,
          ...(githubReadDiagnostic
            ? { remoteGithubReadDiagnostic: githubReadDiagnostic }
            : {}),
          remoteCode:
            /^[a-z0-9_]{1,100}$/.test(result.code || result.status || "")
              ? (result.code || result.status)
              : undefined,
        });
      }
      return result;
    } finally {
      bytes.fill(0);
    }
  };
  return {
    call,
    close() {
      closed = true;
      secret.fill(0);
    },
  };
}
