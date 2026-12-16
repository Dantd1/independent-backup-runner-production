import { DurableObject } from "cloudflare:workers";
import { createBackupCoordinator } from "./coordinator-state.mjs";
import { financialPolicyForWorker } from "./financial-worker-policy.mjs";
import { FINANCIAL_INVENTORY_MODE } from "./financial-inventory-basis.mjs";
import { limitedBody } from "./limited-body.mjs";
import { runScheduledCapacityValidation } from "./scheduled-capacity-validation.mjs";
import { runScheduledCatalogReview } from "./scheduled-catalog-review.mjs";
import {
  GITHUB_REVIEW_BLOCKED,
  reviewGithubFailureReply,
} from "./automatic-review-github-diagnostic.mjs";
import { createSharedConsumptionAuthority } from "./shared-consumption.mjs";
import { reconcileMonthlyAdmission } from "./monthly-admission.mjs";
import { createCapacityRuntime } from "./capacity-runtime.mjs";
import { createB2CapacityRuntime } from "./b2-capacity-runtime.mjs";
import { createRuntimeCapacitySources } from "./runtime-capacity-sources.mjs";
import { createGitHubCapacitySource } from "./github-capacity-source.mjs";
import { createCloudflarePolicySource } from "./cloudflare-policy-source.mjs";
import {
  createAutomaticR2MetadataAuthority,
  createAutomaticR2MetadataPort,
  isAutomaticR2Operation,
} from "./automatic-r2-metadata.mjs";
import {
  createR2MetadataLeaseAuthority,
  R2_METADATA_PURPOSE,
} from "./r2-metadata-lease.mjs";
import {
  createAutomaticCapacityRenewal,
  dispatchWithCapacityRenewal,
} from "./automatic-capacity-renewal.mjs";
import {
  createAutomaticDispatch,
  readAutomaticInput,
} from "./automatic-dispatch.mjs";
import {
  automaticFailureReviewStatus,
  createAutomaticFailureReview,
} from "./automatic-failure-review.mjs";

