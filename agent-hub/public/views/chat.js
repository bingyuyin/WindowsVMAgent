import { del, get, patch, post } from "../lib/api.js";
import { chip, compactNumber, confirmDialog, h, relTime, setContent, spinner, toast, watchUserToggles } from "../lib/dom.js";
import { renderDiff, renderMarkdown } from "../lib/markdown.js";
import { dropChat, state, subscribe, upsertChat } from "../lib/store.js";
import { taskPicker } from "../lib/taskPicker.js";
import { loadModels, modelOptions } from "./models.js";

/** The choices a new chat starts with: the ones used last time. */
const PREFS = { model: "agent-hub.chat-model", repo: "agent-hub.chat-repo", access: "agent-hub.chat-access" };
const ACCESS = {
  ask: {
    label: "Ask before changes",
    help: "The agent reads the workspace freely and asks you before it changes a file or runs a command that can change something.",
  },
  "read-only": { label: "Read-only", help: "The agent reads files and runs read-only commands; it cannot change anything." },
  "allow-all": {
    label: "Allow everything",
    help: "The agent never asks: it changes files and runs any command on its own, also commands that push, discard changes, delete folders or use files outside the workspace. Use it only for work you trust.",
  },
};
const ALLOW_ALL = { edits: "Allow all edits in this chat", commands: "Allow all commands in this chat" };
const APPROVAL_STATUS = { allowed: ["Allowed", "success"], denied: ["Denied", "danger"], cancelled: ["Cancelled", "neutral"] };

const pref = (key) => {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
};
const savePref = (key, value) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Private mode: the choice is just not remembered.
  }
};

/** Live chat: the chats on the left; a new chat or a conversation on the right. */
export function chatView(root, { params }) {
  const chatId = params?.[0] ?? null;
  // A new chat about one of the hub's tasks (the task page's "Chat about this task"): #/chat?task=T-001.
  const taskId = new URLSearchParams(params?.[1] ?? "").get("task")?.trim() || null;
  const list = h("nav", { class: "chat-list", "aria-label": "Chats" });
  const main = h("section", { class: "chat-main" });
  root.append(
    h(
      "div",
      { class: "chat-layout" },
      h("aside", { class: "chat-sidebar" }, h("a", { class: "btn btn-primary btn-block", href: "#/chat" }, "+ New chat"), list),
      main,
    ),
  );
  // Chats change many times a second while an agent works: the list is drawn once per frame.
  let listFrame = 0;
  const unsubscribe = subscribe((kind) => {
    if (kind === "chats" && !listFrame) listFrame = requestAnimationFrame(renderList);
  });
  renderList();
  const closeConversation = chatId ? openChat(main, chatId) : newChat(main, taskId);
  return () => {
    cancelAnimationFrame(listFrame);
    unsubscribe();
    closeConversation();
  };

  function renderList() {
    listFrame = 0;
    const chats = [...state.chats].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    setContent(
      list,
      chats.length
        ? chats.map((chat) =>
            h(
              "a",
              { class: `chat-list-item ${chat.id === chatId ? "active" : ""}`, href: `#/chat/${chat.id}`, "aria-current": chat.id === chatId ? "page" : null },
              h(
                "div",
                { class: "chat-list-title" },
                chat.status === "running" ? h("span", { class: "chat-dot", title: "Answering" }) : null,
                h("span", { class: "ellipsis" }, chat.title),
              ),
              h("div", { class: "muted small ellipsis" }, `${chat.repoName ?? "No workspace"}${chat.task ? ` · ${chat.task.id}` : ""} · ${chat.model} · ${relTime(chat.updatedAt)}`),
              chat.pendingApprovals ? h("span", { class: "chip chip-attention" }, "Needs your approval") : null,
            ),
          )
        : h("p", { class: "muted small chat-list-empty" }, "No chats yet."),
    );
  }
}

