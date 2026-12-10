// Retrospective labels, shared by the task page's Retrospective tab and the Retrospectives page.

export const RETRO_STATUS = { running: ["Running", "info"], done: ["Done", "success"], failed: ["Failed", "danger"], cancelled: ["Stopped", "neutral"] };
export const RETRO_SEVERITY = { high: "danger", medium: "warning", low: "neutral" };
export const RETRO_CATEGORIES = {
  navigation: "Navigation",
  checks: "Automated checks",
  standards: "Coding standards",
  "always-loaded": "Always-loaded text",
  "tool-economy": "Tool economy",
  "no-op": "No-op",
  "info-access": "Information access",
};
export const RETRO_TARGETS = [
  ["repo", "Repository", "The repository's agent setup: instruction files, agent profiles, skills, prompt files and the docs agents navigate by"],
  ["ci", "CI checks", "The repository's pipelines, analyzers and checks"],
  ["hub", "Agent Hub", "Agent Hub itself: its skills, the prompts it gives each role, its tools and workflow"],
];
/** How the user decided on a proposal: its label and chip style. */
export const RETRO_DECISION_CHIPS = { accepted: ["Accepted", "success"], deferred: ["Deferred", "warning"], rejected: ["Rejected", "neutral"] };

/** Where a task's retrospective is: its Retrospective tab. */
export const retroHref = (taskId) => `#/tasks/${encodeURIComponent(taskId)}?tab=retro`;

/** A retrospective that is over with proposals the user has not decided on. */
export const needsTriage = (retro) => retro?.status === "done" && retro.undecided > 0;

/**
 * The label a table holds for a value, or undefined: only the table's own keys count, so a value from another hub's
 * data ("constructor", "toString") finds nothing rather than what every object inherits.
 */
export const labelOf = (table, key) => (typeof key === "string" && Object.hasOwn(table, key) ? table[key] : undefined);
