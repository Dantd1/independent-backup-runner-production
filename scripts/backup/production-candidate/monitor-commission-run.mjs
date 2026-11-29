import { open, readFile } from "node:fs/promises";
import process from "node:process";
import { Buffer } from "node:buffer";
import { createCoordinatorClient } from "./coordinator-client.mjs";
let client, key, receipt;
try {
  const [mode, metadataFile, receiptFile] = process.argv.slice(2);
  if (
    !["inspect", "late", "healthy"].includes(mode) || !metadataFile ||
    !receiptFile
  ) throw Error();
  const input = JSON.parse(await readFile(metadataFile, "utf8"));
  if (
    process.env.MONITOR_COMMISSION_APPROVED !== "true" ||
    !/^[a-f0-9-]{36}$/.test(input.operationId ?? "") ||
    !(Date.parse(input.expiresAt) > Date.now()) ||
    Date.parse(input.expiresAt) > Date.now() + 3600000 ||
    input.coordinatorURL !== process.env.COORDINATOR_URL ||
    mode !== "inspect" && process.env.MONITOR_TEST_EMAILS_APPROVED !== "true"
  ) throw Error();
  receipt = await open(receiptFile, "wx", 0o600);
  await receipt.writeFile(
    JSON.stringify({ status: "monitor_commission_started", mode }) + "\n",
  );
  await receipt.sync();
  key = Buffer.from(process.env.COORDINATOR_RECOVERY_KEY ?? "");
  client = createCoordinatorClient({ url: input.coordinatorURL, key });
  key.fill(0);
  const result = await client.call("/commission-monitor", {
    operationId: input.operationId,
    mode: mode === "inspect" ? "inspect" : "test",
    ...(mode === "inspect" ? {} : { state: mode }),
  });
  await receipt.writeFile(JSON.stringify(result) + "\n");
  await receipt.sync();
  console.log(
    JSON.stringify({
      status: result.status,
      alertDelivered: result.alertDelivered,
      scheduleEnabled: false,
    }),
  );
} catch (error) {
  const result = {
    status: "monitor_commission_blocked",
    code: /^[a-z_]{1,100}$/.test(error.safeCode ?? "")
      ? error.safeCode
      : "commission_input_or_enablement_required",
  };
  if (receipt) {
    await receipt.writeFile(JSON.stringify(result) + "\n");
    await receipt.sync();
  }
  console.log(JSON.stringify(result));
  process.exitCode = 1;
} finally {
  key?.fill(0);
  client?.close();
  await receipt?.close();
}
