// Incident stages and timeline rules. Ported from the app's src/lib/statusIncident.ts,
// so an incident reads the same here and on kanbedu.com/status. Shared by the page,
// the monitor and the admin form.

export const STAGES = {
  investigating: { label: "Investigating", maintenance: false, final: false },
  identified: { label: "Identified", maintenance: false, final: false },
  update: { label: "Update", maintenance: false, final: false },
  monitoring: { label: "Monitoring", maintenance: false, final: false },
  resolved: { label: "Resolved", maintenance: false, final: true },
  scheduled: { label: "Scheduled", maintenance: true, final: false },
  in_progress: { label: "In Progress", maintenance: true, final: false },
  verifying: { label: "Verifying", maintenance: true, final: false },
  completed: { label: "Completed", maintenance: true, final: true },
};

export const SEVERITY_LABEL = { degraded: "Degraded Performance", down: "Outage", maintenance: "Maintenance" };
export const MAX_UPDATES = 50;

/** The stages an incident of this severity can use, in timeline order. */
export function stagesFor(severity) {
  const maintenance = severity === "maintenance";
  return Object.keys(STAGES).filter((s) => STAGES[s].maintenance === maintenance);
}

export function stageLabel(stage) {
  return STAGES[stage]?.label ?? "Update";
}

export function isFinalStage(stage) {
  return STAGES[stage]?.final ?? false;
}

/** The step after this one, skipping the sideways "Update". After a closing stage, the carry-on stage. */
export function stageAfter(severity, stage) {
  if (isFinalStage(stage)) return severity === "maintenance" ? "in_progress" : "update";
  const stages = stagesFor(severity);
  const i = stages.indexOf(stage);
  const next = stages[i + 1] === "update" ? stages[i + 2] : stages[i + 1];
  return next ?? stages[stages.length - 1];
}

/** Oldest first. Entries at the same instant put a closing stage last. */
export function sortUpdates(rows) {
  return [...rows].sort((a, b) => Date.parse(a.postedAt) - Date.parse(b.postedAt) || Number(isFinalStage(a.stage)) - Number(isFinalStage(b.stage)));
}

/**
 * The resolvedAt the timeline implies. A timeline ending in Resolved or Completed
 * closes at the first of those closing entries. A later non-closing entry reopens it.
 */
export function syncResolvedAt(resolvedAt, rows) {
  const sorted = sortUpdates(rows);
  let i = sorted.length;
  while (i > 0 && isFinalStage(sorted[i - 1].stage)) i -= 1;
  if (i < sorted.length) return sorted[i].postedAt;
  const last = sorted[sorted.length - 1];
  if (resolvedAt && last && Date.parse(last.postedAt) > Date.parse(resolvedAt)) return null;
  return resolvedAt;
}

/**
 * Newest first. The incident's own message opens it; with no message, the first
 * posted update opens it instead. A resolved incident whose timeline does not end
 * in a closing stage gains one from resolvedAt.
 */
export function buildTimeline(incident) {
  const maintenance = incident.severity === "maintenance";
  const rows = sortUpdates(incident.updates ?? []);
  const entries = [];
  if (incident.message || rows.length === 0) {
    entries.push({
      label: stageLabel(maintenance ? "scheduled" : "investigating"),
      body: incident.message ?? `${SEVERITY_LABEL[incident.severity] ?? "Issue"} reported.`,
      at: incident.startedAt,
    });
  }
  for (const row of rows) entries.push({ label: stageLabel(row.stage), body: row.message, at: row.postedAt });
  const last = rows[rows.length - 1];
  if (incident.resolvedAt && !(last && isFinalStage(last.stage))) {
    entries.push({
      label: stageLabel(maintenance ? "completed" : "resolved"),
      body: maintenance ? "The scheduled maintenance has been completed." : "This issue has been resolved.",
      at: incident.resolvedAt,
    });
  }
  return entries.reverse();
}
