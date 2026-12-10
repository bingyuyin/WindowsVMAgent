import { del, get, patch, post } from "../lib/api.js";
import { confirmDialog, h, relTime, setContent, spinner, toast } from "../lib/dom.js";
import { standardsView } from "../lib/standards.js";
import { notify, state, subscribe } from "../lib/store.js";

export function reposView(root) {
  let mode = "path";
  const list = h("div", { class: "card" });
  const pathInput = h("input", { class: "input", type: "text", placeholder: "C:\\src\\my-repo  or  /home/me/src/my-repo", spellcheck: "false" });
  const urlInput = h("input", { class: "input", type: "text", placeholder: "https://github.com/owner/repo.git", spellcheck: "false" });
  const destInput = h("input", { class: "input", type: "text", placeholder: "Optional – defaults to the hub's data/repos folder", spellcheck: "false" });
  const nameInput = h("input", { class: "input", type: "text", placeholder: "Optional display name" });
  const initGit = h("input", { type: "checkbox" });
  const submitButton = h("button", { class: "btn btn-primary", type: "submit" }, "Register");
  const modeBar = h("div", { class: "seg" });
  const fields = h("div", { class: "stack" });

  root.append(
    h(
      "div",
      { class: "page-header" },
      h("div", {}, h("h1", {}, "Repositories"), h("p", { class: "muted" }, "Register the repositories or folders agents may work on. Each task and each agent gets its own branch and worktree, so several tasks can run on the same repository at once; your checkout is never modified.")),
    ),
    h("form", { class: "card form", onsubmit: submit }, h("h2", { class: "section-title" }, "Register a repository"), modeBar, fields, h("div", { class: "row end" }, submitButton)),
    h("h2", { class: "section-title" }, "Registered repositories"),
    list,
  );

  function renderForm() {
    setContent(
      modeBar,
      [
        ["path", "Local path"],
        ["clone", "Clone from URL"],
      ].map(([id, label]) =>
        h(
          "button",
          {
            type: "button",
            class: `seg-item ${mode === id ? "active" : ""}`,
            onclick: () => {
              mode = id;
              renderForm();
            },
          },
          label,
        ),
      ),
    );
    setContent(
      fields,
      mode === "path"
        ? [
            h("label", { class: "field" }, h("span", { class: "field-label" }, "Local repository or folder path"), pathInput),
            h(
              "label",
              { class: "row small init-git" },
              initGit,
              "If the folder is not a git repository yet, initialize one (git init + an initial commit of its current files) so agents can work on isolated branches.",
            ),
          ]
        : [
            h("label", { class: "field" }, h("span", { class: "field-label" }, "Clone URL (https or ssh)"), urlInput),
            h("label", { class: "field" }, h("span", { class: "field-label" }, "Destination folder"), destInput),
          ],
      h("label", { class: "field" }, h("span", { class: "field-label" }, "Name"), nameInput),
    );
    submitButton.textContent = mode === "path" ? "Register" : "Clone and register";
  }

  async function submit(event) {
    event.preventDefault();
    const body = mode === "path" ? { path: pathInput.value.trim(), initGit: initGit.checked } : { cloneUrl: urlInput.value.trim(), path: destInput.value.trim() || undefined };
    if (!body.path && !body.cloneUrl) {
      toast(mode === "path" ? "Enter a repository path" : "Enter a clone URL", "error");
      return;
    }
    body.name = nameInput.value.trim() || undefined;
    submitButton.disabled = true;
    const label = submitButton.textContent;
    submitButton.textContent = mode === "path" ? "Registering…" : "Cloning…";
    try {
      const repo = await post("/api/repos", body);
      if (!state.repos.some((candidate) => candidate.id === repo.id)) state.repos = [...state.repos, repo];
      notify("repos");
      toast(`Registered ${repo.name}`, "success");
      pathInput.value = urlInput.value = destInput.value = nameInput.value = "";
      initGit.checked = false;
    } catch (error) {
      toast(error.message, "error");
    } finally {
      submitButton.disabled = false;
      submitButton.textContent = label;
    }
  }

  async function remove(repo) {
    const ok = await confirmDialog({
      title: `Unregister ${repo.name}?`,
      body: h("p", {}, "The repository files are not touched; it is only removed from the hub."),
      confirmText: "Unregister",
      danger: true,
    });
    if (!ok) return;
    try {
      await del(`/api/repos/${encodeURIComponent(repo.id)}`);
      state.repos = state.repos.filter((candidate) => candidate.id !== repo.id);
      notify("repos");
    } catch (error) {
      toast(error.message, "error");
    }
  }

  /** Where the repository keeps its coding standards: set them, or let the hub find them. */
  async function editStandards(repo) {
    const text = h("textarea", {
      class: "input mono",
      rows: "5",
      spellcheck: "false",
      "aria-label": "Coding standards locations",
      placeholder: "docs/coding-standards.md\n.github/skills/review-principles/SKILL.md\ndocs/standards/",
      value: (repo.standards ?? []).join("\n"),
    });
    const found = h("div", { class: "repo-standards-found" }, spinner("Finding the repository's coding standards…"));
    get(`/api/repos/${encodeURIComponent(repo.id)}/standards`)
      .then((standards) =>
        setContent(
          found,
          h("p", { class: "muted small" }, "What the hub finds now, with the saved setting, at ", h("span", { class: "mono" }, `${standards.ref} (${standards.sha.slice(0, 10)})`), ":"),
          standardsView(standards),
        ),
      )
      .catch((error) => setContent(found, h("p", { class: "muted small" }, `Could not look: ${error.message}`)));
    const ok = await confirmDialog({
      title: `Coding standards of ${repo.name}`,
      wide: true,
      body: h(
        "div",
        { class: "stack" },
        h(
          "p",
          { class: "small" },
          "Where this repository keeps the coding standards its code reviewer applies. Retrospectives send their coding-standards proposals there, and the hub points its coders and reviewers at them. Leave it empty to let the hub find them: the repository's retro routing skill (which takes precedence over this setting), the files the code reviewer's agent profile names, a standards document such as CODING_STANDARDS.md, or its path-specific instruction files - with none, CODING_STANDARDS.md at the root is proposed.",
        ),
        h("label", { class: "field" }, h("span", { class: "field-label" }, "Files or folders, one per line, relative to the repository's root (end a folder with /)"), text),
        found,
      ),
      confirmText: "Save",
    });
    if (!ok) return;
    try {
      const updated = await patch(`/api/repos/${encodeURIComponent(repo.id)}`, { standards: text.value });
      state.repos = state.repos.map((candidate) => (candidate.id === updated.id ? updated : candidate));
      notify("repos");
      toast(updated.standards?.length ? `Saved the coding standards of ${updated.name}` : `The hub finds the coding standards of ${updated.name}`, "success");
    } catch (error) {
      toast(error.message, "error");
    }
  }

  function renderList() {
    if (!state.repos.length) {
      setContent(list, h("div", { class: "empty muted" }, "No repositories registered yet."));
      return;
    }
    const taskCounts = new Map();
    for (const task of state.tasks.values()) taskCounts.set(task.repoId, (taskCounts.get(task.repoId) ?? 0) + 1);
    setContent(
      list,
      h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          { class: "table" },
          h(
            "thead",
            {},
            h("tr", {}, h("th", {}, "Name"), h("th", {}, "Path"), h("th", {}, "Default branch"), h("th", {}, "Remote"), h("th", {}, "Coding standards"), h("th", { class: "num" }, "Tasks"), h("th", {})),
          ),
          h(
            "tbody",
            {},
            state.repos.map((repo) =>
              h(
                "tr",
                {},
                h("td", {}, h("strong", {}, repo.name), h("div", { class: "muted small" }, `added ${relTime(repo.addedAt)}`)),
                h("td", { class: "mono small break" }, repo.path),
                h("td", { class: "mono small" }, repo.defaultBranch),
                h("td", { class: "mono small break" }, repo.remoteUrl ?? "—"),
                h(
                  "td",
                  { class: "small" },
                  repo.standards?.length ? h("div", { class: "mono break" }, repo.standards.join(", ")) : h("div", { class: "muted" }, "Found by the hub"),
                  h("button", { class: "btn btn-xs", type: "button", onclick: () => editStandards(repo) }, repo.standards?.length ? "Change…" : "Set…"),
                ),
                h("td", { class: "num" }, String(taskCounts.get(repo.id) ?? 0)),
                h("td", { class: "right" }, h("button", { class: "btn btn-sm btn-ghost-danger", onclick: () => remove(repo) }, "Unregister")),
              ),
            ),
          ),
        ),
      ),
    );
  }

  renderForm();
  renderList();
  return subscribe((kind) => (kind === "repos" || kind === "tasks") && renderList());
}
