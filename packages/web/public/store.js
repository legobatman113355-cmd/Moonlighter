// State and actions. Talks to Supabase through `api`; never touches the DOM.
import {
  backoffDelay,
  needsCount,
  needsYouTasks,
  openEscalations,
  instructionText,
  validatePrompt,
  validateTitle,
  validateTopup,
} from "./logic.js";
import { createPoller } from "./supabase.js";

export const SIDEBAR_KEY = "moonlighter.sidebar";
export const THEME_KEY = "moonlighter.theme";
export const NOT_NOW_KEY = "moonlighter.notNow";
export const DISMISSED_KEY = "moonlighter.dismissed";
export const DRAFT_WAIT_MS = 60_000;
const REMEMBER_MAX = 200;
const EXPIRED_SHOW_MS = 10 * 60_000;
export const TOAST_MS = 4000;
const SESSIONS_EVERY_MS = 5000;
const EVENTS_RUNNING_MS = 3000;
const EVENTS_IDLE_MS = 15_000;
const EVENT_PAGE = 500;

export function errorMessage(error) {
  if (error?.status === 0) return "Can't reach the server";
  if (error?.status === 401) return "Your session ended. Sign in again";
  return typeof error?.status === "number" ? `Something went wrong (HTTP ${error.status})` : "Something went wrong";
}

