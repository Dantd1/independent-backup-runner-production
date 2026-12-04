// Async protected-port doubles preserve the production promise boundary.
// deno-lint-ignore-file require-await
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { CAPACITY_ACCOUNT } from "../cloudflare-capacity-reader.mjs";
import { createExporterVersionApi } from "../exporter-version-api.mjs";
import { bindCapacityVersionPorts } from "../capacity-version-ports.mjs";
import {
  capacityVersionCollectionTimeout,
  capacityVersionWindow,
} from "../capacity-version-window.mjs";
import { validateCapacityWithoutCapture } from "../capacity-validation-controller.mjs";
import {
  downloadCostUpperMicroUSD,
  uploadStorageReserveMicroUSD,
} from "../monthly-budget.mjs";
import {
  createExporterVersionTransport,
  planExporterMetadataVersion,
} from "../exporter-version-transport.mjs";

const old = "11111111-1111-4111-8111-111111111111";
const latest = "22222222-2222-4222-8222-222222222222";
const own = "33333333-3333-4333-8333-333333333333";
const external = "44444444-4444-4444-8444-444444444444";
const closedVersion = "55555555-5555-4555-8555-555555555555";
const worker = "xfinder-backup-export-production";
const code = Buffer.from(
  "export default {fetch(){return new Response('synthetic')}}",
);
function snapshot(selectedWorker = worker) {
  return {
    accountId: CAPACITY_ACCOUNT,
    worker: selectedWorker,
    effectiveMetadataEnabled: "false",
    latestVersionId: latest,
    deployment: [{ version_id: old, percentage: 100 }],
    scriptSettings: {
      logpush: false,
      tail_consumers: [],
      observability: { enabled: true },
    },
    version: {
      id: old,
      number: 140,
      urls: [],
      created_on: "2026-12-01T00:00:00Z",
      compatibility_date: "2026-08-20",
      compatibility_flags: ["nodejs_compat"],
      limits: { cpu_ms: 100 },
      placement: { region: "aws:us-east-1" },
      main_module: "worker.js",
      modules: [{
        name: "worker.js",
        content_type: "application/javascript+module",
        content_base64: code.toString("base64"),
      }],
      bindings: [
        { name: "R2_METADATA_ENABLED", type: "plain_text", text: "false" },
        { name: "BACKUP_EXPORT_ENABLED", type: "plain_text", text: "false" },
        { name: "KEY", type: "secret_text" },
        { name: "FILES", type: "r2_bucket", bucket_name: "synthetic" },
        { name: "INDEX", type: "kv_namespace", namespace_id: "synthetic" },
      ],
    },
  };
}
function reviewed(s = snapshot()) {
  return {
    ...structuredClone(s),
    approvedModules: [{
      name: "worker.js",
      contentType: "application/javascript+module",
      bytes: code.length,
      codeSHA256: createHash("sha256").update(code).digest("hex"),
    }],
  };
}
function fixture(mode = "success", selectedWorker = worker) {
  const base = snapshot(selectedWorker),
    store = new Map([[old, base.version], [latest, {
      ...structuredClone(base.version),
      id: latest,
      number: 142,
    }], [external, { ...structuredClone(base.version), id: external }]]);
  let deployed = old,
    newest = latest,
    ownDeployed = false,
    broke = false,
    live = true,
    effectiveMetadata = "false";
  const calls = [], receipts = [];
  const fetcher = (url, options) => {
    const u = new URL(url);
    calls.push({
      method: options.method,
      path: u.pathname,
      query: u.search,
      body: options.body ? JSON.parse(options.body) : undefined,
    });
    assert.equal(u.hostname, "api.cloudflare.com");
    assert(!url.includes("/settings?") && options.method !== "PATCH");
    let result;
    if (options.method === "POST" && u.pathname.endsWith("/versions")) {
      assert(u.pathname.includes("/workers/workers/"));
      assert.equal(u.searchParams.get("deploy"), "false");
      if (mode === "upload_refused") {
        return Response.json({
          success: false,
          errors: [{ code: 10057, message: "synthetic-secret-never-return" }],
        }, { status: 400 });
      }
      const body = JSON.parse(options.body);
      const closing = body.bindings.find((b) =>
        b.name === "R2_METADATA_ENABLED"
      )?.text === "false";
      if (closing && mode === "sticky_close_refused") {
        return Response.json({ success: false, errors: [{ code: 10057 }] }, {
          status: 400,
        });
      }
      const uploadedId = closing ? closedVersion : own;
      assert(!body.env && !body.id && !body.created_on);
      assert.equal(deployed, old);
      const bound = body.bindings.map((b) => {
        if (b.type !== "inherit") return b;
        assert.equal(b.version_id, old);
        return structuredClone(
          store.get(b.version_id).bindings.find((v) => v.name === b.name),
        );
      });
      assert(!options.body.includes("synthetic-secret-never-return"));
      store.set(uploadedId, {
        ...structuredClone(body),
        bindings: bound,
        id: uploadedId,
        number: 143,
        created_on: "2026-12-03T00:00:00Z",
        urls: [],
      });
      newest = uploadedId;
      if (
        mode.startsWith("sticky") && !(closing && mode === "sticky_close_stuck")
      ) effectiveMetadata = closing ? "false" : "true";
      if (closing && mode === "sticky_close_concurrent") newest = external;
      result = { id: uploadedId };
      if (mode === "lease_expired") live = false;
    } else if (
      options.method === "POST" && u.pathname.endsWith("/deployments")
    ) {
      const b = JSON.parse(options.body);
      assert.equal(b.versions.length, 1);
      deployed = b.versions[0].version_id;
      if (deployed === own) {
        ownDeployed = true;
        if (mode === "deploy_uncertain") {
          return Response.json({
            success: false,
            errors: [{ code: 10000, message: "not recorded" }],
          }, { status: 503 });
        }
        if (mode === "concurrent_deployment") {
          deployed = external;
          newest = external;
        }
      }
      result = {};
    } else if (u.pathname.endsWith("/deployments")) {
      result = {
        deployments: [{
          versions: [{ version_id: deployed, percentage: 100 }],
        }],
      };
    } else if (u.pathname.endsWith("/settings")) {
      result = {
        ...base.scriptSettings,
        bindings: store.get(deployed).bindings.map((b) =>
          b.name === "R2_METADATA_ENABLED" && mode.startsWith("sticky")
            ? { ...b, text: effectiveMetadata }
            : b
        ),
      };
    } else if (u.pathname.endsWith("/versions")) {
      result = { items: [{ id: newest }] };
    } else {
      const id = u.pathname.split("/").at(-1);
      assert(store.has(id));
      assert.equal(u.search, "?include=modules");
      if (id === own && ownDeployed && mode === "readback_failed" && !broke) {
        broke = true;
        return Response.json({
          success: false,
          errors: [{ code: 10000, message: "not recorded" }],
        }, { status: 503 });
      }
      result = structuredClone(store.get(id));
      if (id === own && mode === "bad_readback") {
        result.compatibility_date = "2000-01-01";
      }
      if (id === own && mode === "concurrent_upload") newest = external;
    }
    return Response.json({ success: true, result });
  };
  const api = createExporterVersionApi({
    token: "synthetic-test-identity-not-real-1234567890",
    worker: selectedWorker,
    fetcher,
    onReceipt: (r) => receipts.push(r),
  });
  const lease = {
    assertLive() {
      assert(live, "lease no longer live");
    },
  };
  const transport = createExporterVersionTransport({ api, lease });
  return {
    base,
    api,
    transport,
    calls,
    receipts,
    get deployed() {
      return deployed;
    },
    expire() {
      live = false;
    },
  };
}
test("sticky effective metadata is closed with a same-code version within the API cap", async () => {
  const f = fixture("sticky");
  try {
    assert.equal(
      (await f.transport.apply(planExporterMetadataVersion(reviewed(), true)))
        .status,
      "exporter_explicit_version_deployed",
    );
    f.expire();
    const result = await f.transport.restore(worker);
    assert.equal(result.status, "exporter_effective_closure_verified");
    assert.equal(f.deployed, closedVersion);
    assert.equal(result.metadataEnabled, false);
    const uploads = f.calls.filter((c) =>
      c.method === "POST" && c.path.endsWith("/versions")
    );
    assert.equal(uploads.length, 2);
    assert.deepEqual(uploads[1].body.modules, f.base.version.modules);
    assert.equal(
      uploads[1].body.bindings.find((b) => b.name === "R2_METADATA_ENABLED")
        .text,
      "false",
    );
    assert(
      uploads[1].body.bindings.filter((b) => b.type === "inherit").every((b) =>
        b.version_id === old
      ),
    );
    assert(f.api.usage().requests <= 32);
  } finally {
    f.api.dispose();
  }
});
for (
  const mode of [
    "sticky_close_refused",
    "sticky_close_concurrent",
    "sticky_close_stuck",
  ]
) {
  test(`effective closure is not declared on ${mode} and does not repeat uploads`, async () => {
    const f = fixture(mode);
    try {
      assert.equal(
        (await f.transport.apply(planExporterMetadataVersion(reviewed(), true)))
          .status,
        "exporter_explicit_version_deployed",
      );
      await assert.rejects(f.transport.restore(worker));
      const uploads = () =>
        f.calls.filter((c) =>
          c.method === "POST" && c.path.endsWith("/versions")
        ).length;
      assert.equal(uploads(), 2);
      if (mode === "sticky_close_concurrent") {
        // The inactive concurrent upload is never deployed or overwritten;
        // its already-closed baseline may be confirmed without another write.
        await f.transport.restore(worker);
      } else await assert.rejects(f.transport.restore(worker));
      assert.equal(uploads(), 2);
    } finally {
      f.api.dispose();
    }
  });
}
test("explicit active-version inheritance survives latest != active and restores the baseline", async () => {
  const f = fixture();
  try {
    const plan = planExporterMetadataVersion(reviewed(), true);
    assert(Object.isFrozen(plan.body.bindings));
    const r = await f.transport.apply(plan);
    assert.equal(r.status, "exporter_explicit_version_deployed");
    assert.equal(f.deployed, own);
    await f.transport.restore(worker);
    assert.equal(f.deployed, old);
    const uploads = f.calls.filter((c) =>
      c.method === "POST" && c.path.endsWith("/versions")
    );
    assert.equal(uploads.length, 1);
    assert(
      uploads[0].body.bindings.filter((b) => b.type === "inherit").every((b) =>
        b.version_id === old
      ),
    );
    assert.deepEqual(uploads[0].body.modules, f.base.version.modules);
    assert.deepEqual(uploads[0].body.placement, f.base.version.placement);
    assert(f.api.usage().requests <= 32);
  } finally {
    f.api.dispose();
  }
});
for (
  const mode of [
    "upload_refused",
    "bad_readback",
    "concurrent_upload",
    "deploy_uncertain",
    "readback_failed",
    "concurrent_deployment",
    "lease_expired",
  ]
) {
  test(`explicit version transport fails closed: ${mode}`, async () => {
    const f = fixture(mode);
    try {
      const r = await f.transport.apply(
        planExporterMetadataVersion(reviewed(), true),
      );
      assert.equal(r.status, "exporter_version_failed_inspect_before_retry");
      assert(!JSON.stringify(r).includes("synthetic-secret-never-return"));
      if (
        ["upload_refused", "bad_readback", "concurrent_upload", "lease_expired"]
          .includes(mode)
      ) {
        assert.equal(f.deployed, old);
        assert(
          !f.calls.some((c) =>
            c.method === "POST" && c.path.endsWith("/deployments")
          ),
        );
      }
      if (["deploy_uncertain", "readback_failed"].includes(mode)) {
        assert.equal(r.rollbackVerified, true);
        assert.equal(f.deployed, old);
      }
      if (mode === "concurrent_deployment") {
        assert.equal(r.rollbackVerified, false);
        assert.equal(f.deployed, external);
      }
      if (mode === "upload_refused") {
        assert.equal(r.http, 400);
        assert.deepEqual(r.providerCodes, [10057]);
        assert.equal(f.calls.filter((c) => c.method === "POST").length, 1);
      }
      const count = f.calls.length;
      await assert.rejects(
        f.transport.apply(planExporterMetadataVersion(reviewed(), true)),
      );
      assert.equal(f.calls.length, count);
    } finally {
      f.api.dispose();
    }
  });
}
for (
  const [name, edit] of [
    ["foreign worker", (s) => s.worker = "application-production"],
    ["foreign account", (s) => s.accountId = "b".repeat(32)],
    [
      "traffic split",
      (s) => s.deployment.push({ version_id: latest, percentage: 1 }),
    ],
    [
      "changed code",
      (s) =>
        s.version.modules[0].content_base64 = Buffer.from("changed").toString(
          "base64",
        ),
    ],
    [
      "secret value",
      (s) =>
        s.version.bindings.find((b) => b.type === "secret_text").text =
          "synthetic-not-recorded",
    ],
    [
      "duplicate binding",
      (s) => s.version.bindings.push(structuredClone(s.version.bindings[0])),
    ],
    ["unknown configuration", (s) => s.version.assets = {}],
    ["migration", (s) => s.version.migrations = { new_tag: "new" }],
    ["DO lifecycle", (s) =>
      s.version.exports = {
        Counter: { type: "durable-object", state: "deleted" },
      }],
    ["env mismatch", (s) => s.version.env = {}],
    ["open metadata", (s) => s.version.bindings[0].text = "true"],
    ["open capture", (s) => s.version.bindings[1].text = "true"],
    ["module path", (s) => s.version.modules[0].name = "../worker.js"],
  ]
) {
  test(`version plan rejects ${name} before IO`, () => {
    const s = reviewed();
    edit(s);
    assert.throws(() => planExporterMetadataVersion(s, true));
  });
}
test("a failed financial lease performs no provider IO", async () => {
  const f = fixture();
  f.expire();
  try {
    await assert.rejects(
      f.transport.apply(planExporterMetadataVersion(reviewed(), true)),
    );
    assert.equal(f.calls.length, 0);
  } finally {
    f.api.dispose();
  }
});
test("provider adapter blocks other Workers, explicit IDs on legacy paths and reuse after disposal", async () => {
  const f = fixture();
  await assert.rejects(f.api.snapshot("application-production"));
  assert.equal(f.calls.length, 0);
  f.api.dispose();
  await assert.rejects(f.api.snapshot(worker));
  assert.equal(f.calls.length, 0);
});
test("version API request cap blocks additional IO and cleanup does not need a live capture lease", async () => {
  const f = fixture();
  try {
    for (let i = 0; i < 16; i++) await f.api.head(worker);
    await assert.rejects(f.api.head(worker));
    assert.equal(f.calls.length, 32);
    assert.equal(f.api.usage().requests, 32);
  } finally {
    f.api.dispose();
  }
  const g = fixture();
  try {
    await g.transport.apply(planExporterMetadataVersion(reviewed(), true));
    g.expire();
    await g.transport.restore(worker);
    assert.equal(g.deployed, old);
  } finally {
    g.api.dispose();
  }
});
test("consistent provider env is checked but never copied into the upload", () => {
  const s = reviewed();
  s.version.env = Object.fromEntries(
    s.version.bindings.map(({ name, ...b }) => [name, b]),
  );
  const p = planExporterMetadataVersion(s, true);
  assert.equal(p.body.env, undefined);
  assert.equal(p.body.id, undefined);
  assert.equal(p.body.number, undefined);
  assert.equal(p.body.urls, undefined);
});

