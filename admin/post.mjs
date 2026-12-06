// The admin form behind the Post status workflow. Applies one change to
// incidents/incidents.json or incidents/posted.json. Only the GitHub accounts in
// admin/admins.json may post; they are matched by numeric id, which survives a rename.

import { appendFile, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateIncidents, validatePosted } from "../monitor/incidents.mjs";
import { MAX_UPDATES, STAGES, isFinalStage, sortUpdates, stageAfter, stageLabel, stagesFor, syncResolvedAt } from "../site/stages.js";

export class AdminError extends Error {}

const MAX_TITLE = 160;
const MAX_MESSAGE = 2000;
const FUTURE_SLACK_MS = 60000;
const MYT_MS = 8 * 3600000;

const STATUS_CHOICES = { "Follow kanbedu.com": "follow", Degraded: "degraded", Maintenance: "maintenance", Down: "down" };
const SEVERITY_CHOICES = { Down: "down", Degraded: "degraded", Maintenance: "maintenance" };
const STAGE_CHOICES = Object.fromEntries(Object.keys(STAGES).map((key) => [STAGES[key].label, key]));

/** A Date as Malaysia time, the format the incident file uses: 2026-12-07T01:00:00+08:00. */
export function toMyt(date) {
  return `${new Date(date.getTime() + MYT_MS).toISOString().slice(0, 19)}+08:00`;
}

/** Blank means now. "2026-12-07 01:00" is read as Malaysia time. A full ISO time keeps its own zone. */
export function parseTime(text, now) {
  const value = (text ?? "").trim();
  if (!value) return toMyt(now);
  const local = value.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})$/);
  const iso = local ? `${local[1]}T${local[2]}:00+08:00` : value;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(iso) || Number.isNaN(Date.parse(iso))) {
    throw new AdminError(`Time "${value}" is not readable. Use Malaysia time like 2026-12-07 01:00, or leave it blank for now.`);
  }
  if (Date.parse(iso) > now.getTime() + FUTURE_SLACK_MS) throw new AdminError("Time cannot be in the future.");
  return local ? iso : toMyt(new Date(iso));
}

// Form boxes are one line. \n typed in the box becomes a line break, as in the incident file.
function text(value, label, max, required) {
  const out = (value ?? "").replace(/\\n/g, "\n").trim();
  if (required && !out) throw new AdminError(`${label} is required.`);
  if (out.length > max) throw new AdminError(`${label} is too long (${max} characters max).`);
  return out || null;
}

function choice(map, value, label) {
  const key = map[(value ?? "").trim()];
  if (!key) throw new AdminError(`Choose ${label}: ${Object.keys(map).join(", ")}.`);
  return key;
}

function newId(title, startedAt, incidents) {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "incident";
  const base = `${startedAt.slice(0, 10)}-${slug}`.replace(/-$/, "");
  let id = base;
  for (let n = 2; incidents.some((i) => i.id === id); n += 1) id = `${base}-${n}`;
  return id;
}

function findIncident(incidents, id, openOnly) {
  const wanted = (id ?? "").trim();
  if (wanted) {
    const found = incidents.find((i) => i.id === wanted);
    if (!found) throw new AdminError(`No incident with id "${wanted}". The run summary of any post lists them.`);
    return found;
  }
  if (!openOnly) throw new AdminError("Give the incident id. The run summary of any post lists them.");
  const open = incidents.filter((i) => !i.resolvedAt).sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  if (open.length === 0) throw new AdminError("There is no open incident. Give the incident id.");
  return open[0];
}

// Field order matches the hand-written entries, and an empty timeline stays out of the file.
function serialize(incidents) {
  const sorted = [...incidents].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  return `${JSON.stringify(
    sorted.map((i) => ({
      id: i.id,
      title: i.title,
      severity: i.severity,
      message: i.message,
      startedAt: i.startedAt,
      resolvedAt: i.resolvedAt,
      ...(i.updates?.length ? { updates: sortUpdates(i.updates) } : {}),
    })),
    null,
    2,
  )}\n`;
}

/**
 * Applies one form submission. Returns the new file texts, a one-line summary and
 * the commit message. Throws AdminError with a sentence for the person posting.
 */
