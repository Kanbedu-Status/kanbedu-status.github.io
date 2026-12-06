import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { AdminError, applyPost, parseTime, runSummary, toMyt } from "../admin/post.mjs";
import { validateIncidents } from "../monitor/incidents.mjs";

const ADMINS = [{ id: "1", login: "a" }, { id: "2", login: "b" }];
const NOW = new Date("2026-12-06T17:00:00Z"); // 01:00 MYT on Dec 7
const FOLLOW = JSON.stringify({ status: "follow", message: null, updatedAt: null });

function post(input, { incidents = "[]", posted = FOLLOW, actorId = "1", now = NOW } = {}) {
  return applyPost({ input, actorId, admins: ADMINS, incidentsText: incidents, postedText: posted, now });
}
const refused = (fn, pattern) => assert.throws(fn, (e) => e instanceof AdminError && pattern.test(e.message));
const parsed = (text) => validateIncidents(text).incidents;

test("only the listed admins can post, matched by id", () => {
  refused(() => post({ action: "Set status", status: "Down" }, { actorId: "3" }), /not a status page admin/);
  refused(() => post({ action: "Set status", status: "Down" }, { actorId: null }), /not a status page admin/);
  refused(() => post({ action: "Set status", status: "Down" }, { actorId: "" }), /not a status page admin/);
  assert.ok(post({ action: "Set status", status: "Down" }, { actorId: 2 }));
});

test("the admin list in the repo holds exactly Isac and Ming Hao", async () => {
  const admins = JSON.parse(await readFile(new URL("../admin/admins.json", import.meta.url), "utf8"));
  assert.deepEqual(admins.map((a) => a.id).sort(), ["242706670", "268889272"]);
});

test("Set status writes the posted file, and Follow clears the message", () => {
  const set = JSON.parse(post({ action: "Set status", status: "Maintenance", message: "Moving hosts.\\nBack soon." }).postedText);
  assert.deepEqual(set, { status: "maintenance", message: "Moving hosts.\nBack soon.", updatedAt: "2026-12-07T01:00:00+08:00" });
  const follow = JSON.parse(post({ action: "Set status", status: "Follow kanbedu.com", message: "ignored" }).postedText);
  assert.equal(follow.status, "follow");
  assert.equal(follow.message, null);
  refused(() => post({ action: "Set status", status: "Choose" }), /Choose a status/);
  refused(() => post({ action: "Set status", status: "Operational" }), /Choose a status/);
});

test("New incident needs a title and an explicit kind, and opens at the given time", () => {
  const result = post({ action: "New incident", title: "Moving to Heroku", severity: "Maintenance", message: "Planned.", time: "2026-12-07 00:30" });
  const [incident] = parsed(result.incidentsText);
  assert.deepEqual(
    { id: incident.id, severity: incident.severity, startedAt: incident.startedAt, resolvedAt: incident.resolvedAt },
    { id: "2026-12-07-moving-to-heroku", severity: "maintenance", startedAt: "2026-12-07T00:30:00+08:00", resolvedAt: null },
  );
  refused(() => post({ action: "New incident", title: " ", severity: "Down" }), /Title is required/);
  refused(() => post({ action: "New incident", title: "x", severity: "Choose" }), /Choose a severity/);
  refused(() => post({ action: "New incident", title: "x".repeat(161), severity: "Down" }), /too long/);
  const again = post({ action: "New incident", title: "Moving to Heroku", severity: "Maintenance", time: "2026-12-07 00:30" }, { incidents: result.incidentsText });
  assert.deepEqual(parsed(again.incidentsText).map((i) => i.id).sort(), ["2026-12-07-moving-to-heroku", "2026-12-07-moving-to-heroku-2"]);
});

test("Post update walks the stages, and a closing stage resolves the incident", () => {
  let files = post({ action: "New incident", title: "Login errors", severity: "Down", message: "Looking.", time: "2026-12-07 00:00" }).incidentsText;
  files = post({ action: "Post update", message: "Found it.", time: "2026-12-07 00:10" }, { incidents: files }).incidentsText;
  files = post({ action: "Post update", message: "Fix out.", time: "2026-12-07 00:20" }, { incidents: files }).incidentsText;
  let [incident] = parsed(files);
  assert.deepEqual(incident.updates.map((u) => u.stage), ["identified", "monitoring"]);
  assert.equal(incident.resolvedAt, null);
  files = post({ action: "Post update", stage: "Resolved", message: "All good.", time: "2026-12-07 00:30" }, { incidents: files }).incidentsText;
  [incident] = parsed(files);
  assert.equal(incident.resolvedAt, "2026-12-07T00:30:00+08:00");
  refused(() => post({ action: "Post update", message: "x" }, { incidents: files }), /no open incident/);
  files = post({ action: "Post update", incident: incident.id, message: "It came back.", time: "2026-12-07 00:40" }, { incidents: files }).incidentsText;
  [incident] = parsed(files);
  assert.equal(incident.resolvedAt, null, "an update after Resolved reopens it");
  assert.equal(incident.updates.at(-1).stage, "update");
});

