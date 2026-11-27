import { readFile } from "node:fs/promises";
import { authorizePreparation, preflightCandidate } from "./policy.mjs";
import { fixture } from "./fixture.mjs";
import { simulateCandidate } from "./simulation.mjs";
// Even a caller supplying production environment variables cannot activate a live provider.
globalThis.fetch = async () => {
  throw Error("network_unavailable_in_preparation_candidate");
};
try {
  const command = process.argv[2] || "preflight";
  authorizePreparation(command);
  const config = command === "simulate"
    ? fixture()
    : process.argv[3]
    ? JSON.parse(await readFile(process.argv[3], "utf8"))
    : fixture();
  const report = command === "simulate"
    ? await simulateCandidate(config)
    : preflightCandidate(config);
  console.log(
    JSON.stringify({
      ...report,
      ...(!process.argv[3] ? { syntheticConfiguration: true } : {}),
    }),
  );
  if (report.blocked?.length) process.exitCode = 2;
} catch (e) {
  console.log(
    JSON.stringify({
      status: "blocked",
      code: e.safeCode || "candidate_preparation_failed",
      liveCaptureEnabled: false,
      productionChanged: false,
    }),
  );
  process.exitCode = 1;
}