export function applyPost({ input, actorId, admins, incidentsText, postedText, now }) {
  if (!admins.some((a) => a.id === String(actorId ?? ""))) throw new AdminError("This GitHub account is not a status page admin.");

  const read = validateIncidents(incidentsText);
  if (!read.ok) throw new AdminError(`incidents/incidents.json is invalid, fix it first: ${read.errors.join("; ")}`);
  const incidents = read.incidents.map((i) => ({ ...i, updates: [...i.updates] }));
  let posted = postedText === null ? null : validatePosted(postedText);
  if (posted && !posted.ok) throw new AdminError(`incidents/posted.json is invalid, fix it first: ${posted.errors.join("; ")}`);
  posted = posted?.posted ?? { status: "follow", message: null, updatedAt: null };

  const action = (input.action ?? "").trim();
  let summary;
  let postedChanged = false;

  if (action === "Set status") {
    const status = choice(STATUS_CHOICES, input.status, "a status");
    const message = status === "follow" ? null : text(input.message, "Message", MAX_MESSAGE, false);
    posted = { status, message, updatedAt: toMyt(now) };
    postedChanged = true;
    summary = status === "follow" ? "Status follows kanbedu.com" : `Status set to ${input.status.trim()}`;
  } else if (action === "New incident") {
    const title = text(input.title, "Title", MAX_TITLE, true);
    const severity = choice(SEVERITY_CHOICES, input.severity, "a severity");
    const startedAt = parseTime(input.time, now);
    const incident = { id: newId(title, startedAt, incidents), title, severity, message: text(input.message, "Message", MAX_MESSAGE, false), startedAt, resolvedAt: null, updates: [] };
    incidents.push(incident);
    summary = `New incident "${title}" (${incident.id})`;
  } else if (action === "Post update") {
    const incident = findIncident(incidents, input.incident, true);
    const message = text(input.message, "Message", MAX_MESSAGE, true);
    const postedAt = parseTime(input.time, now);
    if (Date.parse(postedAt) < Date.parse(incident.startedAt)) throw new AdminError("An update cannot be before the incident started.");
    if (incident.updates.length >= MAX_UPDATES) throw new AdminError(`An incident holds at most ${MAX_UPDATES} updates.`);
    const last = sortUpdates(incident.updates).at(-1);
    const requested = (input.stage ?? "").trim();
    let stage;
    if (!requested || requested === "Next stage") {
      stage = stageAfter(incident.severity, last?.stage ?? (incident.severity === "maintenance" ? "scheduled" : "investigating"));
    } else {
      stage = STAGE_CHOICES[requested];
      if (!stage || !stagesFor(incident.severity).includes(stage)) {
        throw new AdminError(`Stage must be one of: ${stagesFor(incident.severity).map(stageLabel).join(", ")}, or Next stage.`);
      }
    }
    incident.updates.push({ stage, message, postedAt });
    incident.resolvedAt = syncResolvedAt(incident.resolvedAt, incident.updates);
    summary = `${stageLabel(stage)} posted on "${incident.title}"${isFinalStage(stage) ? ", now closed" : ""}`;
  } else if (action === "Edit incident") {
    const incident = findIncident(incidents, input.incident, false);
    const title = text(input.title, "Title", MAX_TITLE, false);
    const message = text(input.message, "Message", MAX_MESSAGE, false);
    if (title) incident.title = title;
    if (message) incident.message = message;
    if ((input.time ?? "").trim()) {
      const startedAt = parseTime(input.time, now);
      const first = sortUpdates(incident.updates)[0];
      if (first && Date.parse(startedAt) > Date.parse(first.postedAt)) throw new AdminError("Start time cannot be after the first update.");
      if (incident.resolvedAt && Date.parse(startedAt) > Date.parse(incident.resolvedAt)) throw new AdminError("Start time cannot be after it was resolved.");
      incident.startedAt = startedAt;
    }
    if (!title && !message && !(input.time ?? "").trim()) throw new AdminError("Fill in the title, message or time to change.");
    summary = `Edited "${incident.title}"`;
  } else if (action === "Remove incident") {
    const incident = findIncident(incidents, input.incident, false);
    incidents.splice(incidents.indexOf(incident), 1);
    summary = `Removed "${incident.title}"`;
  } else {
    throw new AdminError(`Unknown action "${action}".`);
  }

  const newIncidents = serialize(incidents);
  const newPosted = `${JSON.stringify(posted, null, 2)}\n`;
  // The monitor reads these files with the same checks, so the form can never publish
  // something the page would refuse.
  const check = validateIncidents(newIncidents);
  if (!check.ok) throw new AdminError(`That change would break the incident file: ${check.errors.join("; ")}`);
  if (!validatePosted(newPosted).ok) throw new AdminError("That change would break the status file.");

  return {
    incidentsText: newIncidents,
    postedText: postedChanged || postedText === null ? newPosted : postedText,
    summary,
    openIncidents: check.incidents.filter((i) => !i.resolvedAt),
  };
}

// Markdown for the run page. Admin text is escaped so it cannot break the table.
export function runSummary(result, login) {
  const cell = (value) => String(value).replace(/[|<>\n]/g, " ");
  const lines = [`### ${cell(result.summary)}`, "", `Posted by ${cell(login)}. The page shows it within a few minutes.`, ""];
  if (result.openIncidents.length === 0) lines.push("No open incidents.");
  else {
    lines.push("Open incidents (use the id to post an update, edit or remove):", "", "| id | title | latest |", "|---|---|---|");
    for (const i of result.openIncidents) lines.push(`| ${cell(i.id)} | ${cell(i.title)} | ${cell(stageLabel(i.updates.at(-1)?.stage ?? (i.severity === "maintenance" ? "scheduled" : "investigating")))} |`);
  }
  return `${lines.join("\n")}\n`;
}

async function writeAtomic(path, content) {
  await writeFile(`${path}.tmp`, content, "utf8");
  await rename(`${path}.tmp`, path);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const env = process.env;
    let postedText = null;
    try {
      postedText = await readFile("incidents/posted.json", "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const result = applyPost({
      input: { action: env.INPUT_ACTION, status: env.INPUT_STATUS, severity: env.INPUT_SEVERITY, stage: env.INPUT_STAGE, title: env.INPUT_TITLE, message: env.INPUT_MESSAGE, incident: env.INPUT_INCIDENT, time: env.INPUT_TIME },
      actorId: env.ACTOR_ID,
      admins: JSON.parse(await readFile("admin/admins.json", "utf8")),
      incidentsText: await readFile("incidents/incidents.json", "utf8"),
      postedText,
      now: new Date(),
    });
    await writeAtomic("incidents/incidents.json", result.incidentsText);
    await writeAtomic("incidents/posted.json", result.postedText);
    if (env.COMMIT_MSG_FILE) await writeFile(env.COMMIT_MSG_FILE, `status: ${result.summary}\n`, "utf8");
    if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, runSummary(result, env.ACTOR_LOGIN ?? "unknown"));
    console.log(result.summary);
  } catch (error) {
    const known = error instanceof AdminError;
    console.log(`::error::${known ? error.message : `The form failed: ${error.message}`}`);
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `### Not posted\n\n${String(error.message).replace(/[<>]/g, " ")}\n`);
    process.exitCode = 1;
  }
}
