// A searchable picker of the hub's tasks: a button that opens a search box over the task list.
import { chip, h, KIND_LABELS, relTime, setContent, statusInfo } from "./dom.js";
import { state } from "./store.js";
import { matchesSearch, searchTerms } from "./taskSearch.js";

/** Tasks listed at once; a search narrows the rest down. */
const SHOWN = 50;
let pickers = 0;

/**
 * Picks one of the hub's tasks, most recently active first. `onChange` gets the chosen task's summary, or null for
 * "No task". `compact`: a small toolbar button whose list opens upward (above a composer).
 * Returns the element, `set(task)` to show another choice, and `close()`.
 */
export function taskPicker({ value = null, onChange, compact = false } = {}) {
  const id = `task-picker-${++pickers}`;
  let current = value ? { id: value.id, title: value.title } : null;
  /** The listed choices: a task summary, or null for "No task". */
  let choices = [];
  let active = -1;

  const label = h("span", { class: "task-picker-label ellipsis" });
  const button = h(
    "button",
    {
      type: "button",
      class: `${compact ? "btn btn-sm" : "input"} task-picker-button`,
      "aria-haspopup": "listbox",
      "aria-expanded": "false",
      onclick: () => (pop.hidden ? open() : close(true)),
    },
    label,
    h("span", { class: "task-picker-caret", "aria-hidden": "true" }, "▾"),
  );
  const search = h("input", {
    class: "input input-sm",
    type: "search",
    role: "combobox",
    "aria-label": "Search tasks",
    "aria-autocomplete": "list",
    "aria-expanded": "true",
    "aria-controls": `${id}-list`,
    placeholder: "Search by name, ID, repository, branch, type, #PR…",
    autocomplete: "off",
    spellcheck: "false",
    oninput: render,
    onkeydown: onKey,
  });
  const list = h("ul", { class: "task-picker-list", id: `${id}-list`, role: "listbox", "aria-label": "Tasks" });
  const foot = h("div", { class: "task-picker-foot muted small", "aria-live": "polite" });
  const pop = h("div", { class: `task-picker-pop${compact ? " task-picker-up" : ""}`, hidden: true }, search, list, foot);
  const element = h("div", { class: `task-picker${compact ? " task-picker-compact" : ""}` }, button, pop);
  element.addEventListener("focusout", (event) => {
    // Focus moved out of the picker (Tab, or a click on something focusable elsewhere).
    if (event.relatedTarget && !element.contains(event.relatedTarget)) close(false);
  });
  renderLabel();
  return { element, set, close: () => close(false) };

  function set(task) {
    current = task ? { id: task.id, title: task.title } : null;
    renderLabel();
  }

  function renderLabel() {
    const known = current ? state.tasks.get(current.id) : null;
    const title = known?.title ?? current?.title ?? "";
    label.textContent = current ? (compact ? `Task: ${current.id}` : `${current.id} · ${title}`) : compact ? "Task: none" : "No task";
    button.title = current
      ? `The agent answers from task ${current.id} · ${title}${known ? "" : " (no longer in the hub)"}. Click to change.`
      : "Pick one of the hub's tasks for the agent to answer from";
    button.classList.toggle("task-picker-none", !current);
  }

  function open() {
    pop.hidden = false;
    button.setAttribute("aria-expanded", "true");
    search.value = "";
    render();
    search.focus();
    document.addEventListener("pointerdown", onOutside, true);
  }

  function close(focusButton) {
    if (pop.hidden) return;
    pop.hidden = true;
    button.setAttribute("aria-expanded", "false");
    search.removeAttribute("aria-activedescendant");
    document.removeEventListener("pointerdown", onOutside, true);
    if (focusButton) button.focus();
  }

  function onOutside(event) {
    if (!element.isConnected) document.removeEventListener("pointerdown", onOutside, true);
    else if (!element.contains(event.target)) close(false);
  }

  function render() {
    const terms = searchTerms(search.value);
    const tasks = [...state.tasks.values()]
      .filter((task) => matchesSearch(task, terms))
      .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || b.id.localeCompare(a.id, undefined, { numeric: true }));
    choices = [...(terms.length ? [] : [null]), ...tasks.slice(0, SHOWN)];
    setContent(list, choices.map(option));
    foot.textContent = !state.tasks.size
      ? "No tasks yet: tasks you run appear here."
      : !tasks.length
        ? `No task matches “${search.value.trim()}”.`
        : tasks.length > SHOWN
          ? `The ${SHOWN} most recently active of ${tasks.length} tasks; search to find the others.`
          : `${tasks.length} task${tasks.length === 1 ? "" : "s"}`;
    const selected = choices.findIndex((task) => (task?.id ?? null) === (current?.id ?? null));
    active = selected >= 0 ? selected : choices.length ? 0 : -1;
    highlight();
  }

  function option(task, index) {
    const selected = (task?.id ?? null) === (current?.id ?? null);
    const status = task ? statusInfo(task) : null;
    return h(
      "li",
      {
        id: `${id}-option-${index}`,
        class: "task-picker-option",
        role: "option",
        "aria-selected": selected ? "true" : "false",
        // Keeps the focus in the search box, so choosing does not close the list first.
        onpointerdown: (event) => event.preventDefault(),
        onclick: () => choose(task),
        onpointermove: () => {
          if (active === index) return;
          active = index;
          highlight();
        },
      },
      task
        ? [
            h("div", { class: "task-picker-row" }, h("span", { class: "mono task-picker-id" }, task.id), h("span", { class: "task-picker-title ellipsis" }, task.title), chip(status.label, status.cls)),
            h("div", { class: "muted small ellipsis" }, [task.repoName, KIND_LABELS[task.kind], task.updatedAt ? `updated ${relTime(task.updatedAt)}` : ""].filter(Boolean).join(" · ")),
          ]
        : [h("div", { class: "task-picker-row" }, h("span", { class: "task-picker-title" }, "No task")), h("div", { class: "muted small" }, "The agent answers without a task's context.")],
    );
  }

  function onKey(event) {
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp":
        event.preventDefault();
        if (!choices.length) return;
        active = (active + (event.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length;
        highlight();
        break;
      case "Enter":
        // Never submits the form the picker sits in.
        event.preventDefault();
        if (active >= 0) choose(choices[active]);
        break;
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        close(true);
        break;
      case "Tab":
        close(false);
        break;
    }
  }

  function highlight() {
    [...list.children].forEach((item, index) => item.classList.toggle("active", index === active));
    const item = list.children[active];
    if (!item) {
      search.removeAttribute("aria-activedescendant");
      return;
    }
    search.setAttribute("aria-activedescendant", item.id);
    item.scrollIntoView?.({ block: "nearest" });
  }

  function choose(task) {
    const changed = (task?.id ?? null) !== (current?.id ?? null);
    set(task);
    close(true);
    if (changed) onChange?.(task);
  }
}
