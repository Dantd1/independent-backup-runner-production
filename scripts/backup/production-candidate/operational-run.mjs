import { open, readFile } from "node:fs/promises";
import process from "node:process";
import { runProductionOperation } from "./operational.mjs";
import { safeHttpDiagnostic } from "./http.mjs";
import { safeCatalogDiagnostic } from "./sources.mjs";
const [command = "plan", input, receipt] = process.argv.slice(2);
let output;
try {
  if (!input || command !== "plan" && !receipt) throw Error();
  const { config, execution, syntheticConfiguration = false } = JSON.parse(
    await readFile(input, "utf8"),
  );
  if (syntheticConfiguration && command !== "plan") {
    throw Object.assign(Error(), {
      safeCode: "synthetic_input_cannot_execute_live_operation",
    });
  }
  if (receipt) {
    output = await open(receipt, "wx", 0o600);
    await output.writeFile(
      JSON.stringify({ status: "operation_started", command }) + "\n",
    );
    await output.sync();
  }
  const result = await runProductionOperation(command, config, { execution });
  if (output) {
    await output.writeFile(JSON.stringify(result) + "\n");
    await output.sync();
  }
  console.log(
    JSON.stringify({
      status: result.status,
      syntheticConfiguration,
      blocked: command === "plan" ? result.blocked : undefined,
      receiptWritten: !!receipt,
      fullServiceRpoRtoCertified: false,
    }),
  );
  if (result.blocked?.length) process.exitCode = 2;
} catch (error) {
  const code = /^[a-z_]{1,96}$/.test(error.safeCode || "")
    ? error.safeCode
    : "production_operation_failed_details_suppressed";
  console.log(
    JSON.stringify({
      status: "blocked",
      code,
      httpDiagnostic: safeHttpDiagnostic(error.httpDiagnostic),
      catalogDiagnostic: safeCatalogDiagnostic(error.catalogDiagnostic),
      fullServiceRpoRtoCertified: false,
    }),
  );
  process.exitCode = 1;
} finally {
  await output?.close();
}
