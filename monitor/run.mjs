// One monitor run: check, update state, write the deployable site.
// Exit code 0 means the monitor worked, even if Kanbedu is down.
// Exit code 1 means the monitor needs attention, so GitHub notifies the owner.

import { cp, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { decideAlert, isValidWebhook, sendDiscord } from "./alerts.mjs";
import { config as defaultConfig } from "./config.mjs";
import { fetchOfficial, fetchProvider, runCheck } from "./checks.mjs";
import { validateIncidents, validatePosted } from "./incidents.mjs";
import { applyRun, assertValidState, buildPublicStatus, emptyState, isDue } from "./state.mjs";

async function readIfExists(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function writeAtomic(path, text) {
  const temporary = `${path}.tmp`;
  await writeFile(temporary, text, "utf8");
  await rename(temporary, path);
}

// A missing file is a first run. A file that cannot be parsed stops the run,
// so history is never replaced with an empty state.
export async function loadState(path, cfg) {
  const text = await readIfExists(path);
  if (text === null) return emptyState(cfg);
  const state = JSON.parse(text);
  assertValidState(state, cfg);
  return state;
}

export async function runChecks(state, nowIso, cfg, fetchImpl, wait) {
  const results = {};
  const everyRun = cfg.checks.filter((c) => !c.everyMinutes);
  const interval = cfg.checks.filter((c) => c.everyMinutes);
  for (const check of everyRun) results[check.id] = await runCheck(check, cfg, fetchImpl, wait);
  const anyHealthFailed = everyRun.some((c) => results[c.id].outcome === "fail");
  for (const check of interval) {
    if (isDue(check, state.checks[check.id], nowIso, anyHealthFailed)) {
      results[check.id] = await runCheck(check, cfg, fetchImpl, wait);
    }
  }
  return results;
}

// A hand-edited or form-written file. A bad edit keeps the last good copy
// published and flags the job. A missing file uses the fallback.
async function readValidated(path, lastGoodPath, validate, key, fallback) {
  const text = await readIfExists(path);
  if (text === null) return { value: fallback, errors: [] };
  const validation = validate(text);
  if (validation.ok) {
    await writeAtomic(lastGoodPath, JSON.stringify(validation[key], null, 1));
    return { value: validation[key], errors: [] };
  }
  const lastGood = await readIfExists(lastGoodPath);
  return { value: lastGood === null ? fallback : JSON.parse(lastGood), errors: validation.errors };
}

const FOLLOW = { status: "follow", message: null, updatedAt: null };

export async function monitorOnce({ stateDir, siteDir, outDir, incidentsPath, postedPath, webhookUrl, cfg = defaultConfig, fetchImpl = fetch, wait, now = () => new Date() }) {
  const statePath = join(stateDir, "state.json");
  const lastGoodPath = join(stateDir, "incidents-last-good.json");
  await mkdir(stateDir, { recursive: true });

  const previous = await loadState(statePath, cfg);

  // Incidents: a bad edit keeps the last good list published and flags the job.
  // The incident file is required: a missing one is a broken checkout, not "no incidents".
  await readFile(incidentsPath, "utf8");
  const read = await readValidated(incidentsPath, lastGoodPath, validateIncidents, "incidents", []);
  const incidents = read.value;
  const incidentErrors = read.errors;
  const postedRead = postedPath
    ? await readValidated(postedPath, join(stateDir, "posted-last-good.json"), validatePosted, "posted", FOLLOW)
    : { value: FOLLOW, errors: [] };

  const startedAt = now().toISOString();
  const results = await runChecks(previous, startedAt, cfg, fetchImpl, wait);
  const providers = await Promise.all(cfg.providers.map((p) => fetchProvider(p, cfg, fetchImpl)));
  const official = await fetchOfficial(cfg, fetchImpl);
  const { state, inconclusive } = applyRun(previous, results, providers, startedAt, cfg);
  if (official) state.official = official;
  const publicStatus = buildPublicStatus(state, incidents, inconclusive, startedAt, cfg, postedRead.value);

  // A run that learned nothing changes no alert. Only a delivered message moves
  // the record, so a failed send retries on the next run.
  let alert = null;
  const message = isValidWebhook(webhookUrl) && !inconclusive ? decideAlert(state.alertedDownIds, publicStatus) : null;
  if (message) {
    alert = await sendDiscord(webhookUrl, message.content, fetchImpl);
    if (alert === "sent") state.alertedDownIds = message.ids;
  }

  await writeAtomic(statePath, JSON.stringify(state));

  await mkdir(outDir, { recursive: true });
  await cp(siteDir, outDir, { recursive: true });
  await mkdir(join(outDir, "data"), { recursive: true });
  await writeAtomic(join(outDir, "data", "status.json"), JSON.stringify(publicStatus));

  return { state, publicStatus, providers, official, inconclusive, incidentErrors, postedErrors: postedRead.errors, alert };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) args[argv[i].replace(/^--/, "")] = argv[i + 1];
  return args;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  try {
    const webhookUrl = process.env.DISCORD_WEBHOOK_URL || undefined;
    if (webhookUrl && !isValidWebhook(webhookUrl)) {
      console.error("DISCORD_WEBHOOK_URL is not a Discord webhook address. Alerts are off.");
      process.exitCode = 1;
    }
    if (process.env.TEST_ALERT === "true" && isValidWebhook(webhookUrl)) {
      const result = await sendDiscord(webhookUrl, "**Kanbedu monitor test**\nAlerts reach this channel. Nothing is wrong.");
      console.log(`Test alert: ${result}`);
      if (result !== "sent") process.exitCode = 1;
    }
    const { state, publicStatus, providers, official, inconclusive, incidentErrors, postedErrors, alert } = await monitorOnce({
      webhookUrl,
      stateDir: args.state ?? "state",
      siteDir: args.site ?? "site",
      outDir: args.out ?? "_site",
      incidentsPath: args.incidents ?? "incidents/incidents.json",
      postedPath: args.posted ?? "incidents/posted.json",
    });
    for (const check of publicStatus.checks) {
      console.log(`${check.id}: ${check.status} ${state.checks[check.id]?.lastMs ?? "-"} ms ${check.note ?? ""}`);
    }
    for (const provider of providers) console.log(`${provider.id}: ${provider.indicator}`);
    console.log(official ? `official: ${official.status}, ${official.incidents.length} incidents` : "official: no answer, kept the last copy");
    if (inconclusive) console.log("Run was inconclusive and was not recorded against Kanbedu.");
    if (alert) console.log(`Discord alert: ${alert}`);
    if (alert === "broken") {
      console.error("Discord refused the webhook. Replace the DISCORD_WEBHOOK_URL secret.");
      process.exitCode = 1;
    }
    if (incidentErrors.length > 0) {
      console.error("incidents/incidents.json is invalid. The last good list was published.");
      for (const message of incidentErrors) console.error(`  ${message}`);
      process.exitCode = 1;
    }
    if (postedErrors.length > 0) {
      console.error("incidents/posted.json is invalid. The last good status was published.");
      for (const message of postedErrors) console.error(`  ${message}`);
      process.exitCode = 1;
    }
    console.log(`posted: ${publicStatus.posted.status}`);
  } catch (error) {
    console.error(`Monitor failed: ${error.message}`);
    process.exitCode = 1;
  }
}
