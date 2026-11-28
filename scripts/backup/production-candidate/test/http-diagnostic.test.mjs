import { test } from "node:test";
import assert from "node:assert/strict";
import { boundedHttp, safeHttpDiagnostic } from "../http.mjs";
test("upload path suffix and named object path never enter the diagnostic", async () => {
  const http = boundedHttp({
    maxRequests: 2,
    maxBytes: 1000,
    fetcher: () => new Response("secret", { status: 503 }),
  });
  for (
    const [url, operation] of [[
      "https://pod-test.backblazeb2.com/b2api/v4/b2_upload_file/private-id/private-token",
      "b2_upload_file",
    ], [
      "https://f001.backblazeb2.com/file/private-bucket/private-object",
      "b2_named_download",
    ]]
  ) {
    await assert.rejects(
      http.request(url),
      (e) =>
        e.httpDiagnostic.operation === operation &&
        !JSON.stringify(e).includes("private-"),
    );
  }
});
test("HTTP rejection reports only status and fixed operation, cancels body and never retries", async () => {
  let calls = 0, cancelled = false;
  const http = boundedHttp({
    maxRequests: 2,
    maxBytes: 1000,
    fetcher: () => {
      calls++;
      return new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
        { status: 503 },
      );
    },
  });
  await assert.rejects(
    http.request(
      "https://api001.backblazeb2.com/b2api/v4/b2_get_file_info?token=do-not-log",
      {
        headers: { Authorization: "do-not-log" },
      },
    ),
    (e) => {
      assert.equal(e.safeCode, "http_response_rejected");
      assert.deepEqual(e.httpDiagnostic, {
        status: 503,
        operation: "b2_get_file_info",
      });
      assert.equal(JSON.stringify(e).includes("do-not-log"), false);
      return true;
    },
  );
  assert.equal(calls, 1);
  assert.equal(cancelled, true);
});
test("diagnostic allowlist rejects arbitrary operations and strips all other fields", () => {
  assert.equal(
    safeHttpDiagnostic({ status: 403, operation: "credential-value" }),
    undefined,
  );
  assert.equal(
    safeHttpDiagnostic({ status: "403", operation: "b2_upload_file" }),
    undefined,
  );
  assert.deepEqual(
    safeHttpDiagnostic({
      status: 403,
      operation: "b2_upload_file",
      body: "secret",
      url: "secret",
    }),
    { status: 403, operation: "b2_upload_file" },
  );
});
test("unknown hosts and thrown fetcher data cannot inject provider details", async () => {
  const http = boundedHttp({
    maxRequests: 2,
    maxBytes: 1000,
    fetcher: () => new Response("secret", { status: 403 }),
  });
  await assert.rejects(
    http.request("https://untrusted.example/b2_get_file_info"),
    (e) => e.httpDiagnostic.operation === "other_request",
  );
  const thrown = boundedHttp({
    maxRequests: 1,
    maxBytes: 1000,
    fetcher: () => {
      throw Object.assign(Error("secret"), {
        httpDiagnostic: { status: 403, operation: "b2_get_file_info" },
      });
    },
  });
  await assert.rejects(
    thrown.request("https://api.backblazeb2.com"),
    (e) => e.httpDiagnostic === undefined && !e.message.includes("secret"),
  );
});
