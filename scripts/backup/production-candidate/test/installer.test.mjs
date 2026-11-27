import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  installationPlan,
  installationPlanDigest,
  installDisabledCode,
  installEscrowedInputs,
  validateInputNames,
  verifyInstallationFiles,
} from "../deployment/install.mjs";
import { productionSitesOrigin } from "../policy.mjs";
import { createAuthenticatedReadTransport } from "../http.mjs";
import { createReadExporter } from "../exporters.mjs";
import { renderProductionDeployment } from "../deployment/render.mjs";
import { fixture } from "../fixture.mjs";

function prepared() {
  const p = fixture().anchors.production;
  const plan = installationPlan({
    environment: "production",
    projectRef: p.projectRef,
    cfAccount: p.cfAccount,
    repository: p.repository,
    sitesOrigin: "https://sites.example.invalid",
    workerName: "xfinder-backup-export-production",
    dumpRole: "xfinder_backup_dump_test",
    exportRole: "xfinder_backup_export_test",
  });
  const now = Date.now(), artifactSha256 = "a".repeat(64);
  const approval = {
    ...plan.target,
    approved: true,
    scope: "deploy-disabled-code",
    artifactSha256,
    installationPlanSha256: installationPlanDigest(plan),
    reference: "synthetic-approval",
    expiresAt: new Date(now + 60000).toISOString(),
    zeroIncrementalCostVerified: true,
    releaseVersion: "1.2.3",
    releaseApproval: "Aprovar producao v1.2.3",
    previousStateRecorded: true,
    resourcesAbsentOrExactBaselineReviewed: true,
    exportersConfirmedDisabled: true,
  };
  return { plan, approval, now, artifactSha256 };
}
test("Sites origin accepts explicit HTTPS origin and rejects credentials, paths, port and queries", () => {
  assert.equal(
    productionSitesOrigin({ sitesOrigin: "https://sites.example.invalid" }),
    "https://sites.example.invalid",
  );
  for (
    const sitesOrigin of [
      "http://sites.example.invalid",
      "https://user:pass@sites.example.invalid",
      "https://sites.example.invalid/path",
      "https://sites.example.invalid/?code=x",
      "https://sites.example.invalid/#x",
      "https://sites.example.invalid:444",
      "https://localhost",
    ]
  ) {
    assert.throws(
      () => productionSitesOrigin({ sitesOrigin }),
      /sites_origin_rejected/,
    );
  }
});

