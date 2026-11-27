import { open, readFile } from "node:fs/promises";
import path from "node:path";
import { prepareInstallation } from "./prepare-installation.mjs";
import {
  installDisabledCode,
  installEscrowedInputs,
  publishGeneric,
  validateInputNames,
  verifyInputApproval,
  verifyInstallationFiles,
} from "./install.mjs";

const [command, directory, input, output, artifactDigest] = process.argv.slice(
  2,
);
let journal, materialBytes;
try {
  if (command === "prepare") {
    const targets = JSON.parse(await readFile(input, "utf8"));
    console.log(
      JSON.stringify(
        await prepareInstallation(directory, targets, output, artifactDigest),
      ),
    );
  } else {
    if (
      ![
        "verify",
        "publish",
        "apply-code",
        "check-input-approval",
        "apply-inputs",
      ].includes(command)
    ) throw Error();
    const plan = JSON.parse(
      await readFile(path.join(directory, "installation-plan.json"), "utf8"),
    );
    await verifyInstallationFiles(plan, path.join(directory, "runtime"));
    if (command === "verify") {
      console.log(
        JSON.stringify({
          status: "installation_files_verified_no_actions",
          files: plan.files.length,
        }),
      );
    } else {
      const approval = JSON.parse(await readFile(input, "utf8"));
      const proof = command.includes("input")
        ? JSON.parse(
          await readFile(path.join(directory, "escrow-proof.json"), "utf8"),
        )
        : undefined;
      const common = {
        artifactSha256: plan.artifactSha256,
        escrowProof: proof,
      };
      if (command.includes("input")) {
        verifyInputApproval(plan, approval, common);
      }
      if (command === "check-input-approval") {
        validateInputNames(output, (artifactDigest || "").split(","));
        console.log(
          JSON.stringify({
            status: "protected_input_approval_verified_no_actions",
          }),
        );
      } else {
        if (!output) throw Error();
        journal = await open(output, "wx", 0o600);
        const progress = async (event) => {
          await journal.writeFile(JSON.stringify(event) + "\n");
          await journal.sync();
        };
        await progress({ status: "installation_started", command });
        let result;
        if (command === "publish") {
          if (!process.env.BACKUP_GENERIC_PACKAGE_DIRECTORY) throw Error();
          result = await publishGeneric(plan, approval, {
            ...common,
            directory: process.env.BACKUP_GENERIC_PACKAGE_DIRECTORY,
            progress,
          });
        } else if (command === "apply-code") {
          result = await installDisabledCode(plan, approval, {
            ...common,
            directory: path.join(directory, "runtime"),
            node: process.execPath,
            wrangler: process.env.BACKUP_WRANGLER_ENTRY,
            progress,
          });
        } else {
          const chunks = [];
          let length = 0;
          for await (const chunk of process.stdin) {
            length += chunk.length;
            if (length > 262144) throw Error();
            chunks.push(chunk);
          }
          materialBytes = Buffer.concat(chunks);
          chunks.forEach((b) => b.fill(0));
          const materials = JSON.parse(materialBytes.toString("utf8"));
          result = await installEscrowedInputs(plan, approval, materials, {
            ...common,
            progress,
          });
        }
        await progress(result);
        console.log(JSON.stringify(result));
      }
    }
  }
} catch (error) {
  const code = /^[a-z_]{1,96}$/.test(error.safeCode || "")
    ? error.safeCode
    : "installation_failed_details_suppressed";
  if (journal) {
    await journal.writeFile(
      JSON.stringify({ status: "blocked_inspect_before_retry", code }) + "\n",
    );
    await journal.sync();
  }
  console.log(JSON.stringify({ status: "blocked", code }));
  process.exitCode = 1;
} finally {
  materialBytes?.fill(0);
  await journal?.close();
}
