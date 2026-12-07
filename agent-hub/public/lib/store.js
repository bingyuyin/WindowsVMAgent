// Shared client state, kept current by the global Server-Sent Events stream.
export const state = {
  auth: null,
  settings: null,
  /** The hub's version, commit and UI fingerprint when this page was loaded (GET /api/health). */
  build: null,
  repos: [],
  tasks: new Map(),
  /** The to-do list (GET /api/todos), kept current by the global stream. */
  todos: [],
  /** Live chats without their conversations (GET /api/chats), kept current by the global stream. */
  chats: [],
  /** Recent manager <-> sub-agent messages (oldest first). */
  comm: [],
  /** Manager monitoring info: { monitorIntervalSec, lastCheckAt, startedAt }. */
  manager: null,
  connected: false,
};

const COMM_LIMIT = 600;
const listeners = new Set();

export function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notify(kind, payload) {
  for (const listener of [...listeners]) {
    try {
      listener(kind, payload);
    } catch (error) {
      console.error(error);
    }
  }
}

/** Adds manager messages, ignoring ones already known (by sequence number). */
export function mergeComm(entries) {
  const known = new Set(state.comm.map((entry) => entry.seq));
  const added = entries.filter((entry) => !known.has(entry.seq));
  if (!added.length) return added;
  state.comm = [...state.comm, ...added].sort((a, b) => a.seq - b.seq).slice(-COMM_LIMIT);
  return added;
}

export const needsModels = () => !state.settings?.authorModel || !state.settings?.reviewerModel;

/** Puts a to-do the hub returned into the list (adding or replacing it). */
export function upsertTodo(todo) {
  const index = state.todos.findIndex((candidate) => candidate.id === todo.id);
  state.todos = index >= 0 ? state.todos.map((candidate, i) => (i === index ? todo : candidate)) : [...state.todos, todo];
  notify("todos");
}

export function dropTodo(id) {
  state.todos = state.todos.filter((todo) => todo.id !== id);
  notify("todos");
}

/** Puts a chat (without its conversation) the hub sent into the list. */
export function upsertChat(chat) {
  const index = state.chats.findIndex((candidate) => candidate.id === chat.id);
  state.chats = index >= 0 ? state.chats.map((candidate, i) => (i === index ? chat : candidate)) : [...state.chats, chat];
  notify("chats");
}

export function dropChat(id) {
  if (!state.chats.some((chat) => chat.id === id)) return;
  state.chats = state.chats.filter((chat) => chat.id !== id);
  notify("chats", { removed: id });
}