test("custom Sites origin is shared by the signed transport, exporter and deployment route", async () => {
  const config = fixture(), now = Date.now();
  config.anchors.production.sitesOrigin = "https://sites.example.invalid";
  const key = Buffer.alloc(32, 7), urls = [];
  const handler = createReadExporter(config, {
    kind: "sites",
    key,
    expiresAt: new Date(now + 60000).toISOString(),
    source: {
      verify: async () => ({
        environment: "production",
        r2Bucket: config.anchors.production.r2Bucket,
        kvNamespace: config.anchors.production.kvNamespace,
      }),
    },
    now: () => now,
  });
  const transport = createAuthenticatedReadTransport(config, {
    keys: { storage: key, sites: key },
    maxRequests: 10,
    maxBytes: 100000,
    now: () => now,
    fetcher: async (url, options) => {
      urls.push(url);
      return handler(new Request(url, options));
    },
  });
  try {
    const response = await transport.request({
      source: "sites",
      operation: "metadata",
    });
    assert.equal((await response.json()).environment, "production");
    assert.equal(
      urls[0],
      "https://sites.example.invalid/internal/production-backup-export",
    );
    const rendered = JSON.parse(
      renderProductionDeployment(config).files["wrangler.production.json"],
    );
    assert.equal(
      rendered.routes[0].pattern,
      "sites.example.invalid/internal/production-backup-export",
    );
  } finally {
    transport.close();
    key.fill(0);
  }
});
test("installer refuses unapproved, wrong scope/target/digest, expired and missing release before execution", async () => {
  const f = prepared();
  let writes = 0;
  for (
    const patch of [
      { approved: false },
      { scope: "publish-generic" },
      { projectRef: "s".repeat(20) },
      { artifactSha256: "b".repeat(64) },
      { installationPlanSha256: "b".repeat(64) },
      { expiresAt: new Date(f.now - 1).toISOString() },
      { releaseApproval: null },
      { previousStateRecorded: false },
      { exportersConfirmedDisabled: false },
    ]
  ) {
    await assert.rejects(
      installDisabledCode(f.plan, { ...f.approval, ...patch }, {
        ...f,
        directory: "/synthetic",
        node: "node",
        wrangler: "wrangler.js",
        execute: async () => {
          writes++;
        },
        verify: async () => {},
      }),
    );
  }
  assert.equal(writes, 0);
});
test("disabled code installation targets only the dedicated exporters and never enables a gate", async () => {
  const f = prepared(), calls = [];
  const result = await installDisabledCode(f.plan, f.approval, {
    ...f,
    directory: "/synthetic",
    node: "node",
    wrangler: "wrangler.js",
    verify: async () => {},
    execute: async (c) => {
      calls.push(c);
    },
  });
  assert.equal(result.captureEnabled, false);
  assert.equal(calls.length, 4);
  assert(calls[0].args.includes("false"));
  assert(calls[1].args.includes("false"));
  assert(!calls[0].args.includes("--env")); // job.if reads repository variables.
  assert(!calls[1].args.includes("--env"));
  assert(calls[2].args.includes("production-backup-export"));
  assert(!JSON.stringify(calls).includes("--prune"));
});
test("ambiguous installer failure records partial state, suppresses provider text and never retries", async () => {
  const f = prepared();
  let calls = 0;
  const events = [];
  await assert.rejects(
    installDisabledCode(f.plan, f.approval, {
      ...f,
      directory: "/synthetic",
      node: "node",
      wrangler: "wrangler.js",
      verify: async () => {},
      execute: async () => {
        if (++calls === 2) throw Error("synthetic-sensitive-provider-text");
      },
      progress: async (e) => {
        events.push(e);
      },
    }),
    /installation_stopped_inspect_before_retry/,
  );
  assert.equal(calls, 2);
  assert.equal(events.at(-1).completed.length, 1);
  assert(!JSON.stringify(events).includes("synthetic-sensitive-provider-text"));
});