/** Chats about the chosen task that a new chat offers to continue (the list on the left has them all). */
const TASK_CHATS_SHOWN = 4;
const NEW_CHAT_PLACEHOLDER = "Ask Copilot anything… (Enter to send, Shift+Enter for a new line)";
/**
 * How many items of a conversation (messages, tool calls, approvals) the page shows at first, and adds each time the
 * user asks for earlier ones. A page holding thousands of them took up to a second to lay out after each keystroke.
 */
const CHAT_WINDOW = 150;

/**
 * A chat that has not started yet: workspace, access, task and model, then the first message. `taskId`: the task it
 * is about, picked from the start (with its repository as the workspace).
 */
function newChat(main, taskId = null) {
  const modelSelect = h("select", { class: "input input-sm", "aria-label": "Model", title: "Model" });
  const repoSelect = h("select", { class: "input" });
  const accessSelect = h(
    "select",
    { class: "input" },
    Object.entries(ACCESS).map(([value, { label }]) => h("option", { value }, label)),
  );
  const repoHelp = h("small", { class: "muted" });
  const accessHelp = h("small", { class: "muted" });
  const taskHelp = h("small", { class: "muted" });
  const taskChats = h("div", { class: "chat-task-chats", hidden: true });
  let chosenTask = null;
  // The task the chat was opened for when the hub does not have it (it was deleted, or the link is wrong).
  let missingTask = null;
  const picker = taskPicker({ onChange: chooseTask });
  const text = composerInput(NEW_CHAT_PLACEHOLDER);
  const sendButton = h("button", { class: "btn btn-primary", type: "submit" }, "Send");
  const form = h("form", { class: "chat-composer", onsubmit: start }, text, h("div", { class: "chat-toolbar" }, modelSelect, h("span", { class: "grow" }), sendButton));
  text.addEventListener("keydown", sendOnEnter(form));
  setContent(
    main,
    h(
      "div",
      { class: "chat-header" },
      h(
        "div",
        { class: "grow" },
        h("h1", {}, "New chat"),
        h(
          "p",
          { class: "muted small" },
          "Chat live with a Copilot agent. Pick a model and, if the agent should work on code, one of your registered repositories. To ask about one of the hub's tasks, pick it as the task context.",
        ),
      ),
    ),
    h(
      "div",
      { class: "chat-setup" },
      h("label", { class: "field" }, h("span", { class: "field-label" }, "Workspace (optional)"), repoSelect, repoHelp),
      h("label", { class: "field" }, h("span", { class: "field-label" }, "Access"), accessSelect, accessHelp),
      h(
        "div",
        { class: "field chat-setup-task", role: "group", "aria-labelledby": "chat-task-label" },
        h("span", { class: "field-label", id: "chat-task-label" }, "Task context (optional)"),
        picker.element,
        taskHelp,
        taskChats,
      ),
    ),
    h(
      "div",
      { class: "chat-messages" },
      h(
        "div",
        { class: "chat-empty muted" },
        h("p", {}, "Ask about the code, have the agent explain, find or fix something, or just think out loud with it."),
        h("p", { class: "small" }, "The answer streams in as the agent writes it; you see each file it reads and command it runs."),
      ),
    ),
    form,
  );

  const savedRepo = pref(PREFS.repo);
  setContent(
    repoSelect,
    h("option", { value: "" }, "No workspace (an empty folder of its own)"),
    state.repos.map((repo) => h("option", { value: repo.id, selected: repo.id === savedRepo }, `${repo.name} — ${repo.path}`)),
  );
  // Allow everything is picked for each chat: a new chat never starts with it (an older page may have saved it).
  const savedAccess = pref(PREFS.access);
  accessSelect.value = ACCESS[savedAccess] && savedAccess !== "allow-all" ? savedAccess : "ask";
  const describe = () => {
    const repo = state.repos.find((candidate) => candidate.id === repoSelect.value);
    repoHelp.textContent = repo
      ? `The agent works in ${repo.path}: your own checkout, not a copy.`
      : state.repos.length
        ? "The agent gets an empty folder of its own. Pick a repository for questions and changes about its code."
        : "The agent gets an empty folder of its own. Register a repository to chat about its code.";
    accessHelp.textContent = ACCESS[accessSelect.value].help;
    accessHelp.classList.toggle("chat-access-warning", accessSelect.value === "allow-all");
    const task = chosenTask ? (state.tasks.get(chosenTask.id) ?? chosenTask) : null;
    taskHelp.textContent = task
      ? `The agent answers from ${task.id}: its request, plan, results, review comments, documents, code changes and history.${
          task.branch && repo && repo.id === task.repoId ? ` In ${repo.name} it can also read the task's branch ${task.branch}.` : ""
        }`
      : missingTask
        ? `Task ${missingTask} is not in the hub (it may have been deleted). Pick another task, or chat without one.`
        : "Pick one of the hub's tasks to ask about it: the agent then answers from the task's request, plan, results, review comments, documents, code changes and history.";
    taskHelp.classList.toggle("chat-task-missing", !task && Boolean(missingTask));
    text.placeholder = task ? `Ask about ${task.id}… (Enter to send, Shift+Enter for a new line)` : NEW_CHAT_PLACEHOLDER;
    renderTaskChats();
  };
  repoSelect.addEventListener("change", describe);
  accessSelect.addEventListener("change", describe);
  const opened = taskId ? state.tasks.get(taskId) : null;
  if (opened) {
    picker.set(opened);
    chooseTask(opened);
  } else {
    missingTask = taskId;
    describe();
  }
  const unsubscribe = subscribe((kind) => {
    if (kind === "chats") renderTaskChats();
  });
  fillModels(modelSelect, pref(PREFS.model) || state.settings?.authorModel, sendButton);
  text.focus();
  return () => {
    unsubscribe();
    picker.close();
  };

  function chooseTask(task) {
    chosenTask = task;
    missingTask = null;
    // The task's repository is the natural workspace: there the agent can also read the task's branch.
    if (task && state.repos.some((repo) => repo.id === task.repoId)) repoSelect.value = task.repoId;
    describe();
  }

  /** The chats already about the chosen task: continuing one keeps what was said there. */
  function renderTaskChats() {
    const chats = chosenTask
      ? state.chats.filter((chat) => chat.task?.id === chosenTask.id).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      : [];
    taskChats.hidden = !chats.length;
    setContent(
      taskChats,
      chats.length
        ? [
            h("span", { class: "muted small" }, `Or continue ${chats.length === 1 ? "your chat" : `one of your ${chats.length} chats`} about ${chosenTask.id}:`),
            ...chats.slice(0, TASK_CHATS_SHOWN).map((chat) =>
              h(
                "a",
                {
                  class: "chip chip-outline chat-task-chip",
                  href: `#/chat/${chat.id}`,
                  title: `${chat.title}\n${chat.repoName ?? "No workspace"} · ${chat.model} · ${relTime(chat.updatedAt)}`,
                },
                chat.title,
              ),
            ),
            chats.length > TASK_CHATS_SHOWN ? h("span", { class: "muted small" }, `and ${chats.length - TASK_CHATS_SHOWN} more in the list`) : null,
          ]
        : null,
    );
  }

  async function start(event) {
    event.preventDefault();
    const message = text.value;
    if (!message.trim()) {
      text.focus();
      return;
    }
    if (!modelSelect.value) {
      toast("Choose a model first", "error");
      return;
    }
    sendButton.disabled = true;
    try {
      const chat = await post("/api/chats", {
        model: modelSelect.value,
        repoId: repoSelect.value || undefined,
        access: accessSelect.value,
        taskId: chosenTask?.id,
        text: message,
      });
      savePref(PREFS.model, modelSelect.value);
      savePref(PREFS.repo, repoSelect.value);
      if (accessSelect.value !== "allow-all") savePref(PREFS.access, accessSelect.value);
      location.hash = `#/chat/${chat.id}`;
    } catch (error) {
      toast(error.message, "error");
      sendButton.disabled = false;
    }
  }
}

