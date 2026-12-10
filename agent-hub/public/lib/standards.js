import { chip, h } from "./dom.js";

const SOURCE_LABELS = {
  "routing-skill": "Named in the repository's retro routing skill",
  "hub-config": "Set for this repository in Agent Hub (Repositories page)",
  "reviewer-profile": "Named in the code reviewer's agent profile",
  instructions: "The repository's path-specific instruction files (the code reviewer loads them)",
};

const list = (value) => (Array.isArray(value) ? value : []);

/** Where the coding standards came from, in a few words. */
export function standardsSourceLabel(standards) {
  if (SOURCE_LABELS[standards.source]) return SOURCE_LABELS[standards.source];
  return list(standards.locations)[0]?.exists
    ? "The repository's coding-standards document"
    : "None found: CODING_STANDARDS.md at the root is the hub's default (created only if you approve a proposal for it)";
}

/**
 * Where a repository keeps the coding standards its code reviewer applies, and the checks it has (see src/standards.ts).
 * A task's record may come from another hub (Data sync): fields that are not lists are left out.
 */
export function standardsView(standards) {
  const locations = list(standards.locations);
  const checks = standards.checks ?? {};
  const checkFiles = [...list(checks.configs), ...list(checks.pipelines)];
  const via = list(standards.via);
  const reviewerInstructions = list(standards.reviewerInstructions);
  return h(
    "div",
    { class: "standards" },
    h("p", { class: "small" }, h("strong", {}, standardsSourceLabel(standards)), via.length ? h("span", { class: "muted mono" }, ` ${via.join(", ")}`) : null),
    locations.length
      ? h(
          "ul",
          { class: "context-list" },
          locations.map((location) =>
            h(
              "li",
              {},
              h("span", { class: "mono small" }, `${location.path}${location.kind === "folder" ? "/" : ""}`),
              location.skill ? [" ", h("span", { class: "skill-chip" }, location.skill)] : null,
              location.lines ? h("span", { class: "muted small" }, ` · ${location.lines} lines`) : null,
              location.generated ? [" ", chip("generated", "warning", "Generated from other data: a source to check for duplicates, not a file to edit")] : null,
              location.exists ? null : [" ", chip(location.kind === "folder" ? "no folder yet" : "not created yet", "neutral", "Not in the repository at this commit")],
              location.description ? h("div", { class: "muted small" }, location.description) : null,
            ),
          ),
        )
      : null,
    reviewerInstructions.length ? h("p", { class: "small" }, "The code reviewer also loads: ", h("span", { class: "mono" }, reviewerInstructions.join(", "))) : null,
    list(standards.notes).map((note) => h("p", { class: "muted small" }, note)),
    h(
      "p",
      { class: "muted small" },
      checkFiles.length
        ? ["Checks (linters, analyzers, CI): ", h("span", { class: "mono" }, checkFiles.join(", ")), checks.more ? ` and ${checks.more} more` : ""]
        : "No linter, analyzer or CI configuration recognized.",
    ),
  );
}
