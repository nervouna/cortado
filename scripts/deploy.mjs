import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const directory = mkdtempSync(join(tmpdir(), "cortado-deploy-"));
const receipt = join(directory, "wrangler.ndjson");
const wrangler = fileURLToPath(
  new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url),
);

try {
  const deploy = spawnSync(process.execPath, [wrangler, "deploy", ...process.argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, WRANGLER_OUTPUT_FILE_PATH: receipt },
  });
  process.exitCode = deploy.status ?? 1;
  if (
    deploy.status === 0 &&
    process.argv.slice(2).every((arg) => !["--help", "-h", "--version", "-v"].includes(arg))
  ) {
    const events = readFileSync(receipt, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const release = events.findLast((event) => event.type === "deploy");
    if (!release) throw new Error("Wrangler did not report a deployment.");
    if (release.version_id) {
      const target = release.targets?.find((target) => /^https:\/\/[^/\s]+\/?$/.test(target));
      const endpoint = process.env.CORTADO_MCP_URL || (target && new URL("/mcp", target).href);
      if (!endpoint) throw new Error("Set CORTADO_MCP_URL to smoke-test this deployment.");
      const smoke = spawnSync(
        process.execPath,
        [process.env.npm_execpath, "run", "smoke", "--", "--report-pr"],
        {
          stdio: "inherit",
          env: {
            ...process.env,
            CORTADO_MCP_URL: endpoint,
            CORTADO_WORKER_VERSION: release.version_id,
          },
        },
      );
      process.exitCode = smoke.status ?? 1;
    }
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
