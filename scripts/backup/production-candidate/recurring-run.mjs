import { open, readFile } from "node:fs/promises";
import process from "node:process";
import { Buffer } from "node:buffer";
import { createCoordinatorClient } from "./coordinator-client.mjs";
import { runRecurringProductionCapture } from "./recurring-executor.mjs";
import { productionRecurringReadiness } from "./recurring-readiness.mjs";
import { consumerOperationId } from "./consumer-cutover.mjs";
import { productionContract } from "./policy.mjs";
import { prepareAutomaticInput } from "./automatic-input.mjs";
import { sanitizeNativeDumpTelemetry } from "./native-dump-telemetry.mjs";
import { safeCatalogDiagnostic } from "./sources.mjs";
import { sanitizeIncrementalBudgetDiagnostic } from "./incremental-budget-diagnostic.mjs";
let client, key, receipt;
try {
  const [mode = "plan", file, receiptFile] = process.argv.slice(2);
  if (mode === "plan") {
    console.log(JSON.stringify(productionRecurringReadiness({})));
  } else {
    if (
      !["capture", "automatic"].includes(mode) ||
      (mode === "automatic"
        ? process.env.PRODUCTION_AUTOMATIC_ENABLED !== "true"
        : process.env.PRODUCTION_RECURRING_ENABLED !== "true") ||
      !file ||
      !receiptFile
    ) throw Error();
    receipt = await open(receiptFile, "wx", 0o600);
    await receipt.writeFile(
      JSON.stringify({ status: "leased_capture_started" }) + "\n",
    );
    await receipt.sync();
    let { config, execution, syntheticConfiguration } = JSON.parse(
      await readFile(file, "utf8"),
    );
    if (
      syntheticConfiguration ||
      process.env.COORDINATOR_URL !== config.observed.leaseAuthorityOrigin
    ) throw Error();
    key = Buffer.from(process.env.COORDINATOR_RUNNER_KEY || "");
    client = createCoordinatorClient({ url: process.env.COORDINATOR_URL, key });
    key.fill(0);
    const operationId = process.env.SHARED_BUDGET_MODE === "ledger"
      ? consumerOperationId("production", "capture", {
        repository: productionContract(config.anchors).production.repository,
      }, process.env)
      : undefined;
    const dispatchId = mode === "automatic"
      ? process.env.PRODUCTION_DISPATCH_ID
      : undefined;
    if (mode === "automatic") {
      const capacity = await client.call("/automatic-input", {
        dispatchId,
        operationId,
      });
      ({ config, execution } = prepareAutomaticInput(
        { config, execution },
        capacity,
      ));
    }
    const result = await runRecurringProductionCapture(config, {
      execution,
      coordinator: client,
      env: process.env,
      operationId,
      dispatchId,
    });
    await receipt.writeFile(
      JSON.stringify({
        status: result.status,
        operationId: result.operationId,
        health: result.health,
        scheduleEnabled: false,
      }) + "\n",
    );
    await receipt.sync();
    console.log(
      JSON.stringify({
        status: result.status,
        operationId: result.operationId,
        scheduleEnabled: false,
        fullServiceRpoRtoCertified: false,
      }),
    );
  }
} catch (error) {
  const catalogDiagnostic = safeCatalogDiagnostic(error.catalogDiagnostic);
  const diagnostic = sanitizeNativeDumpTelemetry(error.nativeDumpTelemetry);
  const budgetDiagnostic = sanitizeIncrementalBudgetDiagnostic(
    error.incrementalBudgetDiagnostic,
  );
  if (receipt) {
    await receipt.writeFile(
      JSON.stringify({
        status: "leased_capture_failed",
        ...(catalogDiagnostic ? {catalogDiagnostic} : {}),
        ...(budgetDiagnostic
          ? { incrementalBudgetDiagnostic: budgetDiagnostic }
          : {}),
        ...(diagnostic ? { nativeDumpTelemetry: diagnostic } : {}),
        code: /^[a-z_]{1,100}$/.test(error.safeCode || "")
          ? error.safeCode
          : "details_suppressed",
      }) + "\n",
    );
    await receipt.sync();
  }
  console.log(
    JSON.stringify({
      status: "recurring_capture_blocked",
      ...(catalogDiagnostic ? {catalogDiagnostic} : {}),
      ...(budgetDiagnostic
        ? { incrementalBudgetDiagnostic: budgetDiagnostic }
        : {}),
      ...(diagnostic ? { nativeDumpTelemetry: diagnostic } : {}),
      code: /^[a-z_]{1,100}$/.test(error.safeCode || "")
        ? error.safeCode
        : "recurring_input_or_enablement_required",
    }),
  );
  process.exitCode = 1;
} finally {
  key?.fill(0);
  client?.close();
  await receipt?.close();
}