export class BackupCoordinator extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Expired capture review must not disable status/recovery/shared consumers.
    const financialPolicy = () => financialPolicyForWorker(env);
    this.coordinator = createBackupCoordinator(ctx.storage, {
      projectRef: env.PROJECT_REF,
      repository: env.BACKUP_REPOSITORY,
      requireInitialPoint: env.REQUIRE_CADENCE_BASELINE === "true",
      initialDatabaseCapturedAt: env.INITIAL_DATABASE_CAPTURED_AT,
      requireMonthlyAdmission: env.REQUIRE_MONTHLY_ADMISSION === "true",
      requireAutomaticDispatch: env.REQUIRE_AUTOMATIC_DISPATCH === "true",
      financialPolicy,
    });
    this.automatic = createAutomaticDispatch(ctx.storage, {
      initialDatabaseCapturedAt: env.INITIAL_DATABASE_CAPTURED_AT,
    });
    this.automaticFailureReview = createAutomaticFailureReview(
      ctx.storage,
      env,
    );
    this.b2Capacity = createB2CapacityRuntime(ctx.storage, env);
    this.capacity = createCapacityRuntime(ctx.storage, env, {
      financialPolicy,
      readB2Inventory: env.B2_CAPACITY_REQUIRE_NATIVE === "true" ||
          env.CAPACITY_ADMISSION_MODE === FINANCIAL_INVENTORY_MODE
        ? () => this.b2Capacity.latest()
        : undefined,
    });
    this.sharedConsumption = createSharedConsumptionAuthority(ctx.storage, {
      accountReference: env.BILLING_ACCOUNT_REFERENCE,
      requireMonthlyAdmission: env.REQUIRE_MONTHLY_ADMISSION === "true",
    });
    this.automaticR2Authority = createAutomaticR2MetadataAuthority(
      ctx.storage,
      env,
    );
    this.automaticR2Port = createAutomaticR2MetadataPort(ctx.storage, env, {
      authority: this.automaticR2Authority,
    });
    this.capacityRenewal = createAutomaticCapacityRenewal(ctx.storage, env, {
      automatic: this.automatic,
      financialPolicy,
      // The reviewed financial/inventory mode never invents provider balances.
      sources: createRuntimeCapacitySources(env, {
        b2Capacity: this.b2Capacity,
        financialPolicy,
        providers: {
          github: createGitHubCapacitySource(env, {
            authority: this.sharedConsumption,
          }),
          cloudflarePolicy: createCloudflarePolicySource(env, {
            authority: this.sharedConsumption,
            r2Metadata: this.automaticR2Port,
          }),
        },
      }),
      admit: ({ operationId, observations }) =>
        this.capacity.admit({
          operationId,
          panels: {
            allParticipantsIncluded: true,
            ...Object.fromEntries(
              Object.entries(observations).map(([n, v]) => [n, v.panel]),
            ),
          },
          github: observations.github.github,
        }),
    });
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS auth_nonces(role TEXT, nonce TEXT, expires INTEGER, PRIMARY KEY(role,nonce))",
    );
  }
  claim(input) {
    return this.coordinator.claim(input);
  }
  prepareAutomatic() {
    return this.automatic.prepare();
  }
  renewAutomaticCapacity() {
    return this.capacityRenewal.renew();
  }
  validateCapacityRenewal(input) {
    return this.capacityRenewal.validate(input);
  }
  recordAutomaticDispatch(input) {
    return this.automatic.dispatched(input);
  }
  automaticInput(input) {
    return readAutomaticInput(this.ctx.storage, input);
  }
  async capacityStatus(input) {
    return {
      ...await this.capacity.status(input),
      retentionIncidentReviewVersion: 1,
      automaticFailureReview: automaticFailureReviewStatus(this.env),
    };
  }
  async reviewAutomaticFailure(input) {
    try {
      return await this.automaticFailureReview.execute(input);
    } catch (error) {
      // Return a narrow JSON result across RPC; never depend on Error properties.
      const blocked = reviewGithubFailureReply(error);
      if (blocked) return blocked;
      throw error;
    }
  }
  b2CapacityStatus(input) {
    return this.b2Capacity.status(input);
  }
  async b2CapacityProbe(input) {
    try {
      return await this.b2Capacity.probe(input);
    } catch (error) {
      return {
        status: "capacity_operation_blocked",
        code: /^[a-z0-9_]{1,100}$/.test(error.safeCode ?? "")
          ? error.safeCode
          : "b2_capacity_probe_failed",
      };
    }
  }
  async capacityProbe(input) {
    try {
      return await this.capacity.probe(input);
    } catch (error) {
      // RPC does not preserve custom Error properties; send only the safe code.
      return {
        status: "capacity_operation_blocked",
        code: /^[a-z_]{1,100}$/.test(error.safeCode ?? "")
          ? error.safeCode
          : "capacity_probe_failed",
      };
    }
  }
  async capacityAdmit(input) {
    try {
      return await this.capacity.admit(input);
    } catch (error) {
      return {
        status: "capacity_operation_blocked",
        code: /^[a-z_]{1,100}$/.test(error.safeCode ?? "")
          ? error.safeCode
          : "capacity_admission_failed",
      };
    }
  }
  recordAutomaticProblem({ code }) {
    if (!/^[a-z0-9_]{1,100}$/.test(code ?? "")) {
      throw Error("automatic_problem_invalid");
    }
    return this.ctx.storage.put("automatic/problem", { code, at: Date.now() });
  }
  reserveShared(input) {
    return this.sharedConsumption.reserve(input);
  }
  r2MetadataAuthority({ closing = false } = {}) {
    if (!closing && this.env.R2_METADATA_COORDINATION_ENABLED !== "true") {
      throw Object.assign(Error("r2_metadata_disabled"), {
        safeCode: "r2_metadata_disabled",
      });
    }
    if (!this.r2Metadata) {
      this.r2Metadata = createR2MetadataLeaseAuthority(this.ctx.storage, {
        accountReference: this.env.BILLING_ACCOUNT_REFERENCE,
        resources: JSON.parse(this.env.R2_METADATA_RESOURCES_JSON ?? "null"),
        enabled: () => this.env.R2_METADATA_COORDINATION_ENABLED === "true",
      });
    }
    return this.r2Metadata;
  }
  reserveR2Metadata(input) {
    if (isAutomaticR2Operation(input?.operationId)) {
      return this.automaticR2Authority.reserve(input);
    }
    return this.r2MetadataAuthority().reserve(input);
  }
  consumeR2Metadata(input) {
    if (isAutomaticR2Operation(input?.operationId)) {
      return this.automaticR2Authority.consume(input);
    }
    return this.r2MetadataAuthority().consume(input);
  }
  assertR2Metadata(input) {
    if (isAutomaticR2Operation(input?.operationId)) {
      return this.automaticR2Authority.assert(input);
    }
    return this.r2MetadataAuthority().assert(input);
  }
  closeR2Metadata(input) {
    if (isAutomaticR2Operation(input?.operationId)) {
      return this.automaticR2Authority.close(input);
    }
    return this.r2MetadataAuthority({ closing: true }).close(input);
  }
  assertShared(input) {
    return this.sharedConsumption.assertLive(input);
  }
  closeShared(input) {
    return this.sharedConsumption.close(input);
  }
  sharedBudgetStatus(input) {
    return this.sharedConsumption.status(input);
  }
  reconcileMonthly(input) {
    return reconcileMonthlyAdmission(this.ctx.storage, input);
  }
  assertLive(input) {
    return this.coordinator.assertLive(input.operationId);
  }
  authorizeSource(input) {
    return this.coordinator.authorizeSource(input);
  }
  closeSources(input) {
    return this.coordinator.closeSources(input.operationId);
  }
  complete(input) {
    return this.coordinator.complete(input);
  }
  fail(input) {
    return this.coordinator.fail(input);
  }
  monitorState() {
    return this.coordinator.monitorState();
  }
  reserveMonitor(input) {
    return this.coordinator.reserveMonitor(input);
  }
  prepareAlert(input) {
    return this.coordinator.prepareAlert(input);
  }
  ackAlert(input) {
    return this.coordinator.ackAlert(input);
  }
  claimAlert(input) {
    return this.coordinator.claimAlert(input);
  }
  consumeNonce({ role, nonce, at }) {
    this.ctx.storage.sql.exec("DELETE FROM auth_nonces WHERE expires < ?", at);
    if (
      this.ctx.storage.sql.exec(
        "SELECT 1 FROM auth_nonces WHERE role=? AND nonce=?",
        role,
        nonce,
      ).toArray().length
    ) return false;
    this.ctx.storage.sql.exec(
      "INSERT INTO auth_nonces VALUES(?,?,?)",
      role,
      nonce,
      at + 120000,
    );
    return true;
  }
}