/** A conversation, kept live by the chat's own stream. Returns the function that closes it. */
function openChat(main, chatId) {
  const url = `/api/chats/${encodeURIComponent(chatId)}`;
  let chat = null;
  let closed = false;
  /** The task title the header shows. */
  let shownTaskTitle = null;
  /** The element of each item shown, and of each answer still streaming (by message id). */
  const elements = new Map();
  const streams = new Map();
  /** The first item the page shows: earlier ones join the page when the user asks for them. */
  let firstShown = 0;
  /** The page keeps the end of the conversation in view until the user scrolls away from it. */
  let following = true;
  /** Where the page last scrolled to by itself: that scroll is not the user's. */
  let autoScrollTop = -1;
  /**
   * The page changes at most once per frame: the answers streamed since the last frame, then the scroll to the end.
   * Reading the layout after each change instead laid out the whole conversation many times a second.
   */
  let frame = 0;
  const changedStreams = new Set();
  /** When the answers streaming may be shown again (see flush). */
  let streamsDueAt = 0;
  const title = h("h1", { class: "chat-title ellipsis" });
  const meta = h("div", { class: "row wrap chat-meta" });
  const earlierButton = h("button", { class: "btn btn-sm btn-ghost", type: "button", onclick: showEarlier });
  const earlier = h("div", { class: "chat-earlier", hidden: true }, earlierButton);
  const messages = h("div", { class: "chat-messages chat-log", role: "log", "aria-live": "polite", onscroll: onScroll }, spinner("Loading the chat…"));
  // A diff the user opens to read stops the page from following, unless the end is still in view.
  watchUserToggles(
    messages,
    () => (following = false),
    () => (following = atEnd()),
  );
  const working = h("div", { class: "chat-working" });
  const text = composerInput("Message the agent… (Enter to send, Shift+Enter for a new line)");
  const modelSelect = h("select", { class: "input input-sm", "aria-label": "Model", title: "Model (from the next message)", onchange: () => update({ model: modelSelect.value }) });
  const accessSelect = h(
    "select",
    {
      class: "input input-sm",
      "aria-label": "Access",
      // Allowing everything is confirmed first.
      onchange: () => (accessSelect.value === "allow-all" ? allowEverything() : update({ access: accessSelect.value })),
    },
    Object.entries(ACCESS).map(([value, { label }]) => h("option", { value }, label)),
  );
  const sendButton = h("button", { class: "btn btn-primary", type: "submit" }, "Send");
  const stopButton = h("button", { class: "btn btn-danger-outline", type: "button", hidden: true, onclick: stop }, "Stop");
  const picker = taskPicker({ compact: true, onChange: (task) => update({ taskId: task ? task.id : null }) });
  const form = h(
    "form",
    { class: "chat-composer", onsubmit: send },
    text,
    h("div", { class: "chat-toolbar" }, modelSelect, accessSelect, picker.element, h("span", { class: "grow" }), stopButton, sendButton),
  );
  text.addEventListener("keydown", sendOnEnter(form));
  setContent(
    main,
    h(
      "div",
      { class: "chat-header" },
      h("div", { class: "grow chat-heading" }, title, meta),
      h(
        "div",
        { class: "row" },
        h("button", { class: "btn btn-sm btn-ghost", type: "button", onclick: rename }, "Rename"),
        h("button", { class: "btn btn-sm btn-ghost-danger", type: "button", onclick: remove }, "Delete"),
      ),
    ),
    messages,
    form,
  );

  const source = new EventSource(`${url}/stream`);
  source.onmessage = (event) => {
    const data = JSON.parse(event.data);
    switch (data.type) {
      case "chat":
        load(data.chat, data.streaming);
        break;
      case "meta":
        if (chat) applyMeta(data.chat);
        break;
      case "item":
        if (chat) upsertItem(data.item);
        break;
      case "delta":
        if (chat) onDelta(data.messageId, data.text);
        break;
    }
  };
  source.onerror = () => {
    if (chat || closed) return;
    // The stream reconnects by itself; a chat that does not exist never loads.
    get(url).catch((error) => {
      if (error.status === 404) gone("This chat does not exist; it may have been deleted.");
    });
  };
  const unsubscribe = subscribe((kind, payload) => {
    if (kind === "chats" && payload?.removed === chatId) gone("This chat was deleted.");
    // The chat's task was renamed.
    if (kind === "tasks" && chat?.task && liveTaskTitle(chat.task) !== shownTaskTitle) renderMeta();
  });
  fillModels(modelSelect, null, null).then(() => chat && renderMeta());
  text.focus();
  return close;

  function close() {
    closed = true;
    source.close();
    unsubscribe();
    picker.close();
    cancelAnimationFrame(frame);
  }

  function gone(message) {
    close();
    setContent(main, h("div", { class: "chat-empty" }, h("p", {}, message), h("a", { class: "btn", href: "#/chat" }, "Start a new chat")));
  }

  /** The whole chat (when the stream connects or reconnects): the latest part of its conversation. */
  function load(full, streaming) {
    chat = full;
    elements.clear();
    streams.clear();
    changedStreams.clear();
    firstShown = Math.max(0, full.items.length - CHAT_WINDOW);
    setContent(messages, earlier, full.items.slice(firstShown).map((item) => track(item, renderItem(item))), working);
    renderEarlier();
    for (const [messageId, textSoFar] of Object.entries(streaming ?? {})) onDelta(messageId, textSoFar);
    renderMeta();
    following = true;
    schedule();
  }

  function track(item, element) {
    elements.set(item.id, element);
    return element;
  }

  function renderEarlier() {
    earlier.hidden = firstShown === 0;
    earlierButton.textContent = `Show earlier (${firstShown})`;
    earlierButton.title = `The page shows the latest part of this conversation; ${firstShown} earlier messages and tool calls are not shown.`;
  }

  /** Adds the part of the conversation before what the page shows, keeping in view what the user was looking at. */
  function showEarlier() {
    if (!chat || !firstShown) return;
    const from = Math.max(0, firstShown - CHAT_WINDOW);
    const fromBottom = messages.scrollHeight - messages.scrollTop;
    earlier.after(...chat.items.slice(from, firstShown).map((item) => track(item, renderItem(item))));
    firstShown = from;
    renderEarlier();
    messages.scrollTop = messages.scrollHeight - fromBottom;
  }

  /** While the page follows a long conversation, what is far above leaves it (Show earlier brings it back). */
  function trim() {
    if (chat.items.length - firstShown <= 2 * CHAT_WINDOW) return;
    const to = chat.items.length - CHAT_WINDOW;
    for (const item of chat.items.slice(firstShown, to)) {
      elements.get(item.id)?.remove();
      elements.delete(item.id);
    }
    firstShown = to;
    renderEarlier();
  }

  function onScroll() {
    // The user's scrolling decides whether the page follows: back at the end, it does again. A scroll that ends where
    // the page last scrolled to by itself is the page's own, also if the conversation grew since.
    const own = Math.abs(messages.scrollTop - autoScrollTop) <= 1;
    if (own && following) return;
    if (atEnd()) following = true;
    else if (!own) following = false;
  }

  function atEnd() {
    return messages.scrollHeight - messages.scrollTop - messages.clientHeight < 80;
  }

  function schedule() {
    if (!frame && !closed) frame = requestAnimationFrame(flush);
  }

  function flush() {
    frame = 0;
    const started = performance.now();
    // A long answer takes long to show again: it is shown at most a third of the time, so typing stays quick meanwhile.
    const showStreams = changedStreams.size > 0 && started >= streamsDueAt;
    if (showStreams) {
      for (const stream of changedStreams) setContent(stream.body, renderMarkdown(stream.text));
      changedStreams.clear();
    }
    if (following) {
      // Trimmed right before the page scrolls to the end, so no scroll in between looks like the user's.
      if (chat) trim();
      messages.scrollTop = messages.scrollHeight;
      autoScrollTop = messages.scrollTop;
    }
    if (showStreams) streamsDueAt = performance.now() + 2 * (performance.now() - started);
    if (changedStreams.size) schedule();
  }

  function applyMeta(summary) {
    // The summary has every field of the chat but its conversation; fields it lacks were removed (a task, an activity).
    const { messages: _count, lastMessage: _last, pendingApprovals: _pending, ...fields } = summary;
    chat = { ...fields, items: chat.items };
    renderMeta();
  }

  function renderMeta() {
    const running = chat.status === "running";
    title.textContent = chat.title;
    const tokens = (chat.usage?.inputTokens ?? 0) + (chat.usage?.outputTokens ?? 0);
    shownTaskTitle = chat.task ? liveTaskTitle(chat.task) : null;
    setContent(
      meta,
      chip(chat.repoName ? `Workspace: ${chat.repoName}` : "No workspace", "outline", chat.workspace),
      chat.task
        ? h(
            "a",
            {
              class: "chip chip-info-soft chat-task-chip",
              href: `#/tasks/${encodeURIComponent(chat.task.id)}`,
              title: `The agent answers from task ${chat.task.id}: ${shownTaskTitle}. Click to open the task.`,
            },
            `Task: ${chat.task.id} · ${shownTaskTitle}`,
          )
        : null,
      chat.access === "allow-all"
        ? allowance("Everything allowed", { access: "ask" }, "warning")
        : [
            chat.allowed?.edits ? allowance("Edits allowed", { allowed: { edits: false } }) : null,
            chat.allowed?.commands ? allowance("Commands allowed", { allowed: { commands: false } }) : null,
          ],
      tokens ? h("span", { class: "muted small", title: `${chat.usage.inputTokens} in / ${chat.usage.outputTokens} out` }, `${compactNumber(tokens)} tokens`) : null,
    );
    if (![...modelSelect.options].some((option) => option.value === chat.model)) modelSelect.append(h("option", { value: chat.model }, chat.model));
    modelSelect.value = chat.model;
    accessSelect.value = chat.access;
    picker.set(chat.task ?? null);
    sendButton.hidden = running;
    stopButton.hidden = !running;
    working.hidden = !running;
    setContent(working, running ? spinner(chat.activity || "Thinking…") : null);
    // The "working" line ends the conversation: keep it in view too.
    schedule();
  }

  /** What the user allowed for the rest of the chat, with a button to be asked again (`revoke`: the change that does it). */
  function allowance(label, revoke, tone = "attention") {
    return h(
      "span",
      { class: `chip chip-${tone}` },
      label,
      h("button", { class: "chip-x", type: "button", title: "Ask me again", "aria-label": `Stop: ${label}`, onclick: () => update(revoke) }, "×"),
    );
  }

  /** The agent stops asking: the chat allows everything it does (once the user confirms). */
  async function allowEverything() {
    const confirmed = await confirmDialog({
      title: "Allow everything in this chat?",
      body: h(
        "div",
        { class: "stack" },
        h("p", {}, "The agent stops asking: it changes files and runs any command on its own, also commands that push, discard changes, delete folders or use files outside the workspace."),
        h("p", { class: "muted small" }, "Requests waiting for you now are allowed too. To be asked again, switch the access back to Ask before changes, or click × on Everything allowed."),
      ),
      confirmText: "Allow everything",
      danger: true,
    });
    if (closed || !chat) return;
    if (confirmed) await update({ access: "allow-all" });
    else accessSelect.value = chat.access;
  }

  function upsertItem(item) {
    const index = chat.items.findIndex((candidate) => candidate.id === item.id);
    if (index >= 0) chat.items[index] = item;
    else chat.items.push(item);
    const existing = elements.get(item.id);
    const stream = item.messageId ? streams.get(item.messageId) : null;
    // An earlier item the page does not show: only its record changes.
    if (!existing && !stream && index >= 0 && index < firstShown) return;
    const element = renderItem(item);
    if (existing) existing.replaceWith(element);
    else if (stream) stream.element.replaceWith(element);
    else messages.insertBefore(element, working);
    if (stream) {
      streams.delete(item.messageId);
      changedStreams.delete(stream);
    }
    elements.set(item.id, element);
    schedule();
  }

  /** Text of an answer as it streams (shown with the page's next frame). */
  function onDelta(messageId, delta) {
    let stream = streams.get(messageId);
    if (!stream) {
      const body = h("div", { class: "chat-bubble" });
      stream = { element: h("div", { class: "chat-msg chat-assistant streaming" }, body), body, text: "" };
      streams.set(messageId, stream);
      messages.insertBefore(stream.element, working);
    }
    stream.text += delta;
    changedStreams.add(stream);
    schedule();
  }

  function renderItem(item) {
    switch (item.kind) {
      case "user":
        return h("div", { class: "chat-msg chat-user" }, h("div", { class: "chat-bubble" }, item.text));
      case "assistant":
        return h(
          "div",
          { class: "chat-msg chat-assistant" },
          h("div", { class: "chat-bubble" }, renderMarkdown(item.text), item.model ? h("div", { class: "chat-msg-meta muted small" }, item.model) : null),
        );
      case "tool": {
        const tool = item.tool;
        return h(
          "div",
          { class: `chat-tool ${tool.status}` },
          h("span", { class: "chat-tool-icon", "aria-hidden": "true" }, tool.status === "running" ? h("span", { class: "spinner" }) : tool.status === "done" ? "✓" : "✗"),
          h("span", { class: "mono ellipsis", title: tool.label }, tool.label),
          tool.error ? h("span", { class: "chat-tool-error ellipsis", title: tool.error }, tool.error) : null,
        );
      }
      case "approval":
        return approvalCard(item);
      case "error":
        return h("div", { class: "callout callout-danger chat-note" }, item.text);
      default:
        return h("div", { class: "chat-info muted small" }, item.text);
    }
  }

  function approvalCard(item) {
    const approval = item.approval;
    const pending = approval.status === "pending";
    const [statusLabel, statusClass] = APPROVAL_STATUS[approval.status] ?? ["Waiting for you", "attention"];
    const buttons = pending
      ? [
          h("button", { class: "btn btn-sm btn-primary", type: "button", onclick: () => decide("allow") }, "Allow"),
          approval.allowAll ? h("button", { class: "btn btn-sm", type: "button", onclick: () => decide("allow-all") }, ALLOW_ALL[approval.allowAll]) : null,
          chat.access === "ask"
            ? h("button", { class: "btn btn-sm", type: "button", title: "Stop asking: allow everything the agent does in this chat", onclick: allowEverything }, "Allow everything in this chat")
            : null,
          h("button", { class: "btn btn-sm btn-danger-outline", type: "button", onclick: () => decide("deny") }, "Deny"),
        ].filter(Boolean)
      : [];
    return h(
      "div",
      { class: `chat-approval ${approval.status}` },
      h("div", { class: "chat-approval-head" }, h("strong", {}, approval.title), chip(statusLabel, statusClass)),
      approval.intention ? h("div", { class: "muted small" }, approval.intention) : null,
      approval.detail && approval.kind === "command" ? h("pre", { class: "chat-command" }, approval.detail) : null,
      approval.detail && (approval.kind === "read" || approval.kind === "tool") ? h("pre", { class: "chat-command" }, approval.detail) : null,
      approval.warning ? h("div", { class: "callout callout-warning small" }, approval.warning, " You approve it on its own, even when you allowed all commands.") : null,
      approval.diff ? h("details", { class: "chat-diff", open: pending }, h("summary", { class: "small" }, "The change"), renderDiff(withFileHeader(approval))) : null,
      buttons.length ? h("div", { class: "row wrap" }, buttons) : null,
    );

    async function decide(decision) {
      for (const button of buttons) button.disabled = true;
      try {
        applyMeta(await post(`${url}/approvals/${encodeURIComponent(item.id)}`, { decision }));
      } catch (error) {
        toast(error.message, "error");
        for (const button of buttons) button.disabled = false;
      }
    }
  }

  async function send(event) {
    event.preventDefault();
    if (!chat || chat.status === "running") return;
    const message = text.value;
    if (!message.trim()) return;
    sendButton.disabled = true;
    try {
      await post(`${url}/messages`, { text: message });
      text.value = "";
      // The user wants to see their message and the answer to it.
      following = true;
      schedule();
    } catch (error) {
      toast(error.message, "error");
    } finally {
      sendButton.disabled = false;
      text.focus();
    }
  }

  async function stop() {
    stopButton.disabled = true;
    try {
      applyMeta(await post(`${url}/stop`, {}));
    } catch (error) {
      toast(error.message, "error");
    } finally {
      stopButton.disabled = false;
    }
  }

  async function update(fields) {
    try {
      const summary = await patch(url, fields);
      if (chat) applyMeta(summary);
      upsertChat(summary);
    } catch (error) {
      toast(error.message, "error");
      if (chat) renderMeta();
    }
  }

  async function rename() {
    if (!chat) return;
    const input = h("input", { class: "input", type: "text", maxlength: "200", value: chat.title, "aria-label": "Chat title" });
    const dialog = confirmDialog({ title: "Rename chat", body: input, confirmText: "Rename" });
    input.focus();
    input.select();
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") document.querySelector(".modal .btn-primary")?.click();
    });
    if (!(await dialog) || !input.value.trim() || input.value.trim() === chat.title) return;
    await update({ title: input.value.trim() });
  }

  async function remove() {
    if (!chat) return;
    const confirmed = await confirmDialog({
      title: "Delete this chat?",
      body: h(
        "p",
        {},
        chat.repoId
          ? "The conversation is deleted. Changes the agent made in the repository stay as they are."
          : "The conversation and the chat's own folder are deleted.",
      ),
      confirmText: "Delete chat",
      danger: true,
    });
    if (!confirmed) return;
    try {
      await del(url);
      dropChat(chatId);
      location.hash = "#/chat";
    } catch (error) {
      toast(error.message, "error");
    }
  }
}