function integrationCapacity(at) {
  const stamp = new Date(at).toISOString(),
    metrics = [
      "r2ClassA",
      "r2ClassB",
      "kvReads",
      "kvLists",
      "workerRequests",
      "workerCpuMs",
    ];
  const protection = {
    plan: "Pro",
    spendCapEnabled: true,
    allProjectsIncluded: true,
    organizationRef: "a".repeat(20),
    coveredItems: ["egress", "edge_function_invocations"],
    approvalReference: "synthetic",
    observedAtUTC: stamp,
    validUntilUTC: "2026-12-21T00:00:00Z",
    periodEndUTC: "2026-12-21T00:00:00Z",
  };
  return {
    version: 2,
    observedAt: stamp,
    allParticipantsIncluded: true,
    allProvidersIncluded: true,
    otherCostUpperMicroUSD: 17000,
    quota: {
      basis: "financial-inventory-v1",
      providerBalancesObserved: false,
      availabilityGuaranteed: false,
      b2: {
        basis: "native-inventory-and-ledger",
        observedAt: stamp,
        inventoryComplete: true,
        fileBodiesRead: false,
        operationAllowancesNotProviderBalances: true,
        remaining: { classB: 1024, classC: 1024 },
        planned: { classB: 128, classC: 128 },
      },
      supabase: { basis: "reviewed-spend-cap", observedAt: stamp, protection },
      github: {
        observedAt: stamp,
        visibility: "public",
        runner: "ubuntu-24.04",
        artifacts: false,
        cache: false,
      },
      cloudflare: {
        observedAt: stamp,
        remaining: Object.fromEntries(metrics.map((m) => [m, 1000000])),
        planned: Object.fromEntries(metrics.map((m) => [m, 1024])),
      },
      storedBytes: 1e9,
      newCiphertextBytes: 64 * 1048576,
      retentionGrowthBytes: 1e9,
      plannedRestoreBytes: 0,
      plannedReadbackBytes: 64 * 1048576,
      downloadRemainingBytes: 64 * 1048576,
      captureReadBytes: 128 * 1048576,
      financialAdmission: {
        monthUTC: "2026-12",
        observedAt: stamp,
        priorReservationsPreserved: true,
        pricingMode: "spend-cap-protected",
        protectionValidUntilUTC: protection.validUntilUTC,
        projectedMonthUpperMicroUSD: 1400000,
        full31DayScenarioMicroUSD: 4276624,
      },
    },
  };
}
for (
  const mode of [
    "success",
    "sticky",
    "second_upload_refused",
    "concurrent_deployment",
    "insufficient_time",
  ]
) {
  test(`protected capacity controller uses explicit exporter transport: ${mode}`, async () => {
    const at = Date.parse("2026-12-04T01:00:00Z"),
      events = [],
      profile = capacityVersionWindow(27);
    const production = fixture(mode === "sticky" ? "sticky" : "success"),
      staging = fixture(
        mode === "second_upload_refused"
          ? "upload_refused"
          : mode === "concurrent_deployment"
          ? "concurrent_deployment"
          : mode === "sticky"
          ? "sticky"
          : "success",
        "xfinder-backup-export-staging",
      );
    const base = {
      authorizationPlanId: "reviewed-versions",
      productionApproval: "Aprovar producao v0.4.0",
    };
    for (
      const name of [
        "preflight",
        "reserveOperatorWindow",
        "installClosedCandidate",
        "waitClosedRuntime",
        "waitMetadataReady",
        "closeOperatorReservation",
        "verifyClosedState",
        "closeCoordinatorMetadataAndVerify",
        "rollbackCoordinatorCandidate",
      ]
    ) {
      base[name] = async () => {
        events.push(name);
      };
    }
    base.openCoordinatorMetadataWindow = async () => {
      events.push("coordinator_open");
      return { operationId: "capacity-auto-123" };
    };
    base.validateRenewal = async () => {
      events.push("renewal");
      return {
        ready: true,
        capacityOnlyValidation: true,
        captureEnabled: false,
        dispatchEnabled: false,
        scheduleEnabled: false,
      };
    };
    base.readCapacity = async () => integrationCapacity(at);
    base.journal = async () => {};
    const io = bindCapacityVersionPorts(base, {
      exporters: [production, staging].map((f) => ({
        worker: f.base.worker,
        api: f.api,
        transport: f.transport,
        approvedModules: reviewed(f.base).approvedModules,
      })),
      leaseUntil: () => at + (mode === "insufficient_time" ? 16 : 25) * 60000,
      profile,
      now: () => at,
    });
    try {
      const r = await validateCapacityWithoutCapture(
        {
          version: 1,
          planId: base.authorizationPlanId,
          metadataTransport: "explicit-exporter-versions-v1",
          versionWindowProfile: profile,
          maxAggregateReservedMicroUSD: 10000,
          operatorReserveMicroUSD: 5000,
          sourceReserveUpperMicroUSD: 3078,
        },
        io,
        { now: () => at },
      );
      assert.equal(r.captureEnabled, false);
      assert.equal(r.scheduleEnabled, false);
      assert.equal(r.reservationClosed, true);
      assert(events.includes("closeCoordinatorMetadataAndVerify"));
      assert.equal(
        production.deployed,
        mode === "sticky" ? closedVersion : old,
      );
      if (mode === "success" || mode === "sticky") {
        assert.equal(
          r.status,
          "capacity_admission_and_renewal_validated_without_capture",
        );
        assert.equal(staging.deployed, mode === "sticky" ? closedVersion : old);
        assert(events.indexOf("coordinator_open") < events.indexOf("renewal"));
      } else {
        assert.equal(r.status, "pending_inspect_before_retry");
        assert(!events.includes("renewal"));
        assert(events.includes("rollbackCoordinatorCandidate"));
      }
      if (mode === "second_upload_refused") {
        assert.equal(r.remoteStatus, 400);
        assert.deepEqual(r.providerCodes, [10057]);
        assert.equal(staging.deployed, old);
      }
      if (mode === "concurrent_deployment") {
        assert.equal(staging.deployed, external);
        assert.equal(r.metadataWindowClosed, false);
      }
      if (mode === "insufficient_time") {
        assert(
          ![...production.calls, ...staging.calls].some((c) =>
            c.method === "POST"
          ),
        );
      }
      assert(
        production.api.usage().requests + staging.api.usage().requests <= 64,
      );
    } finally {
      production.api.dispose();
      staging.api.dispose();
    }
  });
}
test("shared window accounts for bytes, rollback, nested reads and existing 25-minute lease", () => {
  const p = capacityVersionWindow(28);
  assert.equal(
    downloadCostUpperMicroUSD(p.operator.maxReceivedBytes) +
      uploadStorageReserveMicroUSD(p.operator.maxSentBytes) +
      p.operator.otherCostUpperMicroUSD,
    5000,
  );
  assert(
    p.operator.modeledRequestsIncludingAuth <=
      p.operator.maxRequestsIncludingAuth,
  );
  assert(
    p.operator.maxRequestsIncludingAuth + p.shared.internalSourceRequests +
        p.shared.independentCloudflareRequests <=
      p.shared.cloudflareRuntimeRequests,
  );
  assert.equal(
    p.operator.githubRequests + p.shared.githubSourceRequests +
      p.shared.independentGithubRequests,
    50,
  );
  assert.equal(p.plannedReservedMicroUSD + p.unallocatedMicroUSD, 10000);
  assert.throws(() => capacityVersionWindow(30));
  assert.equal(
    capacityVersionCollectionTimeout(p, 25 * 60000, 20 * 60000, 7 * 60000),
    8 * 60000,
  );
  assert.throws(() =>
    capacityVersionCollectionTimeout(p, 25 * 60000, 20 * 60000, 18 * 60000)
  );
});