test("installation rechecks its approval deadline before every provider step", async () => {
  const f = prepared();
  let clock = f.now, calls = 0;
  await assert.rejects(
    installDisabledCode(f.plan, f.approval, {
      ...f,
      directory: "/synthetic",
      node: "node",
      wrangler: "wrangler.js",
      verify: async () => {},
      clock: () => clock,
      execute: async (command) => {
        calls++;
        assert(command.timeoutMs <= 60000);
        clock = f.now + 60001;
      },
    }),
    /inspect_before_retry/,
  );
  assert.equal(calls, 1);
});
test("input installer requires escrow and rejects admin/identity/activation/cross-project values before all writes", async () => {
  const f = prepared();
  f.approval.scope = "install-escrowed-inputs";
  let writes = 0;
  const options = {
    ...f,
    execute: async () => {
      writes++;
    },
    fetcher: async () => {
      writes++;
    },
  };
  await assert.rejects(
    installEscrowedInputs(f.plan, f.approval, {
      github: { PRODUCTION_DB_PASSWORD: "synthetic" },
    }, options),
    /escrow/,
  );
  options.escrowProof = {
    projectRef: f.plan.target.projectRef,
    reference: "synthetic-recovery",
    independentCiphertextStored: true,
    recoveryVerified: true,
  };
  for (
    const materials of [
      { github: { PRODUCTION_RECOVERY_IDENTITY: "synthetic" } },
      { github: { SUPABASE_ACCESS_TOKEN: "synthetic" } },
      { cloudflare: { BACKUP_EXPORT_ENABLED: "true" } },
      {
        github: { PRODUCTION_DB_PASSWORD: "synthetic" },
        supabase: { INVALID: "synthetic" },
      },
      {
        github: {
          PRODUCTION_BACKUP_INPUT: JSON.stringify({
            config: fixture(),
            execution: { approval: { approved: true } },
          }),
        },
      },
    ]
  ) {
    await assert.rejects(
      installEscrowedInputs(f.plan, f.approval, materials, options),
    );
  }
  assert.equal(writes, 0);
  assert.throws(() =>
    validateInputNames("github", ["PRODUCTION_RECOVERY_IDENTITY"])
  );
});
test("escrowed runner inputs use stdin and wipe the provided command buffers", async () => {
  const f = prepared();
  f.approval.scope = "install-escrowed-inputs";
  let captured;
  const result = await installEscrowedInputs(f.plan, f.approval, {
    github: { PRODUCTION_DB_PASSWORD: "synthetic-test-value" },
  }, {
    ...f,
    escrowProof: {
      projectRef: f.plan.target.projectRef,
      reference: "synthetic",
      independentCiphertextStored: true,
      recoveryVerified: true,
    },
    execute: async (c) => {
      captured = c;
      assert.equal(c.stdin.toString(), "synthetic-test-value");
      assert(!c.args.includes("synthetic-test-value"));
    },
  });
  assert.equal(result.captureEnabled, false);
  assert(captured.stdin.every((v) => v === 0));
});
test("Supabase stays disabled before input writes; Cloudflare HTTP200 failure is not success", async () => {
  const f = prepared();
  f.approval.scope = "install-escrowed-inputs";
  const calls = [], events = [];
  await assert.rejects(
    installEscrowedInputs(f.plan, f.approval, {
      supabase: { BACKUP_EXPORT_HMAC_HEX: "synthetic" },
      cloudflare: { BACKUP_EXPORT_HMAC_HEX: "synthetic" },
    }, {
      ...f,
      env: {
        SUPABASE_ACCESS_TOKEN: "local-only",
        CLOUDFLARE_API_TOKEN: "local-only",
      },
      escrowProof: {
        projectRef: f.plan.target.projectRef,
        reference: "synthetic",
        independentCiphertextStored: true,
        recoveryVerified: true,
      },
      progress: async (e) => events.push(e),
      fetcher: async (url, request) => {
        calls.push({ url, body: JSON.parse(request.body) });
        return url.includes("api.cloudflare")
          ? Response.json({ success: false })
          : new Response(null, { status: 204 });
      },
    }),
    /inspect_before_retry/,
  );
  assert.deepEqual(calls[0].body, [{
    name: "BACKUP_EXPORT_ENABLED",
    value: "false",
  }]);
  assert.equal(calls.length, 3);
  assert.equal(events.at(-1).status, "stopped_inspect_before_retry");
});
test("private installation verifier rejects traversal and altered files", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "backup-install-test-"));
  try {
    await writeFile(path.join(dir, "code.mjs"), "safe");
    const plan = {
      files: [{
        path: "code.mjs",
        bytes: 4,
        sha256: createHash("sha256").update("safe").digest("hex"),
      }],
    };
    await verifyInstallationFiles(plan, dir);
    await writeFile(path.join(dir, "code.mjs"), "edit");
    await assert.rejects(verifyInstallationFiles(plan, dir), /integrity/);
    plan.files[0].path = "../outside";
    await assert.rejects(verifyInstallationFiles(plan, dir), /path_rejected/);
  } finally {
    assert(
      path.resolve(dir).startsWith(
        path.join(path.resolve(tmpdir()), "backup-install-test-"),
      ),
    );
    await rm(dir, { recursive: true, force: true });
  }
});
