import { requireSafe as check } from "./http.mjs";
import { readCapacityRefusalDiagnostic } from "./capacity-refusal-diagnostic.mjs";
import {
  CAPACITY_METRICS,
  collectCloudflareCapacity,
} from "./cloudflare-capacity-control.mjs";
import { consolidateSharedCapacity } from "./shared-capacity-plan.mjs";
import {
  readMonthlyBackupBudget,
  reserveMonthlyBackupBudget,
} from "./monthly-budget.mjs";
import { validateAutomaticCapacity } from "./automatic-dispatch.mjs";
import { validateFinancialCapacityAdmission } from "./financial-capacity-admission.mjs";
import { financialInventoryPolicy } from "./financial-inventory-basis.mjs";
import {
  retentionSummaryFromError,
  reviewRetentionProjection,
  summarizeRetentionInventory,
} from "./retention-review.mjs";
import {
  capacityValidationActive,
  readLegacyCapacityValidation,
} from "./capacity-validation-scope.mjs";

const operation = (v) => typeof v === "string" && /^[a-z0-9-]{1,100}$/.test(v);
const fresh = (s, at) =>
  Number.isFinite(Date.parse(s)) && Date.parse(s) <= at &&
  at - Date.parse(s) <= 1800000;

// One existing account DO, same ledger. No network while its transaction is open.
export function createCapacityRuntime(storage, env, {
  now = Date.now,
  collect = collectCloudflareCapacity,
  consolidate = consolidateSharedCapacity,
  readB2Inventory,
  financialPolicy,
} = {}) {
  async function observe(input, admit) {
    const at = now();
    // Lazy: an expired review must still allow status/recovery, but not admission.
    let inventoryPolicy;
    check(operation(input?.operationId), "capacity_operation_required");
    const allowed = new Set([
      "operationId",
      "participant",
      "accountReference",
      ...(admit ? ["inventory", "panels", "github"] : []),
    ]);
    check(
      Object.keys(input).every((k) => allowed.has(k)),
      "capacity_input_scope_rejected",
    );
    if (admit) {
      check(env.CAPACITY_FEED_ENABLED === "true", "capacity_feed_disabled");
      const configuredFinancialPolicy = typeof financialPolicy === "function"
        ? financialPolicy()
        : financialPolicy;
      inventoryPolicy = financialInventoryPolicy(
        env,
        configuredFinancialPolicy,
        now(),
      );
      check(
        !inventoryPolicy || typeof readB2Inventory === "function",
        "capacity_native_inventory_required",
      );
      if (configuredFinancialPolicy) {
        const configured = JSON.parse(env.CAPACITY_POLICY_JSON ?? "null");
        validateFinancialCapacityAdmission(configuredFinancialPolicy, {
          profile: configured?.profile,
          planned: configured?.planned,
          ledger: await readMonthlyBackupBudget(storage, now()),
        }, now());
      }
      if (readB2Inventory) {
        check(
          input.inventory === undefined,
          "capacity_external_b2_inventory_denied",
        );
        input = { ...input, inventory: await readB2Inventory() };
      }
      check(
        fresh(input.inventory?.observedAt, at) &&
          fresh(input.github?.observedAt, at) &&
          (inventoryPolicy
            ? ["cloudflare", "github"]
            : ["b2", "supabase", "cloudflare", "github"]).every((p) =>
              fresh(input.panels?.[p]?.observedAt, at)
            ),
        "capacity_external_observation_expired",
      );
    } else {
      check(
        env.CAPACITY_PROBE_ENABLED === "true" &&
          env.CAPTURE_ENABLED === "false" &&
          env.AUTOMATIC_DISPATCH_ENABLED === "false" &&
          input.operationId === env.CAPACITY_PROBE_ID &&
          Date.parse(env.CAPACITY_PROBE_EXPIRES_AT) > at &&
          Date.parse(env.CAPACITY_PROBE_EXPIRES_AT) - at <= 10 * 60000,
        "capacity_probe_disabled",
      );
    }
    check(
      typeof env.CLOUDFLARE_CAPACITY_READER === "string" &&
        /^[a-f0-9]{32}$/.test(env.CAPACITY_READER_ISSUER_ID ?? "") &&
        Date.parse(env.CAPACITY_READER_EXPIRES_AT) > at,
      "capacity_reader_unavailable",
    );
    const key = "capacity/operation/" + input.operationId;
    const started = await storage.transaction(async (tx) => {
      check(!await tx.get(key), "capacity_operation_already_recorded");
      check(
        !await tx.get("capacity/active-operation"),
        "capacity_operation_requires_reconciliation",
      );
      const countKey = "capacity/count/" +
        new Date(at).toISOString().slice(0, 7);
      const attempts = await tx.get(countKey) ?? 0;
      check(
        Number.isSafeInteger(attempts) && attempts >= 0 &&
          (!admit || attempts < 62),
        "capacity_month_attempt_limit",
      );
      const budget = await reserveMonthlyBackupBudget(
        { transaction: (fn) => fn(tx) },
        {
          requestId: input.operationId,
          participant: "recovery",
          source: "account_ledger",
          monthUTC: new Date(at).toISOString().slice(0, 7),
          forecastMicroUSD: 100,
        },
        at,
        { requireAdmission: true },
      );
      check(budget.execute === true, "capacity_probe_budget_denied");
      await tx.put(key, {
        phase: "running",
        startedAtUTC: new Date(at).toISOString(),
        admit,
      });
      await tx.put("capacity/active-operation", input.operationId);
      if (admit) await tx.put(countKey, attempts + 1);
      return true;
    });
    check(started, "capacity_operation_not_started");
    try {
      const policy = JSON.parse(env.CAPACITY_POLICY_JSON ?? "null");
      const observation = await collect(env.CLOUDFLARE_CAPACITY_READER, {
        issuerId: env.CAPACITY_READER_ISSUER_ID,
        now,
        billingCycleStartUTC: policy?.cloudflareCycleStartLowerUTC,
      });
      let result;
      if (admit) {
        check(
          // v1 declares the permanent base. The authorized UTC-month exception
          // is applied by the shared ledger and financial admission, not this JSON.
          policy?.version === 1 && policy.monthlyUSD === 5,
          "capacity_policy_unavailable",
        );
        result = await storage.transaction(async (tx) => {
          const ledger = await readMonthlyBackupBudget(tx, now());
          const currentFinancialPolicy = typeof financialPolicy === "function"
            ? financialPolicy()
            : financialPolicy;
          const financialForecast = currentFinancialPolicy
            ? validateFinancialCapacityAdmission(currentFinancialPolicy, {
              profile: policy.profile,
              planned: policy.planned,
              ledger,
            }, now())
            : undefined;
          const cfPolicy = {
            verified: true,
            accountId: observation.accountId,
            observedAt: input.panels.cloudflare.observedAt,
            allParticipantsIncluded: true,
            metrics: Object.fromEntries(
              CAPACITY_METRICS.map(
                (m) => [m, {
                  window: "month",
                  since: observation.windows.month,
                  limit: policy.limits[m],
                  pendingUpper: policy.margins[m],
                  planned: policy.planned[m],
                }],
              ),
            ),
          };
          const consolidated = consolidate(
            {
              ...input,
              ledger,
              cloudflare: observation,
              cloudflarePolicy: cfPolicy,
              profile: policy.profile,
            },
            now(),
            {
              financialPolicy: financialInventoryPolicy(
                env,
                currentFinancialPolicy,
                now(),
              ),
            },
          );
          await tx.put("automatic/capacity", consolidated.capacity);
          await tx.delete("capacity/blocked");
          await tx.put("capacity/last-admission", {
            operationId: input.operationId,
            observedAt: consolidated.capacity.observedAt,
            admittedAtUTC: new Date(now()).toISOString(),
          });
          return {
            status: "capacity_admitted",
            observedAt: consolidated.capacity.observedAt,
            validUntilUTC: new Date(
              Date.parse(consolidated.capacity.observedAt) + 1800000,
            ).toISOString(),
            monthlyForecast: financialForecast ?? consolidated.monthlyForecast,
            retention: consolidated.retention,
          };
        });
      } else {result = {
          status: "capacity_reader_probe_complete",
          observation,
          capacityAdmitted: false,
        };}
      await storage.put(key, {
        phase: "complete",
        completedAtUTC: new Date(now()).toISOString(),
        admit,
      });
      await storage.delete("capacity/active-operation");
      return result;
    } catch (error) {
      const retentionSummary = retentionSummaryFromError(error);
      const code = /^[a-z_]{1,100}$/.test(error.safeCode ?? "")
        ? error.safeCode
        : "capacity_collection_failed";
      await storage.put(key, {
        phase: "failed",
        completedAtUTC: new Date(now()).toISOString(),
        admit,
        code,
        ...(retentionSummary ? { retentionSummary } : {}),
      });
      if (admit) {
        await storage.put("capacity/blocked", {
          code,
          operationId: input.operationId,
          at: now(),
        });
      }
      await storage.delete("capacity/active-operation");
      if (retentionSummary) throw error;
      throw Object.assign(Error(code), { safeCode: code });
    }
  }
  return {
    probe: (input) => observe(input, false),
    admit: (input) => observe(input, true),
    async status(input = {}) {
      check(
        Object.keys(input).every((k) =>
          [
            "operationId",
            "includeCapacity",
            "includeLegacyValidation",
            "includeRetentionInventory",
            "includeRefusal",
          ]
            .includes(k)
        ) &&
          (input.includeCapacity === undefined ||
            typeof input.includeCapacity === "boolean") &&
          (input.includeRetentionInventory === undefined ||
            typeof input.includeRetentionInventory === "boolean") &&
          (input.includeRefusal === undefined ||
            typeof input.includeRefusal === "boolean"),
        "capacity_status_scope_rejected",
      );
      check(
        input.operationId === undefined || operation(input.operationId),
        "capacity_operation_required",
      );
      if (input.includeLegacyValidation !== undefined) {
        return {
          status: "legacy_capacity_validation_observed",
          legacyValidation: await readLegacyCapacityValidation(
            storage,
            env,
            input,
            now(),
          ),
        };
      }
      const recordedOperation = input.operationId === undefined
        ? undefined
        : await storage.get("capacity/operation/" + input.operationId);
      let retentionInventoryReview;
      if (input.includeRetentionInventory === true) {
        check(
          env.CAPTURE_ENABLED === "false" &&
            env.AUTOMATIC_DISPATCH_ENABLED === "false" &&
            env.AUTOMATIC_CAPACITY_RENEWAL_ENABLED === "false",
          "retention_diagnostic_requires_paused_capture",
        );
        const cached = await storage.get("b2-capacity/latest");
        if (!cached) {
          retentionInventoryReview = { available: false, diagnosticOnly: true };
        } else {
          const snapshot = summarizeRetentionInventory(cached, now());
          retentionInventoryReview = {
            available: true,
            diagnosticOnly: true,
            snapshot,
            stateChanged: false,
            capacityAdmitted: false,
          };
          try {
            const configured = JSON.parse(env.CAPACITY_POLICY_JSON ?? "null");
            retentionInventoryReview.projection = reviewRetentionProjection(
              cached,
              configured?.profile,
              now(),
            );
          } catch (e) {
            retentionInventoryReview.projectionUnavailableCode =
              /^[a-z0-9_]{1,100}$/.test(e.safeCode ?? "")
                ? e.safeCode
                : "retention_policy_unavailable";
          }
        }
      }
      const record = await storage.get("automatic/capacity");
      let current = false;
      let validationCode = null;
      try {
        validateAutomaticCapacity(record, now());
        current = !await storage.get("capacity/blocked");
      } catch (e) {
        validationCode = e.safeCode ?? "capacity_validation_unavailable";
      }
      const refusalDiagnostic = input.includeRefusal === true
        ? await readCapacityRefusalDiagnostic(storage, validationCode, now())
        : undefined;
      const admissionMode = env.CAPACITY_ADMISSION_MODE ?? "provider-panels-v1";
      let financialInventoryReview;
      if (admissionMode === "financial-inventory-v1") {
        try {
          const policy = financialInventoryPolicy(env, financialPolicy, now());
          financialInventoryReview = {
            valid: true,
            observedAtUTC: policy.options.sourceProtection.observedAtUTC,
            validUntilUTC: policy.options.sourceProtection.validUntilUTC,
          };
        } catch {
          financialInventoryReview = { valid: false };
        }
      }
      return {
        status: "capacity_control_observed",
        legacyReadVersion: 1,
        admissionMode,
        financialInventoryReview,
        renewalEnabled: env.AUTOMATIC_CAPACITY_RENEWAL_ENABLED === "true",
        validationScope: {
          enabled: env.CAPACITY_VALIDATION_ENABLED === "true",
          active: capacityValidationActive(env, now()),
        },
        ...(env.CAPACITY_VALIDATION_RECONCILE_FAILED_ID
          ? {
            priorValidationReview: await storage.get(
              "capacity-validation/review/" +
                env.CAPACITY_VALIDATION_RECONCILE_FAILED_ID,
            ),
          }
          : {}),
        feedEnabled: env.CAPACITY_FEED_ENABLED === "true",
        probeEnabled: env.CAPACITY_PROBE_ENABLED === "true",
        readerInstalled: typeof env.CLOUDFLARE_CAPACITY_READER === "string",
        readerIssuerId: env.CAPACITY_READER_ISSUER_ID,
        readerExpiresAt: env.CAPACITY_READER_EXPIRES_AT,
        policyConfigured: !!env.CAPACITY_POLICY_JSON,
        capacityCurrent: current,
        ...(refusalDiagnostic ? { refusalDiagnostic } : {}),
        ...(input.includeCapacity === true && current
          ? { capacity: record }
          : {}),
        observedAt: record?.observedAt,
        captureEnabled: env.CAPTURE_ENABLED === "true",
        dispatchEnabled: env.AUTOMATIC_DISPATCH_ENABLED === "true",
        recordedOperation,
        ...(retentionInventoryReview ? { retentionInventoryReview } : {}),
      };
    },
  };
}
