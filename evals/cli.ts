import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { HttpAgentClient } from "./adapters/http-agent-client.ts";
import { HttpDesktopControl } from "./adapters/http-desktop-control.ts";
import { loadPracticeFixtures, type DesktopAccess } from "./fixtures/schema.ts";
import type { DesktopControl } from "./ports.ts";
import { redactText } from "./redaction.ts";
import { formatEvalReportJson } from "./runner/report.ts";
import { runEvaluation } from "./runner/runner.ts";

function requireEnv(env: Record<string, string | undefined>, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

async function main(): Promise<void> {
  const env = process.env;
  const fixturesDir = resolve(env.EVAL_FIXTURES_DIR ?? "./evals/fixtures/examples");
  const reportDir = resolve(env.EVAL_REPORT_DIR ?? "./reports");
  const agentUrl = requireEnv(env, "EVAL_AGENT_URL");
  const agentToken = requireEnv(env, "EVAL_AGENT_TOKEN");
  const access: DesktopAccess = {
    url: requireEnv(env, "EVAL_DESKTOP_URL"),
    password: requireEnv(env, "EVAL_DESKTOP_PASSWORD"),
  };
  const checkUrl = env.EVAL_DESKTOP_CHECK_URL?.trim();
  const checkToken = env.EVAL_DESKTOP_CHECK_TOKEN?.trim();
  const desktop: DesktopControl | null =
    checkUrl && checkToken ? new HttpDesktopControl(checkUrl, checkToken) : null;

  const secrets = [access.password, agentToken, checkToken ?? ""].filter((s) => s.length > 0);
  const report = await runEvaluation({
    fixtures: await loadPracticeFixtures(fixturesDir),
    agent: new HttpAgentClient(agentUrl, agentToken),
    desktop,
    access,
    secrets,
    env,
  });

  await mkdir(reportDir, { recursive: true });
  const file = join(reportDir, `eval-${report.generatedAt.replace(/[:.]/g, "-")}.json`);
  await writeFile(file, formatEvalReportJson(report));
  for (const trial of report.trials) {
    console.log(
      `${trial.fixtureId}#${trial.trialIndex} ${trial.verdict.toUpperCase()} expected=${trial.expectedStatus} actual=${redactText(trial.actualStatus, secrets)}`,
    );
  }
  console.log(`report: ${file}`);
  process.exit(report.counts.pass === report.trials.length ? 0 : 1);
}

if (import.meta.main) {
  await main();
}
