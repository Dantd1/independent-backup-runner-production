import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderProductionDeployment } from "./render.mjs";
try {
  const [input, directory] = process.argv.slice(2);
  if (!input || !directory) throw Error();
  const { config } = JSON.parse(await readFile(input, "utf8"));
  const deployment = renderProductionDeployment(config);
  const wrangler = JSON.parse(deployment.files["wrangler.production.json"]);
  wrangler.main = fileURLToPath(new URL("./sites-worker.mjs", import.meta.url));
  deployment.files["wrangler.production.json"] = JSON.stringify(
    wrangler,
    null,
    2,
  );
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const [name, body] of Object.entries(deployment.files)) {
    await writeFile(join(directory, name), body, { mode: 0o600, flag: "wx" });
  }
  await writeFile(
    join(directory, "deployment-review.json"),
    JSON.stringify(
      { ...deployment, files: Object.keys(deployment.files) },
      null,
      2,
    ),
    { mode: 0o600, flag: "wx" },
  );
  console.log(
    JSON.stringify({
      status: "deployment_rendered_disabled",
      files: Object.keys(deployment.files).length,
      productionChanged: false,
    }),
  );
} catch {
  console.log(
    JSON.stringify({
      status: "deployment_render_pending",
      detailsSuppressed: true,
      productionChanged: false,
    }),
  );
  process.exitCode = 1;
}