test("29-file financial delta budgets one extra GitHub call and clock wait before cleanup", () => {
  const p = capacityVersionWindow(29);
  assert.equal(p.operator.githubRequests, 44);
  assert.equal(p.shared.plannedGithubUpper, 51);
  assert.equal(p.shared.githubRequests, 51);
  assert.equal(p.time.minimumLeaseBeforeOpenMs, 18 * 60000);
  assert.equal(p.time.financialClockWaitMs, 60000);
  assert.equal(p.time.cleanupReserveMs, 8 * 60000);
  assert.equal(p.maxAggregateReservedMicroUSD, 10000);
  assert.equal(
    capacityVersionCollectionTimeout(p, 25 * 60000, 20 * 60000, 15 * 60000),
    60000,
  );
  assert.throws(() =>
    capacityVersionCollectionTimeout(p, 25 * 60000, 20 * 60000, 16 * 60000)
  );
});

test("changed explicit window budget is rejected before protected IO", async () => {
  const p = capacityVersionWindow(27);
  p.operator.maxRequestsIncludingAuth = 129;
  let calls = 0;
  const io = {
    authorizationPlanId: "review",
    productionApproval: "Aprovar producao v0.4.0",
    metadataTransport: "explicit-exporter-versions-v1",
    versionWindowProfile: p,
    preflight() {
      calls++;
    },
  };
  await assert.rejects(validateCapacityWithoutCapture({
    version: 1,
    planId: "review",
    maxAggregateReservedMicroUSD: 10000,
    operatorReserveMicroUSD: 5000,
    sourceReserveUpperMicroUSD: 3078,
    metadataTransport: "explicit-exporter-versions-v1",
    versionWindowProfile: p,
  }, io));
  assert.equal(calls, 0);
});
