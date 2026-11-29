import { createServer } from "node:http";
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fixture } from "../fixture.mjs";
export async function networkFixture(
  { pilot = false, staging = false, now: suppliedNow } = {},
) {
  const root = path.resolve("scratch", "backup-transport-tests");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "case-"));
  const now = suppliedNow ?? Date.parse("2026-11-25T23:00:00Z"),
    config = fixture(now),
    p = config.anchors.production;
  if (pilot) {
    p.b2Name = "xfinder-backup-staging-20261120";
    p.b2BucketId = "0".repeat(24);
    p.prefix = "pilot/candidate-v8-20261126/";
  }
  if (staging) {
    Object.assign(p, {
      environment: "staging",
      projectRef: "qlwmpfdvctjutstrfloo",
      cfAccount: "251e823769fb08170ddc30eacefa2b6c",
      r2Bucket: "xfinder-sites-staging",
      kvNamespace: "a9b18e99073848d0b3c79bc60ab0cfe0",
      b2Name: "xfinder-backup-staging-20261120",
      b2BucketId: "06ceb12620a1fa94a11f0e15",
      prefix: "staging/",
    });
  }
  const keys = {
    Reader: randomBytes(32),
    Writer: randomBytes(32),
    storage: randomBytes(32),
    sites: randomBytes(32),
  };
  const state = { requests: 0, sourceRequests: 0, uploads: 0, mode: null };
  const clock = () => state.clock ?? now;
  let server, base, index = {}, versions = {};
  async function start() {
    try {
      const stored = JSON.parse(
        await readFile(path.join(dir, "index.json"), "utf8"),
      );
      index = stored.latest;
      versions = stored.versions;
    } catch {
      index = {};
      versions = {};
    }
    server = createServer(async (req, res) => {
      try {
        state.requests++;
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const raw = Buffer.concat(chunks);
        const url = new URL(req.url, "http://localhost"),
          op = url.pathname.split("/").at(-1);
        const json = (body, status = 200) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(body));
        };
        if (op === "production-backup-export") {
          state.sourceRequests++;
          const source = req.headers["x-fixture-host"] ===
              new URL(`https://${p.projectRef}.supabase.co`).hostname
            ? "storage"
            : "sites";
          if (state.handlers?.[source]) {
            const response = await state.handlers[source](
              new Request(
                "https://" + req.headers["x-fixture-host"] + url.pathname,
                { method: req.method, headers: req.headers, body: raw },
              ),
            );
            res.writeHead(
              response.status,
              Object.fromEntries(response.headers),
            );
            return res.end(Buffer.from(await response.arrayBuffer()));
          }
          const time = req.headers["x-backup-time"],
            sig = Buffer.from(req.headers["x-backup-signature"] || "", "hex");
          const expected = createHmac("sha256", keys[source]).update(
            time + "\n" + raw.toString(),
          ).digest();
          if (
            sig.length !== expected.length || !timingSafeEqual(sig, expected) ||
            req.headers["x-backup-key-id"] !==
              config.observed.credentials[source].issuerId ||
            Math.abs(Number(time) - now) > 300000
          ) return json({ error: "reader_denied" }, 403);
          if (state.mode === "source-stall") return;
          const { operation } = JSON.parse(raw);
          if (operation === "metadata") {
            return json({
              environment: "production",
              readOnly: true,
              projectRef: p.projectRef,
              keyId: config.observed.credentials[source].issuerId,
              expiresAt: new Date(now + 60000).toISOString(),
              r2Bucket: p.r2Bucket,
              kvNamespace: p.kvNamespace,
            });
          }
          if (operation === "catalog") {
            return json({
              catalog: {
                buckets: [{ id: "private" }],
                objects: [{
                  bucket: "private",
                  name: "a",
                  size: 3,
                  etag: "v1",
                }],
              },
            });
          }
          if (operation === "sites.catalog") {
            return json({
              objects: [{ key: "site/a", size: 3, etag: "v1" }],
              keys: [{ name: "host:a" }],
            });
          }
          if (["storage.get", "r2.get", "kv.get"].includes(operation)) {
            res.writeHead(200, { etag: "v1" });
            return res.end("abc");
          }
          return json({ error: "operation_denied" }, 403);
        }
        if (op === "b2_authorize_account") {
          let role;
          for (const r of ["Reader", "Writer"]) {
            const basic = "Basic " +
              Buffer.from(
                config.observed.credentials["destination" + r].issuerId + ":" +
                  keys[r].toString(),
              ).toString("base64");
            if (req.headers.authorization === basic) role = r;
          }
          if (!role) return json({ error: "denied" }, 401);
          const capabilities = role === "Writer"
            ? ["writeFiles", "writeFileRetentions"]
            : pilot
            ? ["readFiles", "readFileRetentions"]
            : [
              "listAllBucketNames",
              "listBuckets",
              "listFiles",
              "readFiles",
              "readFileRetentions",
            ];
          if (state.mode === "excessive") capabilities.push("deleteFiles");
          return json({
            authorizationToken: "synthetic-" + role,
            applicationKeyExpirationTimestamp: state.mode === "expired"
              ? clock()
              : clock() + 60000,
            apiInfo: {
              storageApi: {
                apiUrl: "https://api001.backblazeb2.com",
                downloadUrl: state.mode === "evil-host"
                  ? "https://example.com"
                  : "https://f001.backblazeb2.com",
                allowed: {
                  buckets: [{ id: p.b2BucketId }],
                  namePrefix: state.mode === "wrong-prefix"
                    ? "staging/"
                    : p.prefix,
                  capabilities,
                },
              },
            },
          });
        }
        if (op === "b2_list_file_versions") {
          const body = JSON.parse(raw);
          if (
            req.headers.authorization !== "synthetic-Reader" ||
            body.bucketId !== p.b2BucketId
          ) return json({}, 403);
          return json({
            files: Object.values(versions).filter((file) =>
              file.fileName.startsWith(body.prefix)
            ).map((file) => ({ ...file, action: "upload" })),
          });
        }
        if (op === "b2_get_upload_url") {
          if (
            req.headers.authorization !== "synthetic-Writer" ||
            JSON.parse(raw).bucketId !== p.b2BucketId
          ) return json({}, 403);
          return json({
            bucketId: p.b2BucketId,
            uploadUrl: "https://pod-000-1007-13.backblaze.com/upload",
            authorizationToken: "synthetic-upload",
          });
        }
        if (op === "upload") {
          if (req.headers.authorization !== "synthetic-upload") {
            return json({}, 403);
          }
          const name = decodeURIComponent(req.headers["x-bz-file-name"]);
          const id = "file-" + (++state.uploads);
          await writeFile(path.join(dir, id + ".age"), raw);
          index[name] = {
            fileId: id,
            bucketId: p.b2BucketId,
            fileName: name,
            contentLength: raw.length,
            contentSha1: createHash("sha1").update(raw).digest("hex"),
            fileRetention: {
              isClientAuthorizedToRead: true,
              value: {
                mode: "compliance",
                retainUntilTimestamp: Number(
                  req.headers["x-bz-file-retention-retain-until-timestamp"],
                ),
              },
            },
          };
          versions[id] = index[name];
          await writeFile(
            path.join(dir, "index.json"),
            JSON.stringify({ latest: index, versions }),
          );
          return json(index[name]);
        }
        if (op === "b2_get_file_info") {
          if (req.headers.authorization !== "synthetic-Reader") {
            return json({}, 403);
          }
          const item = structuredClone(
            Object.values(versions).find((f) =>
              f.fileId === JSON.parse(raw).fileId
            ),
          );
          if (!item) return json({}, 404);
          if (state.mode === "retention-missing") {
            item.fileRetention.value.mode = null;
          }
          return json(item);
        }
        if (op === "b2_update_file_retention") {
          if (state.mode === "retention-write-denied") return json({}, 403);
          if (req.headers.authorization !== "synthetic-Writer") {
            return json({}, 403);
          }
          const body = JSON.parse(raw), item = versions[body.fileId];
          if (
            !item || body.fileName !== item.fileName ||
            body.fileRetention.mode !== "compliance" ||
            body.fileRetention.retainUntilTimestamp <
              item.fileRetention.value.retainUntilTimestamp
          ) return json({}, 403);
          item.fileRetention.value = body.fileRetention;
          if (index[item.fileName]?.fileId === item.fileId) {
            index[item.fileName] = item;
          }
          await writeFile(
            path.join(dir, "index.json"),
            JSON.stringify({ latest: index, versions }),
          );
          return json(item);
        }
        if (op === "b2_download_file_by_id") {
          if (req.headers.authorization !== "synthetic-Reader") {
            return json({}, 403);
          }
          const item = versions[url.searchParams.get("fileId")];
          if (!item) return json({}, 404);
          const bytes = await readFile(path.join(dir, item.fileId + ".age"));
          if (state.mode === "corrupt" || state.corruptId === item.fileId) {
            bytes[0] ^= 1;
          }
          res.writeHead(200, {
            "x-bz-file-id": item.fileId,
            "x-bz-file-name": encodeURIComponent(item.fileName),
          });
          return res.end(bytes);
        }
        if (url.pathname.startsWith("/file/" + p.b2Name + "/")) {
          if (req.headers.authorization !== "synthetic-Reader") {
            return json({}, 403);
          }
          const name = url.pathname.slice(("/file/" + p.b2Name + "/").length)
              .split("/").map(decodeURIComponent).join("/"),
            item = index[name];
          if (!item) return json({}, 404);
          if (req.method === "HEAD") {
            res.writeHead(200, {
              "x-bz-file-id": item.fileId,
              "x-bz-file-name": encodeURIComponent(name),
              "content-length": String(item.contentLength),
              "x-bz-content-sha1": item.contentSha1,
              "x-bz-file-retention-mode": state.mode === "retention-missing"
                ? ""
                : item.fileRetention.value.mode,
              "x-bz-file-retention-retain-until-timestamp": String(
                item.fileRetention.value.retainUntilTimestamp,
              ),
            });
            return res.end();
          }
          const bytes = await readFile(path.join(dir, item.fileId + ".age"));
          if (state.mode === "corrupt") bytes[0] ^= 1;
          res.writeHead(200, {
            "x-bz-file-id": item.fileId,
            "x-bz-file-name": encodeURIComponent(name),
          });
          return res.end(bytes);
        }
        json({}, 404);
      } catch {
        res.writeHead(500);
        res.end();
      }
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = "http://127.0.0.1:" + server.address().port;
  }
  await start();
  async function stop() {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  return {
    config,
    keys,
    state,
    now,
    dir,
    get base() {
      return base;
    },
    fetcher(url, options) {
      const u = new URL(url);
      return fetch(base + u.pathname + u.search, {
        ...options,
        headers: { ...options.headers, "x-fixture-host": u.hostname },
      });
    },
    async restart() {
      await stop();
      await start();
    },
    async close() {
      await stop();
      Object.values(keys).forEach((b) => b.fill(0));
      if (!path.resolve(dir).startsWith(root + path.sep)) {
        throw Error("unsafe_fixture_cleanup");
      }
      await rm(dir, { recursive: true, force: true });
    },
  };
}