function composerInput(placeholder) {
  return h("textarea", { class: "input", rows: "3", placeholder, "aria-label": "Message" });
}

/** The title of a chat's task as the hub has it now (the chat's own copy is updated only with its next message). */
function liveTaskTitle(ref) {
  return state.tasks.get(ref.id)?.title ?? ref.title;
}

/** The runtime's diff of one file, with the header that makes the diff view name the file. */
function withFileHeader(approval) {
  if (approval.diff.startsWith("diff --git") || !approval.detail) return approval.diff;
  return `diff --git a/${approval.detail} b/${approval.detail}\n${approval.diff}`;
}

/** Enter sends the message; Shift+Enter starts a new line. */
function sendOnEnter(form) {
  return (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    form.requestSubmit();
  };
}

/** The account's models, with the given one (or the first enabled) selected. */
async function fillModels(select, preferred, submitButton) {
  try {
    const models = await loadModels();
    const enabled = models.filter((model) => model.policy !== "disabled");
    const selected = enabled.some((model) => model.id === preferred) ? preferred : enabled[0]?.id;
    setContent(select, modelOptions(models, selected));
    if (selected) select.value = selected;
    if (submitButton && !enabled.length) submitButton.disabled = true;
  } catch (error) {
    toast(`Could not load models: ${error.message}`, "error");
  }
}
