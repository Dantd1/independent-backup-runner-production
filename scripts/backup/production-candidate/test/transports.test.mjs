import { test } from "node:test";
import assert from "node:assert/strict";
import * as age from "age-encryption";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { boundedHttp, createAuthenticatedReadTransport } from "../http.mjs";
import { createB2Destination } from "../b2.mjs";
import {
  createEncryptedArchive,
  restoreEncryptedArchive,
} from "../archive.mjs";
import { createSourceReaders } from "../sources.mjs";
import { networkFixture } from "./network-fixture.mjs";
const limits = {
  maxRequests: 100,
  maxBytes: 1000000,
  maxUploadBytes: 1000000,
  timeoutMs: 2000,
};
const b2 = (f) =>
  createB2Destination(f.config, {
    ...limits,
    keys: f.keys,
    fetcher: f.fetcher,
    now: () => f.now,
  });
test("authenticated source reads reject invalid signatures and unsupported operations", async () => {
  const f = await networkFixture();
  let good, bad;
  try {
    good = createAuthenticatedReadTransport(f.config, {
      ...limits,
      keys: f.keys,
      fetcher: f.fetcher,
      now: () => f.now,
    });
    assert.equal(
      (await good.request({ source: "storage", operation: "metadata" })).status,
      200,
    );
    const before = f.state.requests;
    await assert.rejects(
      good.request({ source: "storage", operation: "delete" }),
      /operation_rejected/,
    );
    assert.equal(f.state.requests, before);
    bad = createAuthenticatedReadTransport(f.config, {
      ...limits,
      keys: { storage: Buffer.alloc(32), sites: Buffer.alloc(32) },
      fetcher: f.fetcher,
      now: () => f.now,
    });
    await assert.rejects(
      bad.request({ source: "storage", operation: "metadata" }),
      /response_rejected/,
    );
    good.close();
    await assert.rejects(
      good.request({ source: "storage", operation: "metadata" }),
      /closed/,
    );
  } finally {
    good?.close();
    bad?.close();
    await f.close();
  }
});
test("deadline covers body consumption, ignored abort and size/request budgets", async () => {
  const stall = boundedHttp({
    maxRequests: 2,
    maxBytes: 10,
    timeoutMs: 30,
    fetcher: () => new Promise(() => {}),
  });
  await assert.rejects(stall.request("https://example.test"), /deadline/);
  const body = boundedHttp({
    maxRequests: 1,
    maxBytes: 10,
    timeoutMs: 30,
    fetcher: async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array([1]));
          },
        }),
      ),
  });
  await assert.rejects(body.request("https://example.test"), /deadline/);
  const large = boundedHttp({
    maxRequests: 1,
    maxBytes: 2,
    timeoutMs: 100,
    fetcher: async () => new Response("abc"),
  });
  await assert.rejects(large.request("https://example.test"), /bytes_exceeded/);
  await assert.rejects(large.request("https://example.test"), /budget/);
  const redirect = boundedHttp({
    maxRequests: 1,
    maxBytes: 10,
    timeoutMs: 100,
    fetcher: async () => new Response("", { status: 302 }),
  });
  await assert.rejects(
    redirect.request("https://example.test"),
    /response_rejected/,
  );
});
test("B2 refuses staging prefix, excessive permissions, expiration and foreign endpoint", async () => {
  for (const mode of ["wrong-prefix", "excessive", "expired", "evil-host"]) {
    const f = await networkFixture();
    const d = b2(f);
    f.state.mode = mode;
    try {
      await assert.rejects(d.get("production/test.age", 1000));
      assert.equal(f.state.requests, 1);
    } finally {
      d.close();
      await f.close();
    }
  }
  const f = await networkFixture(), d = b2(f);
  try {
    await assert.rejects(
      d.put("staging/test.age", Buffer.from("abc"), f.now + 10000),
      /scope/,
    );
    await assert.rejects(
      d.put("production/plain.age", Buffer.from("abc"), f.now + 10000),
      /ciphertext_required/,
    );
    assert.equal(f.state.requests, 0);
  } finally {
    d.close();
    await f.close();
  }
});
test("source HMAC transport and B2 encrypted persistence restore after server restart in a new process", async () => {
  const f = await networkFixture();
  const d = b2(f),
    source = createAuthenticatedReadTransport(f.config, {
      ...limits,
      keys: f.keys,
      fetcher: f.fetcher,
      now: () => f.now,
    });
  try {
    const identity = await age.generateX25519Identity();
    const archive = createEncryptedArchive(f.config, {
      destination: d,
      recipient: await age.identityToRecipient(identity),
      maxCipherBytes: 1000000,
      retainUntil: f.now + 86400000,
      now: f.now,
    });
    const readers = createSourceReaders(f.config, {
      request: source.request,
      maxRequests: 20,
      maxBytes: 100000,
      maxObjectBytes: 1000,
      now: () => f.now,
    });
    await readers.validateReadback({
      consume: (bytes, meta) => archive.append(bytes, meta),
    });
    const sealed = await archive.finish();
    assert.equal(sealed.records, 3);
    assert.equal(sealed.recoveryVerified, false);
    source.close();
    d.close();
    const requests = f.state.sourceRequests;
    await f.restart();
    const input = {
      config: f.config,
      base: f.base,
      now: f.now,
      identity,
      manifestName: sealed.manifestName,
      reader: f.keys.Reader.toString("base64"),
    };
    const child = spawn(process.execPath, [
      fileURLToPath(new URL("./restore-child.mjs", import.meta.url)),
    ], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (c) => output += c);
    child.stderr.resume();
    const done = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
    child.stdin.end(JSON.stringify(input));
    assert.equal(await done, 0);
    assert.equal(JSON.parse(output).recordsVerified, 3);
    assert.equal(f.state.sourceRequests, requests);
  } finally {
    source.close();
    d.close();
    await f.close();
  }
});
test("retention failure, corruption and upload limits prevent archive completion or recovery", async () => {
  for (const mode of ["retention-missing", "corrupt", "budget"]) {
    const f = await networkFixture();
    const d = b2(f);
    try {
      f.state.mode = mode;
      const identity = await age.generateX25519Identity();
      const a = createEncryptedArchive(f.config, {
        destination: d,
        recipient: await age.identityToRecipient(identity),
        maxCipherBytes: mode === "budget" ? 1 : 1000000,
        retainUntil: f.now + 10000,
        now: f.now,
      });
      await assert.rejects(a.append(Buffer.from("abc"), { kind: "database" }));
      await assert.rejects(a.finish(), /state/);
      assert.equal(f.state.uploads, mode === "budget" ? 0 : 1);
    } finally {
      d.close();
      await f.close();
    }
  }
  const f = await networkFixture(), d = b2(f);
  try {
    const identity = await age.generateX25519Identity(),
      a = createEncryptedArchive(f.config, {
        destination: d,
        recipient: await age.identityToRecipient(identity),
        maxCipherBytes: 1000000,
        retainUntil: f.now + 10000,
        now: f.now,
      });
    await a.append(Buffer.from("abc"), { kind: "database" });
    const sealed = await a.finish();
    f.state.mode = "corrupt";
    let consumed = 0;
    await assert.rejects(
      restoreEncryptedArchive(f.config, {
        destination: d,
        identity,
        manifestName: sealed.manifestName,
        maxCipherBytes: 1000000,
        maxObjects: 10,
        consume: () => consumed++,
      }),
    );
    assert.equal(consumed, 0);
  } finally {
    d.close();
    await f.close();
  }
});