const routes = {
  "/consumer/recovery/automatic/reconcile-failure": [
    "recovery",
    "reviewAutomaticFailure",
  ],
  "/consumer/recovery/capacity/validate-renewal": [
    "recovery",
    "validateCapacityRenewal",
  ],
  "/consumer/recovery/capacity/status": ["recovery", "capacityStatus"],
  "/consumer/recovery/capacity/b2/status": ["recovery", "b2CapacityStatus"],
  "/consumer/recovery/capacity/b2/probe": ["recovery", "b2CapacityProbe"],
  "/consumer/recovery/capacity/probe": ["recovery", "capacityProbe"],
  "/consumer/recovery/capacity/admit": ["recovery", "capacityAdmit"],
  "/consumer/recovery/reconcile": ["recovery", "reconcileMonthly"],
  "/claim": ["runner", "claim"],
  "/automatic-input": ["runner", "automaticInput"],
  "/assert": ["runner", "assertLive"],
  "/close": ["runner", "closeSources"],
  "/complete": ["runner", "complete"],
  "/fail": ["runner", "fail"],
  "/monitor-state": ["monitor", "monitorState"],
  "/authorize-storage": ["storage", "authorizeSource"],
  "/authorize-sites": ["sites", "authorizeSource"],
  "/reserve-monitor": ["monitor", "reserveMonitor"],
  "/prepare-alert": ["monitor", "prepareAlert"],
  "/ack-alert": ["monitor", "ackAlert"],
  "/claim-alert": ["monitor", "claimAlert"],
  "/commission-monitor": ["recovery", "commissionMonitor"],
};
for (const participant of ["staging", "vault", "recovery"]) {
  routes["/consumer/" + participant + "/reserve"] = [
    participant,
    "reserveShared",
  ];
  routes["/consumer/" + participant + "/assert"] = [
    participant,
    "assertShared",
  ];
  routes["/consumer/" + participant + "/close"] = [participant, "closeShared"];
  routes["/consumer/" + participant + "/status"] = [
    participant,
    "sharedBudgetStatus",
  ];
}
for (
  const [role, resourceId] of [["sites", "production-sites"], [
    "staging",
    "staging-sites",
  ]]
) {
  for (
    const [action, method] of [
      ["reserve", "reserveR2Metadata"],
      ["consume", "consumeR2Metadata"],
      ["assert", "assertR2Metadata"],
      ["close", "closeR2Metadata"],
    ]
  ) {
    routes["/r2-metadata/" + role + "/" + action] = [role, method, resourceId];
  }
}
export default {
  async scheduled(_event, env) {
    if (env.COORDINATOR_ENABLED !== "true") {
      return { status: "automatic_dispatch_disabled" };
    }
    const stub = env.BACKUP_COORDINATOR.getByName(
      env.BILLING_ACCOUNT_REFERENCE,
    );
    const validation = await runScheduledCapacityValidation(env, stub, {
      log: (row) => console.info(JSON.stringify(row)),
    });
    if (validation !== undefined) return validation;
    const review = await runScheduledCatalogReview(env, stub, {log: (row) => console.info(JSON.stringify(row))});
    if (review !== undefined) return review;
    if (env.AUTOMATIC_DISPATCH_ENABLED !== "true") {
      return { status: "automatic_dispatch_disabled" };
    }
    return await dispatchWithCapacityRenewal(env, stub);
  },
  async fetch(request, env) {
    const reply = (status, value) =>
      Response.json(value, {
        status,
        headers: { "cache-control": "no-store" },
      });
    if (env.COORDINATOR_ENABLED !== "true") {
      return reply(503, { status: "coordinator_disabled" });
    }
    try {
      const url = new URL(request.url), route = routes[url.pathname];
      if (
        !route || url.search || request.method !== "POST" ||
        request.headers.has("origin") || request.headers.has("cookie")
      ) return reply(403, { status: "protocol_denied" });
      const [role, method, metadataResource] = route;
      if (
        metadataResource && method !== "closeR2Metadata" &&
        env.R2_METADATA_COORDINATION_ENABLED !== "true"
      ) {
        return reply(503, { status: "r2_metadata_disabled" });
      }
      const sharedConsumer = ["staging", "vault", "recovery"].includes(role);
      if (sharedConsumer && env.SHARED_CONSUMERS_ENABLED !== "true") {
        return reply(503, { status: "shared_consumers_disabled" });
      }
      if (
        role === "runner" &&
        ["/claim", "/automatic-input"].includes(url.pathname) &&
        env.CAPTURE_ENABLED !== "true"
      ) return reply(503, { status: "capture_disabled" });
      const timestamp = request.headers.get("x-coordinator-time"),
        nonce = request.headers.get("x-coordinator-nonce"),
        sig = request.headers.get("x-coordinator-signature");
      if (
        !/^\d{13}$/.test(timestamp || "") ||
        Math.abs(Date.now() - Number(timestamp)) > 60000 ||
        !/^[a-f0-9-]{36}$/.test(nonce || "") ||
        !/^[a-f0-9]{64}$/.test(sig || "")
      ) return reply(403, { status: "authentication_denied" });
      const bytes = await limitedBody(request, metadataResource ? 1024 : 16384);
      const body = new TextDecoder("utf8", { fatal: true }).decode(bytes),
        secret = env["COORDINATOR_" + role.toUpperCase() + "_KEY"];
      const expiry = Date.parse(
        env["COORDINATOR_" + role.toUpperCase() + "_EXPIRES_AT"],
      );
      if (
        typeof secret !== "string" || secret.length < 32 ||
        !(expiry > Date.now()) || expiry - Date.now() > 90 * 86400000
      ) return reply(503, { status: "credential_unavailable_or_expired" });
      const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["verify"],
      );
      if (
        !await crypto.subtle.verify(
          "HMAC",
          key,
          Uint8Array.from(sig.match(/../g), (x) => parseInt(x, 16)),
          new TextEncoder().encode(
            "xfinder-backup-coordinator-v1\n" + timestamp + "\n" + nonce +
              "\n" + url.pathname + "\n" + body,
          ),
        )
      ) return reply(403, { status: "authentication_denied" });
      const stub = env.BACKUP_COORDINATOR.getByName(
        env.BILLING_ACCOUNT_REFERENCE,
      );
      if (!await stub.consumeNonce({ role, nonce, at: Date.now() })) {
        return reply(409, { status: "replay_denied" });
      }
      let input = JSON.parse(body);
      if (metadataResource) {
        const allowed = method === "consumeR2Metadata"
          ? ["operationId", "resourceId", "purpose", "action", "sequence"]
          : ["operationId", "resourceId", "purpose"];
        if (
          !input || Array.isArray(input) || Object.keys(input).some((k) =>
            !allowed.includes(k)
          ) ||
          input.resourceId !== metadataResource ||
          input.purpose !== R2_METADATA_PURPOSE
        ) {
          return reply(403, { status: "r2_metadata_scope_denied" });
        }
        input = {
          ...input,
          resourceId: metadataResource,
          purpose: R2_METADATA_PURPOSE,
        };
      }
      if (
        method === "reconcileMonthly" &&
        env.MONTHLY_RECONCILIATION_ENABLED !== "true"
      ) {
        return reply(503, { status: "monthly_reconciliation_disabled" });
      }
      if (method === "reviewAutomaticFailure" && input?.action !== "status") {
        const diagnostic = input?.action === "diagnose";
        if (
          diagnostic
            ? env.AUTOMATIC_GITHUB_DIAGNOSTIC_ONLY !== "true" ||
              env.AUTOMATIC_FAILURE_REVIEW_ENABLED !== "false"
            : env.AUTOMATIC_FAILURE_REVIEW_ENABLED !== "true" ||
              env.AUTOMATIC_GITHUB_DIAGNOSTIC_ONLY === "true"
        ) {
          return reply(503, { status: "automatic_review_disabled" });
        }
      }
      if (method === "commissionMonitor") {
        if (
          env.MONITOR_COMMISSIONING_ENABLED !== "true" ||
          input?.operationId !== env.BACKUP_COMMISSIONING_ID ||
          !(Date.parse(env.BACKUP_COMMISSIONING_EXPIRES_AT) > Date.now()) ||
          !env.MONITOR_COMMISSIONING?.check
        ) return reply(503, { status: "monitor_commissioning_disabled" });
        return reply(200, await env.MONITOR_COMMISSIONING.check(input));
      }
      if (sharedConsumer && !metadataResource) {
        if (
          !input || Array.isArray(input) ||
          (input.participant !== undefined && input.participant !== role) ||
          (input.accountReference !== undefined &&
            input.accountReference !== env.BILLING_ACCOUNT_REFERENCE)
        ) {
          return reply(403, { status: "consumer_identity_denied" });
        }
        // Capacity control methods accept only their narrow operation schema.
        // The recovery identity was authenticated and checked above; these
        // methods use installation bindings rather than request identities.
        if (
          ![
            "capacityStatus",
            "validateCapacityRenewal",
            "reviewAutomaticFailure",
          ].includes(method)
        ) {
          input.participant = role;
          input.accountReference = env.BILLING_ACCOUNT_REFERENCE;
        } else {
          delete input.participant;
          delete input.accountReference;
        }
      }
      if (!metadataResource && (role === "storage" || role === "sites")) {
        input.kind = role;
      }
      const result = await stub[method](input);
      if (
        method === "reviewAutomaticFailure" &&
        result?.status === GITHUB_REVIEW_BLOCKED
      ) {
        const blocked = reviewGithubFailureReply({
          safeCode: result.code,
          githubReadDiagnostic: result.githubReadDiagnostic,
        });
        return reply(
          409,
          blocked ??
            {
              status: "blocked",
              code: "automatic_review_github_diagnostic_invalid",
            },
        );
      }
      return reply(
        ["capacityProbe", "capacityAdmit", "b2CapacityProbe"].includes(
            method,
          ) &&
          result?.status === "capacity_operation_blocked"
          ? 409
          : 200,
        result,
      );
    } catch (error) {
      return reply(409, {
        status: "blocked",
        code: /^[a-z0-9_]{1,100}$/.test(error.safeCode || "")
          ? error.safeCode
          : "coordinator_request_failed",
      });
    }
  },
};