test("Post update refuses a stage of the other kind, a missing message, and bad times", () => {
  const files = post({ action: "New incident", title: "Upgrade", severity: "Maintenance", time: "2026-12-07 00:00" }).incidentsText;
  refused(() => post({ action: "Post update", stage: "Identified", message: "x" }, { incidents: files }), /Stage must be one of: Scheduled, In Progress, Verifying, Completed/);
  refused(() => post({ action: "Post update", message: " " }, { incidents: files }), /Message is required/);
  refused(() => post({ action: "Post update", message: "x", time: "2026-12-06 23:00" }, { incidents: files }), /before the incident started/);
  refused(() => post({ action: "Post update", message: "x", time: "2026-12-07 03:00" }, { incidents: files }), /future/);
  refused(() => post({ action: "Post update", message: "x", time: "tomorrow" }, { incidents: files }), /not readable/);
  refused(() => post({ action: "Post update", incident: "nope", message: "x" }, { incidents: files }), /No incident with id/);
  const [incident] = parsed(post({ action: "Post update", message: "Started." }, { incidents: files }).incidentsText);
  assert.equal(incident.updates[0].stage, "in_progress");
  assert.equal(incident.updates[0].postedAt, "2026-12-07T01:00:00+08:00");
});

test("Edit and Remove need an explicit id and keep the timeline in order", () => {
  let files = post({ action: "New incident", title: "Old", severity: "Down", time: "2026-12-07 00:00" }).incidentsText;
  const id = parsed(files)[0].id;
  files = post({ action: "Post update", message: "Found.", time: "2026-12-07 00:10" }, { incidents: files }).incidentsText;
  refused(() => post({ action: "Edit incident", title: "New" }, { incidents: files }), /Give the incident id/);
  refused(() => post({ action: "Edit incident", incident: id }, { incidents: files }), /Fill in/);
  refused(() => post({ action: "Edit incident", incident: id, time: "2026-12-07 00:20" }, { incidents: files }), /after the first update/);
  const edited = parsed(post({ action: "Edit incident", incident: id, title: "New" }, { incidents: files }).incidentsText);
  assert.equal(edited[0].title, "New");
  refused(() => post({ action: "Remove incident" }, { incidents: files }), /Give the incident id/);
  assert.deepEqual(parsed(post({ action: "Remove incident", incident: id }, { incidents: files }).incidentsText), []);
});

test("hand-written entries survive a post unchanged", async () => {
  const real = await readFile(new URL("../incidents/incidents.json", import.meta.url), "utf8");
  const before = parsed(real);
  const after = parsed(post({ action: "Set status", status: "Maintenance" }, { incidents: real }).incidentsText);
  assert.deepEqual(after, before);
});

test("a broken incident file is reported, not overwritten", () => {
  refused(() => post({ action: "Set status", status: "Down" }, { incidents: "[{" }), /incidents\.json is invalid/);
  refused(() => post({ action: "Unknown" }), /Unknown action/);
});

test("times read as Malaysia time and round-trip", () => {
  assert.equal(parseTime("2026-12-07 01:00", NOW), "2026-12-07T01:00:00+08:00");
  assert.equal(parseTime("2026-12-06T16:30:00Z", NOW), "2026-12-07T00:30:00+08:00");
  assert.equal(parseTime("", NOW), toMyt(NOW));
  assert.equal(Date.parse(toMyt(NOW)), NOW.getTime());
});

test("the run summary escapes admin text", () => {
  const md = runSummary({ summary: "x | <b>y</b>", openIncidents: [{ id: "i", title: "a|b\nc", severity: "down", updates: [] }] }, "<me>");
  assert.ok(!/[<>]/.test(md));
  assert.equal((md.match(/\| a b c \|/g) ?? []).length, 1);
});

test("the form workflow pins its actions and never puts form text in a shell line", async () => {
  const yml = await readFile(new URL("../.github/workflows/post-status.yml", import.meta.url), "utf8");
  const uses = [...yml.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
  assert.equal(uses.length, 2);
  for (const action of uses) assert.match(action, /@[0-9a-f]{40}$/);
  const lines = yml.split("\n").filter((l) => l.includes("${{ inputs."));
  assert.equal(lines.length, 8);
  for (const line of lines) assert.match(line, /^\s+INPUT_[A-Z]+: \$\{\{ inputs\.[a-z]+ \}\}$/, line);
  assert.doesNotMatch(yml, /\$\{\{ github\.event\.inputs/);
  assert.match(yml, /^permissions: \{\}$/m);
});