function readFlag(storage, key) {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function writeFlag(storage, key, value) {
  try {
    storage.setItem(key, value);
  } catch {
    // Not remembered; the choice still holds for this visit.
  }
}

/** A list of ids kept on this device; anything unreadable is an empty list. */
function readIds(storage, key) {
  try {
    const value = JSON.parse(readFlag(storage, key) ?? "[]");
    return Array.isArray(value) ? value.filter((id) => Number.isFinite(id)).slice(-REMEMBER_MAX) : [];
  } catch {
    return [];
  }
}

export function createStore({ api, storage, now = Date.now, isOnline = () => true, isCompact = () => false }) {
  const state = {
    user: api.isSignedIn() ? api.email() : null,
    route: { name: "home" },
    sessions: [],
    loaded: false,
    events: {},
    lastSeen: {},
    commands: [],
    search: "",
    sidebarOpen: isCompact() ? false : readFlag(storage, SIDEBAR_KEY) !== "closed",
    theme: ["light", "dark"].includes(readFlag(storage, THEME_KEY)) ? readFlag(storage, THEME_KEY) : null,
    connection: { failures: 0, lastOk: 0, online: isOnline() },
    draft: null,
    toasts: [],
    needs: { escalations: [], dones: [], outcomes: [], loaded: false },
    notNow: readIds(storage, NOT_NOW_KEY),
    dismissed: readIds(storage, DISMISSED_KEY),
    replies: {},
    retried: [],
  };
  const listeners = new Set();
  const inflight = new Set();
  const deleting = new Set();
  const loading = new Map();
  let leaving = false;
  let toastId = 0;
  let draftTimer = null;
  let pollers = [];

  const emit = () => {
    for (const listener of [...listeners]) listener(state);
  };

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function toast(message, kind = "info") {
    const id = ++toastId;
    state.toasts = [...state.toasts, { id, message, kind }];
    setTimeout(() => dismissToast(id), TOAST_MS);
    emit();
  }

  function dismissToast(id) {
    if (!state.toasts.some((t) => t.id === id)) return;
    state.toasts = state.toasts.filter((t) => t.id !== id);
    emit();
  }

  /** Runs one call and keeps the connection indicator honest. */
  async function tracked(call) {
    try {
      const result = await call();
      state.connection = { ...state.connection, failures: 0, lastOk: now() };
      return result;
    } catch (error) {
      if (error?.status === 0) state.connection = { ...state.connection, failures: state.connection.failures + 1 };
      throw error;
    } finally {
      emit();
    }
  }

  function setOnline(online) {
    state.connection = { ...state.connection, online };
    emit();
    if (online) for (const poller of pollers) poller.kick();
  }

  // ---- derived -------------------------------------------------------------------------------

  const running = () => state.sessions.find((s) => s.status === "running" && !s.deleted_at) ?? null;
  const byId = (id) => state.sessions.find((s) => s.id === id) ?? null;
  const current = () => (state.route.name === "session" ? byId(state.route.id) : null);
  /** The session the budget screen is about: the running one, else the latest. */
  const budgetSession = () => running() ?? state.sessions[0] ?? null;

  // ---- navigation ----------------------------------------------------------------------------

  function navigate(route) {
    state.route = route;
    if (route.name === "session") void loadEvents(route.id).catch(() => {});
    if (route.name === "build" && budgetSession()) void loadEvents(budgetSession().id).catch(() => {});
    for (const poller of pollers) poller.kick();
    emit();
  }

  const goHome = () => navigate({ name: "home" });

  function setSidebar(open) {
    state.sidebarOpen = open;
    if (!isCompact()) writeFlag(storage, SIDEBAR_KEY, open ? "open" : "closed");
    emit();
  }

  function setTheme(theme) {
    state.theme = theme;
    if (theme) writeFlag(storage, THEME_KEY, theme);
    else writeFlag(storage, THEME_KEY, "system");
    emit();
  }

  function setSearch(query) {
    state.search = query;
    emit();
  }

  // ---- reading -------------------------------------------------------------------------------

  function mergeSessions(fresh) {
    const local = new Map(state.sessions.map((s) => [s.id, s]));
    return fresh.map((s) => (inflight.has(s.id) && local.has(s.id) ? local.get(s.id) : s)).filter((s) => !s.deleted_at && !deleting.has(s.id));
  }

  async function loadSessions() {
    const rows = await tracked(() =>
      api.select("sessions", { select: "*", deleted_at: "is.null", order: "started_at.desc", limit: "200" }),
    );
    state.sessions = mergeSessions(rows);
    state.loaded = true;
    if (state.route.name === "session" && !byId(state.route.id)) state.route = { name: "home" };
    resolveDraft();
    emit();
  }

  async function loadCommands() {
    state.commands = await tracked(() => api.select("commands", { select: "*", order: "created_at.desc", limit: "10" }));
    emit();
  }

  async function loadNeeds() {
    const [escalations, dones, outcomes] = await tracked(() =>
      Promise.all([
        api.select("events", { select: "*", kind: "eq.escalation", order: "id.desc", limit: "5" }),
        api.select("events", { select: "*", kind: "eq.escalation-done", order: "id.desc", limit: "10" }),
        api.select("events", { select: "*", kind: "eq.outcome", text: "like.*needs you*", order: "id.desc", limit: "20" }),
      ]),
    );
    state.needs = { escalations, dones, outcomes, loaded: true };
    emit();
  }

  /** One load per session at a time: a second caller shares the first one's answer. */
  function loadEvents(sessionId) {
    if (!loading.has(sessionId)) {
      const load = fetchEvents(sessionId).finally(() => loading.delete(sessionId));
      loading.set(sessionId, load);
    }
    return loading.get(sessionId);
  }

  async function fetchEvents(sessionId) {
    for (let page = 0; page < 10; page++) {
      const last = state.lastSeen[sessionId] ?? 0;
      const rows = await tracked(() =>
        api.select("events", { session_id: `eq.${sessionId}`, id: `gt.${last}`, order: "id.asc", limit: String(EVENT_PAGE) }),
      );
      const known = state.events[sessionId] ?? [];
      const seen = new Set(known.map((e) => e.id));
      const fresh = rows.filter((e) => !seen.has(e.id));
      if (fresh.length > 0) state.events = { ...state.events, [sessionId]: [...known, ...fresh] };
      const top = rows.reduce((max, e) => Math.max(max, e.id), last);
      state.lastSeen = { ...state.lastSeen, [sessionId]: top };
      emit();
      if (rows.length < EVENT_PAGE) return;
    }
  }

  // ---- sessions: rename and delete -----------------------------------------------------------

  async function renameSession(id, raw) {
    const checked = validateTitle(raw);
    if (!checked.ok) return checked;
    const before = state.sessions;
    const target = byId(id);
    if (!target) return { ok: false, error: "That session is gone" };
    if (target.title === checked.title) return { ok: true };
    state.sessions = before.map((s) => (s.id === id ? { ...s, title: checked.title } : s));
    inflight.add(id);
    emit();
    try {
      await tracked(() => api.update("sessions", { id: `eq.${id}` }, { title: checked.title }));
      return { ok: true };
    } catch (error) {
      state.sessions = state.sessions.map((s) => (s.id === id ? { ...s, title: target.title } : s));
      toast(`Couldn't rename: ${errorMessage(error)}`, "error");
      return { ok: false, error: errorMessage(error) };
    } finally {
      inflight.delete(id);
      emit();
    }
  }

  async function deleteSession(id) {
    const before = state.sessions;
    const route = state.route;
    if (!byId(id)) return { ok: false };
    state.sessions = before.filter((s) => s.id !== id);
    if (route.name === "session" && route.id === id) state.route = { name: "home" };
    deleting.add(id);
    emit();
    try {
      await tracked(() => api.update("sessions", { id: `eq.${id}` }, { deleted_at: new Date(now()).toISOString() }));
      toast("Session deleted");
      return { ok: true };
    } catch (error) {
      state.sessions = before;
      state.route = route;
      toast(`Couldn't delete: ${errorMessage(error)}`, "error");
      return { ok: false };
    } finally {
      deleting.delete(id);
      emit();
    }
  }

  // ---- commands ------------------------------------------------------------------------------

  async function sendCommand(type, payload) {
    const row = payload === undefined ? { type } : { type, payload };
    const created = await tracked(() => api.insert("commands", row, { returning: true }));
    void loadCommands().catch(() => {});
    return created[0] ?? null;
  }

  function armDraftTimer() {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => {
      if (state.draft) {
        state.draft = { ...state.draft, waiting: true };
        emit();
      }
    }, DRAFT_WAIT_MS);
  }

  async function sendPrompt(raw) {
    const checked = validatePrompt(raw);
    if (!checked.ok) {
      toast(checked.error, "error");
      return checked;
    }
    try {
      const command = await sendCommand("prompt", { text: checked.text });
      state.draft = {
        text: checked.text,
        sentAt: now(),
        waiting: false,
        commandId: command?.id ?? null,
        known: state.sessions.map((s) => s.id),
      };
      armDraftTimer();
      navigate({ name: "draft" });
      return { ok: true };
    } catch (error) {
      toast(`Couldn't send: ${errorMessage(error)}. Your text is still here`, "error");
      return { ok: false, error: errorMessage(error) };
    }
  }

  /** A session that was not there when the prompt was sent is the one the laptop made for it. */
  function resolveDraft() {
    const draft = state.draft;
    if (!draft) return;
    const fresh = state.sessions
      .filter((s) => !draft.known.includes(s.id))
      .sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at))[0];
    if (!fresh) return;
    clearTimeout(draftTimer);
    state.draft = null;
    if (state.route.name === "draft") navigate({ name: "session", id: fresh.id });
  }

  function retryDraft() {
    if (!state.draft) return;
    state.draft = { ...state.draft, waiting: false };
    armDraftTimer();
    for (const poller of pollers) poller.kick();
    emit();
  }

  function cancelDraft() {
    clearTimeout(draftTimer);
    state.draft = null;
    goHome();
  }

  async function topUp(raw) {
    const checked = validateTopup(raw);
    if (!checked.ok) return checked;
    try {
      await sendCommand("topup", { tokens: checked.tokens });
      toast("Top-up sent to your laptop");
      return { ok: true, tokens: checked.tokens };
    } catch (error) {
      toast(`Couldn't send: ${errorMessage(error)}`, "error");
      return { ok: false, error: errorMessage(error) };
    }
  }

  // ---- needs you -----------------------------------------------------------------------------

  /** Requests still open and not put aside on this device. */
  const openNeeds = () => openEscalations(state.needs.escalations, state.needs.dones, now()).filter((e) => !state.notNow.includes(e.id));
  /** Open requests plus ones that just ran out of time and are still waiting for the laptop to say so. */
  const needsCards = () =>
    openEscalations(state.needs.escalations, state.needs.dones, now(), EXPIRED_SHOW_MS).filter((e) => !state.notNow.includes(e.id));
  const needsTasks = () => needsYouTasks(state.needs.outcomes, state.dismissed);
  const needsBadge = () => needsCount(openNeeds(), needsTasks());

  function remember(key, list, id) {
    const next = [...list.filter((x) => x !== id), id].slice(-REMEMBER_MAX);
    writeFlag(storage, key, JSON.stringify(next));
    return next;
  }

  /** Sends the chosen amount for one open top-up request. */
  async function answerTopup(escalation, raw) {
    const checked = validateTopup(raw);
    if (!checked.ok) return checked;
    try {
      const command = await sendCommand("topup", { tokens: checked.tokens });
      state.replies = { ...state.replies, [escalation.id]: command?.id ?? null };
      emit();
      return { ok: true, tokens: checked.tokens };
    } catch (error) {
      toast(`Couldn't send: ${errorMessage(error)}`, "error");
      return { ok: false, error: errorMessage(error) };
    }
  }

  /** Hides a request on this device only. Nothing is sent. */
  function notNow(id) {
    state.notNow = remember(NOT_NOW_KEY, state.notNow, id);
    emit();
  }

  async function retryTask(item) {
    const checked = validatePrompt(`Retry: ${item.title}`);
    if (!checked.ok) return checked;
    try {
      await sendCommand("prompt", { text: checked.text });
      state.retried = [...state.retried, item.id];
      emit();
      return { ok: true };
    } catch (error) {
      toast(`Couldn't send: ${errorMessage(error)}`, "error");
      return { ok: false, error: errorMessage(error) };
    }
  }

  function dismissTask(id) {
    state.dismissed = remember(DISMISSED_KEY, state.dismissed, id);
    emit();
  }

  /** Answers a stage that waits for approval with the cloud `approve` or `reject` command. */
  async function answerStage(stage, decision) {
    if (!/^[A-Za-z0-9-]{1,40}$/.test(String(stage)) || (decision !== "approve" && decision !== "reject")) {
      return { ok: false, error: "That stage can't be answered" };
    }
    try {
      await sendCommand(decision, { stage });
      toast(decision === "approve" ? "Approval sent to your laptop" : "Rejection sent to your laptop");
      return { ok: true };
    } catch (error) {
      toast(`Couldn't send: ${errorMessage(error)}`, "error");
      return { ok: false, error: errorMessage(error) };
    }
  }

  /** Sends skip, retry, pause or resume as the text the replan parser accepts. */
  async function sendInstruction(action, id) {
    const text = instructionText(action, id);
    if (text === null) return { ok: false, error: "That instruction is not allowed" };
    try {
      await sendCommand("instruction", { text });
      toast(`Sent “${text}” to your laptop`);
      return { ok: true, text };
    } catch (error) {
      toast(`Couldn't send: ${errorMessage(error)}`, "error");
      return { ok: false, error: errorMessage(error) };
    }
  }

  async function stopNight() {
    try {
      await sendCommand("stop");
      toast("Stop sent to your laptop");
      return { ok: true };
    } catch (error) {
      toast(`Couldn't send: ${errorMessage(error)}`, "error");
      return { ok: false, error: errorMessage(error) };
    }
  }

  // ---- sign in, sign out, polling ------------------------------------------------------------

  function startPolling() {
    stopPolling();
    const sessionsPoller = createPoller({
      run: async () => {
        await loadSessions();
        await loadCommands();
        await loadNeeds();
      },
      delay: () => backoffDelay(SESSIONS_EVERY_MS, state.connection.failures),
    });
    const eventsPoller = createPoller({
      run: async () => {
        if (state.route.name === "session") await loadEvents(state.route.id);
        else if (state.route.name === "build" && budgetSession()) await loadEvents(budgetSession().id);
      },
      delay: () => backoffDelay(current()?.status === "running" ? EVENTS_RUNNING_MS : EVENTS_IDLE_MS, state.connection.failures),
    });
    pollers = [sessionsPoller, eventsPoller];
    for (const poller of pollers) poller.start();
  }

  function stopPolling() {
    for (const poller of pollers) poller.stop();
    pollers = [];
  }

  function reset() {
    stopPolling();
    clearTimeout(draftTimer);
    Object.assign(state, {
      user: null,
      route: { name: "home" },
      sessions: [],
      loaded: false,
      events: {},
      lastSeen: {},
      commands: [],
      search: "",
      draft: null,
      needs: { escalations: [], dones: [], outcomes: [], loaded: false },
      replies: {},
      retried: [],
    });
    state.connection = { failures: 0, lastOk: 0, online: state.connection.online };
    emit();
  }

  function start() {
    if (state.user) startPolling();
  }

  async function signIn(email, password) {
    try {
      await api.signIn(email, password);
    } catch (error) {
      return { ok: false, error: error?.message || "Sign-in failed" };
    }
    state.user = api.email();
    startPolling();
    emit();
    return { ok: true };
  }

  function signOut() {
    leaving = true;
    api.signOut();
    leaving = false;
    if (state.user) reset();
  }

  /** Called by the api when the session ended on its own (a refresh the server refused). */
  function sessionEnded() {
    if (state.user && !leaving) {
      reset();
      toast("You were signed out. Sign in again", "error");
    }
  }

  return {
    state,
    subscribe,
    toast,
    dismissToast,
    setOnline,
    running,
    byId,
    current,
    budgetSession,
    navigate,
    goHome,
    setSidebar,
    setTheme,
    setSearch,
    loadSessions,
    loadCommands,
    loadNeeds,
    openNeeds,
    needsCards,
    needsTasks,
    needsBadge,
    answerTopup,
    notNow,
    retryTask,
    dismissTask,
    loadEvents,
    renameSession,
    deleteSession,
    sendPrompt,
    retryDraft,
    cancelDraft,
    topUp,
    stopNight,
    answerStage,
    sendInstruction,
    start,
    stopPolling,
    signIn,
    signOut,
    sessionEnded,
  };
}
