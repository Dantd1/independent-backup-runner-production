import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { requireSafe as check } from "./http.mjs";
import { CAPACITY_ACCOUNT } from "./cloudflare-capacity-reader.mjs";

const targets = new Set([
  "xfinder-backup-export-production",
  "xfinder-backup-export-staging",
]);
const uuid = (s) =>
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s ?? "");
const stable = (v) =>
  Array.isArray(v)
    ? v.map(stable)
    : v && typeof v === "object"
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])]))
    : v;
const equal = (a, b) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));
const hash = (b) => createHash("sha256").update(b).digest("hex"); // Code only.
const settingsKeys = ["logpush", "tail_consumers", "observability"];
const writable = [
  "compatibility_date",
  "compatibility_flags",
  "limits",
  "placement",
  "cache_options",
  "package_dependencies",
  "usage_model",
  "exports",
];
const readable = new Set([
  ...writable,
  "id",
  "number",
  "urls",
  "created_on",
  "author_email",
  "author_id",
  "source",
  "startup_time_ms",
  "annotations",
  "env",
  "bindings",
  "main_module",
  "modules",
]);
const plans = new WeakSet();
function bindings(value) {
  check(Array.isArray(value), "exporter_version_bindings_required");
  const names = new Set();
  for (const b of value) {
    check(
      /^[A-Z][A-Z0-9_]{0,100}$/.test(b?.name ?? "") && !names.has(b.name) &&
        ["plain_text", "secret_text", "r2_bucket", "kv_namespace", "service"]
          .includes(b.type),
      "exporter_version_binding_scope_rejected",
    );
    check(
      b.type !== "secret_text" ||
        Object.keys(b).every((k) => k === "name" || k === "type"),
      "exporter_version_secret_value_rejected",
    );
    names.add(b.name);
  }
  return structuredClone(value).sort((a, b) => a.name.localeCompare(b.name));
}
function modules(value) {
  check(
    Array.isArray(value) && value.length > 0 && value.length <= 64,
    "exporter_version_modules_required",
  );
  const names = new Set();
  let bytes = 0;
  return value.map((m) => {
    check(
      typeof m.name === "string" && /^[A-Za-z0-9_./-]{1,200}$/.test(m.name) &&
        !m.name.startsWith("/") && !m.name.split("/").includes("..") &&
        !names.has(m.name) &&
        [
          "application/javascript+module",
          "text/javascript+module",
          "application/wasm",
          "text/plain",
          "application/octet-stream",
        ]
          .includes(m.content_type) &&
        typeof m.content_base64 === "string",
      "exporter_version_module_scope_rejected",
    );
    const data = Buffer.from(m.content_base64, "base64");
    check(
      data.toString("base64") === m.content_base64 &&
        (bytes += data.length) <= 1048576,
      "exporter_version_module_limit",
    );
    names.add(m.name);
    return {
      name: m.name,
      contentType: m.content_type,
      bytes: data.length,
      codeSHA256: hash(data),
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
}
function version(value) {
  check(
    value && Object.keys(value).every((k) => readable.has(k)) && uuid(value.id),
    "exporter_version_config_review_required",
  );
  const bound = bindings(value.bindings);
  if (value.env !== undefined) {
    const env = Object.fromEntries(bound.map(({ name, ...b }) => [name, b]));
    check(equal(env, value.env), "exporter_version_env_mismatch");
  }
  check(
    !value.exports ||
      Object.values(value.exports).every((e) =>
        e.type === "worker" && (!e.state || e.state === "created") &&
        Object.keys(e).every((k) => ["type", "state", "cache"].includes(k))
      ),
    "exporter_version_lifecycle_change_denied",
  );
  const code = modules(value.modules);
  check(
    code.some((m) => m.name === value.main_module),
    "exporter_version_main_module_required",
  );
  return { bindings: bound, modules: code };
}
function active(snapshot) {
  check(
    snapshot?.accountId === CAPACITY_ACCOUNT && targets.has(snapshot.worker) &&
      uuid(snapshot.latestVersionId) && snapshot.deployment?.length === 1 &&
      snapshot.deployment[0].percentage === 100 &&
      snapshot.deployment[0].version_id === snapshot.version?.id,
    "exporter_version_baseline_required",
  );
  return snapshot.version.id;
}
function scriptSettings(s) {
  return Object.fromEntries(settingsKeys.map((k) => [k, s?.[k]]));
}
function freeze(v) {
  if (v && typeof v === "object") {
    for (const x of Object.values(v)) freeze(x);
    Object.freeze(v);
  }
  return v;
}

// A provider version ID is an explicit credential source, never a secret value
// or secret digest. UUID inheritance is supported only by this Workers API,
// not the legacy /scripts/.../versions upload endpoint.
export function planExporterMetadataVersion(snapshot, enabled) {
  check(typeof enabled === "boolean", "exporter_version_boolean_required");
  const id = active(snapshot), verified = version(snapshot.version);
  check(
    snapshot.effectiveMetadataEnabled === "false" &&
      verified.bindings.find((b) => b.name === "R2_METADATA_ENABLED")?.text ===
        "false",
    "exporter_version_baseline_must_be_closed",
  );
  check(
    snapshot.worker !== "xfinder-backup-export-production" ||
      verified.bindings.filter((b) =>
        ["BACKUP_EXPORT_ENABLED", "BACKUP_RECURRING_ENABLED"].includes(b.name)
      ).every((b) => b.type === "plain_text" && b.text === "false"),
    "exporter_version_capture_must_be_closed",
  );
  check(
    equal(verified.modules, snapshot.approvedModules),
    "exporter_version_code_review_required",
  );
  const data = snapshot.version;
  const body = {
    ...Object.fromEntries(
      writable.filter((k) => data[k] !== undefined)
        .map((k) => [k, structuredClone(data[k])]),
    ),
    main_module: data.main_module,
    modules: structuredClone(data.modules),
    bindings: verified.bindings.map((b) =>
      b.name === "R2_METADATA_ENABLED"
        ? { name: b.name, type: "plain_text", text: String(enabled) }
        : { name: b.name, type: "inherit", version_id: id }
    ),
  };
  const baseline = structuredClone(snapshot);
  delete baseline.approvedModules;
  const plan = freeze({
    format: "exporter-explicit-version-plan-v1",
    worker: snapshot.worker,
    accountId: CAPACITY_ACCOUNT,
    baselineVersionId: id,
    latestVersionId: snapshot.latestVersionId,
    enabled,
    baseline,
    body,
  });
  plans.add(plan);
  return plan;
}
function verifyVersion(plan, value, id) {
  const got = version(value), original = version(plan.baseline.version);
  check(
    value.id === id && equal(got.modules, original.modules),
    "exporter_version_code_readback_failed",
  );
  const expected = original.bindings.map((b) =>
    b.name === "R2_METADATA_ENABLED" ? { ...b, text: String(plan.enabled) } : b
  );
  check(
    equal(got.bindings, expected) &&
      value.main_module === plan.body.main_module &&
      writable.every((k) => equal(value[k], plan.baseline.version[k])),
    "exporter_version_config_readback_failed",
  );
}

export function createExporterVersionTransport({ api, lease }) {
  check(
    api && ["snapshot", "head", "upload", "readVersion", "deploy"]
      .every((n) => typeof api[n] === "function") &&
      typeof lease?.assertLive === "function",
    "exporter_version_ports_required",
  );
  const owned = new Map();
  const attempted = new Set();
  async function restore(worker) {
    const state = owned.get(worker);
    check(state, "exporter_version_owned_state_required");
    const head = await api.head(worker);
    if (
      state.closedVersionId && equal(head.deployment, [{
        version_id: state.closedVersionId,
        percentage: 100,
      }])
    ) {
      const closed = await api.snapshot(worker, {
        expectedActiveVersionId: state.closedVersionId,
      });
      verifyVersion(
        { ...state.plan, enabled: false },
        closed.version,
        state.closedVersionId,
      );
      check(
        closed.effectiveMetadataEnabled === "false" && equal(
          scriptSettings(closed.scriptSettings),
          scriptSettings(state.plan.baseline.scriptSettings),
        ),
        "exporter_version_effective_closure_unconfirmed",
      );
      state.restored = true;
      return {
        status: "exporter_effective_closure_verified",
        worker,
        baselineVersionId: state.plan.baselineVersionId,
        closedVersionId: state.closedVersionId,
        metadataEnabled: false,
      };
    }
    if (!equal(head.deployment, state.plan.baseline.deployment)) {
      check(
        equal(head.deployment, [{ version_id: state.id, percentage: 100 }]) &&
          head.latestVersionId === state.id,
        "exporter_version_rollback_concurrent_change",
      );
      await api.deploy(worker, state.plan.baselineVersionId);
    }
    const restored = await api.snapshot(worker);
    check(
      equal(restored.deployment, state.plan.baseline.deployment) &&
        equal(restored.version, state.plan.baseline.version) &&
        equal(
          scriptSettings(restored.scriptSettings),
          scriptSettings(state.plan.baseline.scriptSettings),
        ),
      "exporter_version_baseline_restore_unconfirmed",
    );
    if (restored.effectiveMetadataEnabled !== "false") {
      check(
        restored.effectiveMetadataEnabled === "true" &&
          restored.latestVersionId === state.id && !state.closureAttempted,
        "exporter_version_effective_closure_requires_inspection",
      );
      state.closureAttempted = true;
      const body = {
        ...state.plan.body,
        bindings: state.plan.body.bindings.map((b) =>
          b.name === "R2_METADATA_ENABLED" ? { ...b, text: "false" } : b
        ),
      };
      const uploaded = await api.upload(worker, body);
      check(
        uuid(uploaded.id) &&
          ![state.id, state.plan.baselineVersionId, state.plan.latestVersionId]
            .includes(uploaded.id),
        "exporter_version_closure_upload_unconfirmed",
      );
      state.closedVersionId = uploaded.id;
      verifyVersion(
        { ...state.plan, enabled: false },
        await api.readVersion(worker, uploaded.id),
        uploaded.id,
      );
      const current = await api.head(worker);
      check(
        equal(current.deployment, state.plan.baseline.deployment) &&
          current.latestVersionId === uploaded.id,
        "exporter_version_closure_concurrent_change",
      );
      let deploymentError;
      try {
        await api.deploy(worker, uploaded.id);
      } catch (e) {
        deploymentError = e;
      }
      const closed = await api.snapshot(worker, {
        expectedActiveVersionId: uploaded.id,
      });
      check(
        equal(closed.deployment, [{
          version_id: uploaded.id,
          percentage: 100,
        }]),
        deploymentError?.safeCode ??
          "exporter_version_closure_deployment_unconfirmed",
      );
      verifyVersion(
        { ...state.plan, enabled: false },
        closed.version,
        uploaded.id,
      );
      check(
        closed.effectiveMetadataEnabled === "false" && equal(
          scriptSettings(closed.scriptSettings),
          scriptSettings(state.plan.baseline.scriptSettings),
        ),
        "exporter_version_effective_closure_unconfirmed",
      );
      state.restored = true;
      return {
        status: "exporter_effective_closure_verified",
        worker,
        baselineVersionId: state.plan.baselineVersionId,
        closedVersionId: uploaded.id,
        metadataEnabled: false,
      };
    }
    state.restored = true;
    return {
      status: "exporter_baseline_restored",
      worker,
      baselineVersionId: state.plan.baselineVersionId,
      metadataEnabled: false,
    };
  }
  return {
    async apply(plan) {
      check(
        plans.has(plan) && !attempted.has(plan.worker) &&
          !owned.has(plan.worker),
        "exporter_version_reviewed_plan_required",
      );
      await lease.assertLive();
      const fresh = await api.snapshot(plan.worker);
      check(equal(fresh, plan.baseline), "exporter_version_preflight_changed");
      attempted.add(plan.worker);
      let state;
      try {
        const uploaded = await api.upload(plan.worker, plan.body);
        check(
          uuid(uploaded.id) && uploaded.id !== plan.baselineVersionId &&
            uploaded.id !== plan.latestVersionId,
          "exporter_version_upload_unconfirmed",
        );
        state = { plan, id: uploaded.id, deploymentAttempted: false };
        owned.set(plan.worker, state);
        verifyVersion(
          plan,
          await api.readVersion(plan.worker, state.id),
          state.id,
        );
        const head = await api.head(plan.worker);
        check(
          equal(head.deployment, plan.baseline.deployment) &&
            head.latestVersionId === state.id,
          "exporter_version_upload_concurrent_change",
        );
        await lease.assertLive();
        state.deploymentAttempted = true;
        await api.deploy(plan.worker, state.id);
        const after = await api.snapshot(plan.worker);
        check(
          equal(after.deployment, [{
            version_id: state.id,
            percentage: 100,
          }]) && after.effectiveMetadataEnabled === String(plan.enabled) &&
            equal(
              scriptSettings(after.scriptSettings),
              scriptSettings(plan.baseline.scriptSettings),
            ),
          "exporter_version_deployment_unconfirmed",
        );
        verifyVersion(plan, after.version, state.id);
        return {
          status: "exporter_explicit_version_deployed",
          worker: plan.worker,
          baselineVersionId: plan.baselineVersionId,
          uploadedVersionId: state.id,
          metadataEnabled: plan.enabled,
          modules: version(plan.baseline.version).modules,
          secretsReadOrIssued: false,
        };
      } catch (e) {
        const receipt = {
          status: "exporter_version_failed_inspect_before_retry",
          code: /^[a-z0-9_]{1,100}$/.test(e?.safeCode ?? "")
            ? e.safeCode
            : "exporter_version_details_suppressed",
          ...(Number.isInteger(e?.remoteStatus)
            ? { http: e.remoteStatus }
            : {}),
          ...(Array.isArray(e?.providerCodes)
            ? {
              providerCodes: e.providerCodes.filter(Number.isSafeInteger).slice(
                0,
                8,
              ),
            }
            : {}),
          activeWriteAttempted: state?.deploymentAttempted === true,
          uploadedVersionId: state?.id,
        };
        if (state) {
          try {
            await restore(plan.worker);
            receipt.rollbackVerified = true;
          } catch {
            receipt.rollbackVerified = false;
          }
        }
        return receipt;
      }
    },
    restore,
  };
}
