import { spawnSync } from "node:child_process";

export function reportSmoke(report) {
  const args = ["pr", "comment"];
  if (process.env.CORTADO_SMOKE_PR) {
    if (!/^[1-9]\d*$/.test(process.env.CORTADO_SMOKE_PR)) {
      throw new Error("CORTADO_SMOKE_PR must be a pull request number.");
    }
    args.push(process.env.CORTADO_SMOKE_PR);
  }
  const version = process.env.CORTADO_WORKER_VERSION;
  const heading = version ? `Production smoke for Worker \`${version}\`` : "Production smoke";
  const comment = spawnSync("gh", [...args, "--body-file", "-"], {
    input: `${heading}\n\n\`\`\`text\n${report}\n\`\`\`\n`,
    stdio: ["pipe", "inherit", "inherit"],
  });
  if (comment.status !== 0) {
    console.error(
      "PR receipt was not posted. Copy the smoke results above into the deployment PR.",
    );
    process.exitCode = 1;
  }
}
