// Wiring and rendering. Everything that comes from the database or the person is set with
// textContent or setAttribute, never as markup.
import { icon, outcomeIconName, statusIconName } from "./icons.js";
import {
  ASK_PLACEHOLDER,
  ASK_SUGGESTIONS,
  BUILD_STATE_LABELS,
  STAGE_LABELS,
  deriveBuild,
  MAX_QUESTION,
  askErrorMessage,
  buildAskBody,
  readAskMode,
  trimAskMessages,
  validateQuestion,
  writeAskMode,
  CONNECTION_LABELS,
  EXPIRED_TEXT,
  MAX_TITLE,
  OUTCOME_LABELS,
  TOPUP_PRESETS,
  buildConversation,
  connectionStatus,
  countdownText,
  counterText,
  filterSessions,
  formatTime,
  formatTokens,
  greeting,
  groupHistory,
  pageTitle,
  readConfig,
  shortEmail,
  statusLabel,
  stepChips,
  topupChoices,
  usagePercent,
  validatePrompt,
  validateTitle,
  MAX_PROMPT,
} from "./logic.js";
import { markdownToNode } from "./markdown.js";
import { createStore } from "./store.js";
import { createSupabase } from "./supabase.js";

const SUGGESTIONS = [
  "Add tests for the budget package",
  "Document the exported functions in packages/policy",
  "Fix the open SonarQube issues in one file",
  "Find and fix unhandled errors in packages/daemon",
];
const COMPACT_QUERY = "(max-width: 759px)";
const NEAR_BOTTOM_PX = 80;
const TOP_TITLES = { budget: "Budget", needs: "Needs you", build: "Build" };

// ---- DOM helpers -----------------------------------------------------------------------------

function append(el, children) {
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    el.append(typeof child === "object" ? child : document.createTextNode(String(child)));
  }
}

/** Builds an element. Attribute values are set with setAttribute; children are nodes or plain text. */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    el.setAttribute(key, value === true ? "" : String(value));
  }
  append(el, children);
  return el;
}

function moonMark(size = 22) {
  return h("span", { class: "moon-mark" }, icon("moon", size));
}

/** Remembers the last value per name, so a region is rebuilt only when what it shows changed. */
function createDiff() {
  const seen = new Map();
  const changed = (name, value) => {
    const sig = JSON.stringify(value);
    if (seen.get(name) === sig) return false;
    seen.set(name, sig);
    return true;
  };
  changed.reset = () => seen.clear();
  return changed;
}

function statusDot(status) {
  return h(
    "span",
    { class: `status status-${status}`, role: "img", "aria-label": statusLabel(status), title: statusLabel(status) },
    icon(statusIconName(status), 12),
  );
}

function badge(status) {
  return h("span", { class: `badge badge-${status}` }, icon(statusIconName(status), 12), statusLabel(status));
}

function progressBar(percent) {
  const bar = h("div", { class: "bar", role: "presentation" }, h("div", { class: "bar-fill" }));
  bar.style.setProperty("--pct", `${percent}%`);
  return bar;
}

function tokensLine(session) {
  const used = formatTokens(session.tokens_used);
  return session.budget_tokens > 0 ? `${used} of ${formatTokens(session.budget_tokens)} tokens` : `${used} tokens`;
}

// ---- Dialog ----------------------------------------------------------------------------------

/** A small modal confirm. Focus is trapped inside, Escape cancels, focus goes back afterwards. */
export function confirmDialog({ title, body, confirmLabel, danger = false, returnTo = () => null }) {
  return new Promise((resolve) => {
    const opener = document.activeElement;
    const cancel = h("button", { type: "button", class: "btn" }, "Cancel");
    const ok = h("button", { type: "button", class: `btn ${danger ? "btn-danger" : "btn-primary"}` }, confirmLabel);
    const dialog = h(
      "div",
      { class: "modal", role: "dialog", "aria-modal": "true", "aria-labelledby": "dialog-title", "aria-describedby": "dialog-body" },
      h("h2", { class: "modal-title", id: "dialog-title" }, title),
      h("p", { class: "modal-body", id: "dialog-body" }, body),
      h("div", { class: "modal-actions" }, cancel, ok),
    );
    const backdrop = h("div", { class: "backdrop" }, dialog);

    function close(value) {
      backdrop.remove();
      const target = [returnTo(), opener, document.getElementById("main")].find((el) => el?.isConnected);
      target?.focus?.();
      resolve(value);
    }

    backdrop.addEventListener("click", (event) => {
      if (event.target === backdrop) close(false);
    });
    backdrop.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close(false);
      } else if (event.key === "Tab") {
        const active = document.activeElement;
        if (event.shiftKey && active === cancel) {
          event.preventDefault();
          ok.focus();
        } else if (!event.shiftKey && active === ok) {
          event.preventDefault();
          cancel.focus();
        } else if (active !== cancel && active !== ok) {
          event.preventDefault();
          cancel.focus();
        }
      }
    });
    cancel.addEventListener("click", () => close(false));
    ok.addEventListener("click", () => close(true));
    document.body.append(backdrop);
    cancel.focus();
  });
}

// ---- Composer --------------------------------------------------------------------------------

/**
 * The rounded prompt box. The text is only cleared once `onSend` says it went through.
 * With `getMode` and `setMode` it also shows the Ask / Task switch; `texts` then holds the placeholder and
 * label of each mode, and `validate` and `limit` follow the mode.
 */
export function createComposer({ placeholder, label, onSend, onInvalid, getMode, setMode, texts, validate = validatePrompt, limit = () => MAX_PROMPT }) {
  let busy = false;
  const textarea = h("textarea", { class: "composer-input", rows: "1", placeholder, "aria-label": label, enterkeyhint: "send" });
  const counter = h("span", { class: "counter" });
  const send = h("button", { class: "send", type: "button", "aria-label": "Send", disabled: true }, icon("send", 18));
  const switchButtons = new Map();
  let modeSwitch = null;
  if (getMode && setMode) {
    modeSwitch = h("div", { class: "mode-switch", role: "group", "aria-label": "What the box does" });
    for (const [mode, name] of [
      ["ask", "Ask"],
      ["task", "Task"],
    ]) {
      const button = h("button", { type: "button", class: "mode-btn", "data-mode": mode }, name);
      button.addEventListener("click", () => setMode(mode));
      switchButtons.set(mode, button);
      modeSwitch.append(button);
    }
  }
  const el = h(
    "div",
    { class: "composer" },
    modeSwitch,
    textarea,
    h("div", { class: "composer-bar" }, h("span", { class: "composer-hint" }, "Enter to send, Shift+Enter for a new line"), counter, send),
  );

  function sync() {
    textarea.style.setProperty("--h", "auto");
    textarea.style.setProperty("--h", `${textarea.scrollHeight}px`);
    const length = textarea.value.length;
    const max = limit();
    counter.textContent = counterText(length, max);
    counter.classList.toggle("is-over", length > max);
    send.disabled = busy || textarea.value.trim() === "";
  }

  async function submit() {
    if (busy) return;
    const checked = validate(textarea.value);
    if (!checked.ok) {
      onInvalid(checked.error);
      return;
    }
    busy = true;
    sync();
    let result;
    try {
      result = await onSend(checked.text);
    } finally {
      busy = false;
    }
    if (result?.ok) textarea.value = "";
    sync();
  }

  function applyMode() {
    if (!modeSwitch) return;
    const mode = getMode();
    for (const [name, button] of switchButtons) button.setAttribute("aria-pressed", String(name === mode));
    textarea.setAttribute("placeholder", texts[mode].placeholder);
    textarea.setAttribute("aria-label", texts[mode].label);
    sync();
  }
  applyMode();

  textarea.addEventListener("input", sync);
  textarea.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void submit().catch(() => undefined);
    }
  });
  send.addEventListener("click", () => void submit().catch(() => undefined));

  return {
    el,
    textarea,
    focus: () => textarea.focus(),
    setText(text) {
      textarea.value = text;
      sync();
      textarea.focus();
    },
    sync,
    applyMode,
  };
}

// ---- The app ---------------------------------------------------------------------------------

export function createApp(options = {}) {
  const root = document.getElementById("root");
  const toastsEl = document.getElementById("toasts");
  const now = options.now ?? Date.now;
  const storage = options.storage ?? window.localStorage;
  const config = readConfig(options.config ?? window.MOONLIGHTER_CONFIG);

  const noop = { destroy() {}, store: null, start() {} };
  if (!config) {
    renderSetup();
    return noop;
  }

  let store = null;
  const api = createSupabase({
    url: config.url,
    anonKey: config.anonKey,
    fetch: options.fetch,
    now,
    storage,
    onSignedOut: () => store?.sessionEnded(),
  });
  const compact = () => options.compact?.() ?? window.matchMedia?.(COMPACT_QUERY)?.matches ?? false;
  store = createStore({ api, storage, now, isOnline: () => window.navigator.onLine !== false, isCompact: compact });
  const { state } = store;

  const ui = { menuId: null, editing: null, mode: "none", view: null, viewKey: "", focusComposer: false, ask: [], askMode: readAskMode(storage) };
  const changed = createDiff();
  const els = {};
  const cleanups = [];

  function listen(target, type, handler, opts) {
    target.addEventListener(type, handler, opts);
    cleanups.push(() => target.removeEventListener(type, handler, opts));
  }

  function renderSetup() {
    root.replaceChildren(
      h(
        "main",
        { class: "auth", id: "main" },
        h(
          "div",
          { class: "card auth-card" },
          moonMark(28),
          h("h1", { class: "brand-title" }, "Setup needed"),
          h("p", { class: "muted" }, "This site has no Supabase settings yet."),
          h(
            "p",
            null,
            "Copy ",
            h("code", null, "config.example.js"),
            " to ",
            h("code", null, "config.js"),
            ", then fill in your project URL and anon key and reload.",
          ),
        ),
      ),
    );
  }

  // ---- theme and toasts ----------------------------------------------------------------------

  function effectiveTheme() {
    if (state.theme) return state.theme;
    return window.matchMedia?.("(prefers-color-scheme: dark)")?.matches ? "dark" : "light";
  }

  function applyTheme() {
    const html = document.documentElement;
    if (state.theme) html.setAttribute("data-theme", state.theme);
    else html.removeAttribute("data-theme");
  }

  function renderToasts() {
    if (!changed("toasts", state.toasts)) return;
    toastsEl.replaceChildren(
      ...state.toasts.map((toast) => {
        const item = h("div", { class: `toast toast-${toast.kind}` }, toast.message);
        item.addEventListener("click", () => store.dismissToast(toast.id));
        return item;
      }),
    );
  }

  // ---- sign-in -------------------------------------------------------------------------------

  function renderAuth() {
    if (ui.mode === "auth") return;
    ui.mode = "auth";
    document.title = pageTitle(0);
    ui.view = null;
    ui.viewKey = "";
    changed.reset();
    const email = h("input", { id: "email", class: "field", type: "email", name: "email", autocomplete: "username", required: true, autocapitalize: "none", spellcheck: "false" });
    const password = h("input", { id: "password", class: "field", type: "password", name: "password", autocomplete: "current-password", required: true });
    const reveal = h("button", { type: "button", class: "icon-btn reveal", "aria-label": "Show password", "aria-pressed": "false" }, icon("eye", 18));
    const error = h("p", { class: "form-error", role: "alert" });
    const submit = h("button", { type: "submit", class: "btn btn-primary btn-block" }, "Sign in");
    const form = h(
      "form",
      { class: "auth-form", novalidate: true },
      h("label", { class: "label", for: "email" }, "Email"),
      email,
      h("label", { class: "label", for: "password" }, "Password"),
      h("div", { class: "field-wrap" }, password, reveal),
      error,
      submit,
    );
    reveal.addEventListener("click", () => {
      const show = password.getAttribute("type") === "password";
      password.setAttribute("type", show ? "text" : "password");
      reveal.setAttribute("aria-pressed", String(show));
      reveal.setAttribute("aria-label", show ? "Hide password" : "Show password");
      reveal.replaceChildren(icon(show ? "eyeOff" : "eye", 18));
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void (async () => {
        if (email.value.trim() === "" || password.value === "") {
          error.textContent = "Enter your email and password";
          return;
        }
        submit.disabled = true;
        error.textContent = "";
        const result = await store.signIn(email.value.trim(), password.value);
        submit.disabled = false;
        if (!result.ok) {
          error.textContent = result.error;
          password.focus();
        }
      })().catch(() => {
        submit.disabled = false;
      });
    });
    root.replaceChildren(
      h(
        "main",
        { class: "auth", id: "main" },
        h("div", { class: "card auth-card" }, moonMark(28), h("h1", { class: "brand-title" }, "Moonlighter"), h("p", { class: "muted" }, "Sign in to steer your crew."), form),
      ),
    );
  }

  // ---- shell ---------------------------------------------------------------------------------

  function navButton(name, onClick) {
    const button = h("button", { type: "button", class: "nav-item", "data-nav": name });
    button.addEventListener("click", onClick);
    return button;
  }

  function closeDrawer() {
    if (compact() && state.sidebarOpen) store.setSidebar(false);
  }

  function toggleSidebar() {
    store.setSidebar(!state.sidebarOpen);
    if (compact()) (state.sidebarOpen ? els.newBtn : els.toggle).focus();
  }

  function startNew() {
    ui.focusComposer = true;
    store.goHome();
    closeDrawer();
  }

  function openSession(id) {
    store.navigate({ name: "session", id });
    closeDrawer();
  }

  function buildShell() {
    ui.mode = "app";
    ui.viewKey = "";
    ui.view = null;
    changed.reset();

    els.newBtn = h("button", { type: "button", class: "btn btn-primary btn-block new-session", title: "New session (Ctrl+Shift+O)" }, icon("plus", 18), "New session");
    els.newBtn.addEventListener("click", startNew);
    els.tonight = navButton("tonight", () => {
      const running = store.running();
      if (running) openSession(running.id);
      else startNew();
    });
    els.needs = navButton("needs", () => {
      store.navigate({ name: "needs" });
      closeDrawer();
    });
    els.build = h("button", { type: "button", class: "nav-link", "data-nav": "build" });
    els.build.addEventListener("click", () => {
      store.navigate({ name: "build" });
      closeDrawer();
    });
    els.budget = navButton("budget", () => {
      store.navigate({ name: "budget" });
      closeDrawer();
    });
    els.search = h("input", { type: "search", class: "field search", placeholder: "Search history", "aria-label": "Search history", autocomplete: "off", spellcheck: "false" });
    els.search.addEventListener("input", () => store.setSearch(els.search.value));
    els.history = h("div", { class: "history" });
    els.email = h("span", { class: "who" });
    els.themeBtn = h("button", { type: "button", class: "icon-btn" });
    els.themeBtn.addEventListener("click", () => store.setTheme(effectiveTheme() === "dark" ? "light" : "dark"));
    els.signOut = h("button", { type: "button", class: "btn btn-quiet" }, icon("signout", 16), "Sign out");
    els.signOut.addEventListener("click", () => store.signOut());

    els.sidebar = h(
      "nav",
      { class: "sidebar", id: "sidebar", "aria-label": "Sessions" },
      h("div", { class: "brand" }, moonMark(22), h("span", { class: "brand-name" }, "Moonlighter")),
      els.newBtn,
      h("div", { class: "nav-list" }, els.tonight, els.needs, els.budget, els.build),
      h("div", { class: "search-wrap" }, icon("search", 16), els.search),
      h("div", { class: "history-scroll" }, els.history),
      h("div", { class: "sidebar-foot" }, els.email, els.themeBtn, els.signOut),
    );
    els.scrim = h("div", { class: "scrim", "aria-hidden": "true" });
    els.scrim.addEventListener("click", () => {
      store.setSidebar(false);
      els.toggle.focus();
    });

    els.toggle = h("button", { type: "button", class: "icon-btn", "aria-label": "Toggle sidebar", "aria-controls": "sidebar", "aria-expanded": "true", title: "Toggle sidebar (Ctrl+B)" }, icon("sidebar", 20));
    els.toggleBadge = h("span", { class: "toggle-badge", hidden: true, "aria-hidden": "true" });
    els.toggle.append(els.toggleBadge);
    els.toggle.addEventListener("click", toggleSidebar);
    els.topTitle = h("div", { class: "top-title" });
    els.topMeta = h("div", { class: "top-meta" });
    els.conn = h("span", { class: "conn", role: "status", "aria-live": "polite" }, h("span", { class: "conn-dot" }), h("span", { class: "conn-label" }));
    els.viewHost = h("div", { class: "view" });
    els.main = h(
      "main",
      { class: "main", id: "main", tabindex: "-1" },
      h("header", { class: "topbar" }, els.toggle, els.topTitle, els.topMeta, els.conn),
      els.viewHost,
    );
    els.shell = h("div", { class: "shell" }, els.scrim, els.sidebar, els.main);
    root.replaceChildren(els.shell);
  }

  // ---- sidebar -------------------------------------------------------------------------------

  function renderSidebar() {
    const open = state.sidebarOpen;
    els.shell.setAttribute("data-sidebar", open ? "open" : "closed");
    els.toggle.setAttribute("aria-expanded", String(open));
    if (els.search.value !== state.search) els.search.value = state.search;

    const running = store.running();
    const route = effectiveRoute();
    if (changed("tonight", [running?.id, running?.title, running?.status, route.name])) {
      els.tonight.setAttribute("data-active", String(route.name === "session" && running?.id === route.id));
      els.tonight.replaceChildren(
        h("span", { class: running ? "pulse-dot is-live" : "pulse-dot" }),
        h("span", { class: "nav-text" }, h("span", { class: "nav-label" }, "Tonight"), h("span", { class: "nav-sub" }, running ? running.title : "Idle")),
      );
    }
    const waiting = store.needsBadge();
    if (changed("needsNav", [waiting, route.name])) {
      els.needs.setAttribute("data-active", String(route.name === "needs"));
      els.needs.replaceChildren(
        icon("moon", 16),
        h("span", { class: "nav-text" }, h("span", { class: "nav-label" }, "Needs you"), h("span", { class: "nav-sub" }, waiting > 0 ? `${waiting} waiting` : "Nothing waiting")),
        waiting > 0 ? h("span", { class: "count-badge", role: "img", "aria-label": `${waiting} waiting` }, String(waiting)) : null,
      );
    }
    if (changed("toggleBadge", waiting)) {
      els.toggleBadge.hidden = waiting === 0;
      els.toggleBadge.textContent = waiting > 0 ? String(waiting) : "";
      els.toggle.setAttribute("aria-label", waiting > 0 ? `Toggle sidebar, ${waiting} waiting for you` : "Toggle sidebar");
    }
    document.title = pageTitle(waiting);
    const buildInfo = deriveBuild(store.budgetSession() ? (state.events[store.budgetSession().id] ?? []) : []);
    const buildWaiting = buildInfo.approvals.length;
    if (changed("buildNav", [buildInfo.isBuild, buildInfo.current?.id, buildWaiting, route.name])) {
      els.build.setAttribute("data-active", String(route.name === "build"));
      els.build.replaceChildren(
        icon("night", 16),
        h("span", { class: "nav-text" }, h("span", { class: "nav-label" }, "Build"), h("span", { class: "nav-sub" }, buildWaiting > 0 ? `${buildWaiting} to approve` : (buildInfo.current ? `${buildInfo.current.label} ${buildInfo.current.title}` : "No build yet"))),
      );
    }
    const target = store.budgetSession();
    if (changed("budgetNav", [target?.tokens_used, target?.budget_tokens, route.name])) {
      els.budget.setAttribute("data-active", String(route.name === "budget"));
      els.budget.replaceChildren(
        icon("budget", 16),
        h(
          "span",
          { class: "nav-text" },
          h("span", { class: "nav-label" }, "Budget"),
          h("span", { class: "nav-sub" }, target && target.budget_tokens > 0 ? `${formatTokens(target.tokens_used)} of ${formatTokens(target.budget_tokens)}` : "No budget yet"),
          target && target.budget_tokens > 0 ? progressBar(usagePercent(target.tokens_used, target.budget_tokens)) : null,
        ),
      );
    }
    if (changed("footer", [state.user, state.theme, effectiveTheme()])) {
      els.email.textContent = shortEmail(state.user);
      els.email.setAttribute("title", state.user ?? "");
      const dark = effectiveTheme() === "dark";
      els.themeBtn.setAttribute("aria-label", dark ? "Switch to light theme" : "Switch to dark theme");
      els.themeBtn.replaceChildren(icon(dark ? "sun" : "moon", 18));
    }
    renderHistory(route);
  }

  function renderHistory(route) {
    if (ui.editing?.where === "row" && ui.editing.mounted) return;
    const visible = filterSessions(state.sessions, state.search);
    const groups = groupHistory(visible, now());
    const sig = [groups.map((g) => [g.label, g.items.map((s) => [s.id, s.title, s.status])]), route.name === "session" ? route.id : null, ui.menuId, ui.editing, state.search, state.loaded];
    if (!changed("history", sig)) return;
    if (groups.length === 0) {
      const text = state.search.trim() ? "No sessions match your search" : state.loaded ? "No sessions yet" : "Loading…";
      els.history.replaceChildren(h("p", { class: "empty" }, text));
    } else {
      els.history.replaceChildren(
        ...groups.map((group) =>
          h("section", { class: "group" }, h("h2", { class: "group-title" }, group.label), ...group.items.map((s) => historyRow(s, route))),
        ),
      );
    }
    if (ui.editing?.where === "row") ui.editing.mounted = true;
    afterRender();
  }

  function historyRow(session, route) {
    const active = route.name === "session" && route.id === session.id;
    const editing = ui.editing?.where === "row" && ui.editing.id === session.id;
    const wrap = h("div", { class: active ? "row is-active" : "row", "data-id": session.id });
    if (editing) {
      wrap.append(titleEditor(session));
      return wrap;
    }
    const main = h("button", { type: "button", class: "row-main", "aria-current": active ? "page" : null }, statusDot(session.status), h("span", { class: "row-title" }, session.title));
    main.addEventListener("click", () => openSession(session.id));
    const menuOpen = ui.menuId === session.id;
    const more = h("button", { type: "button", class: "icon-btn row-more", "aria-label": `Options for ${session.title}`, "aria-haspopup": "menu", "aria-expanded": String(menuOpen), "data-menu-btn": session.id }, icon("more", 18));
    more.addEventListener("click", () => {
      ui.menuId = menuOpen ? null : session.id;
      render();
    });
    wrap.append(main, more);
    if (menuOpen) wrap.append(rowMenu(session));
    return wrap;
  }

  function rowMenu(session) {
    const rename = h("button", { type: "button", role: "menuitem", class: "menu-item" }, icon("pencil", 16), "Rename");
    const remove = h("button", { type: "button", role: "menuitem", class: "menu-item is-danger" }, icon("trash", 16), "Delete");
    rename.addEventListener("click", () => startEdit(session.id, "row"));
    remove.addEventListener("click", () => void askDelete(session).catch(() => undefined));
    ui.focusMenu = true;
    return h("div", { class: "menu", role: "menu", "aria-label": "Session options" }, rename, remove);
  }

  async function askDelete(session) {
    ui.menuId = null;
    render();
    const confirmed = await confirmDialog({
      title: "Delete this session?",
      body: "It disappears from your history. The report on the laptop is kept.",
      confirmLabel: "Delete",
      danger: true,
      returnTo: () => document.querySelector(`[data-menu-btn="${session.id}"]`),
    });
    if (confirmed) await store.deleteSession(session.id);
  }

  // ---- renaming ------------------------------------------------------------------------------

  function startEdit(id, where) {
    ui.menuId = null;
    ui.editing = { id, where, mounted: false };
    ui.focusEditor = true;
    render();
  }

  function endEdit() {
    ui.editing = null;
    render();
  }

  async function commitRename(session, input) {
    const checked = validateTitle(input.value);
    if (!checked.ok) {
      store.toast(checked.error, "error");
      input.focus();
      return;
    }
    endEdit();
    await store.renameSession(session.id, checked.title);
  }

  function titleEditor(session) {
    const input = h("input", { type: "text", class: "title-input", maxlength: String(MAX_TITLE), "aria-label": "Session title", autocomplete: "off" });
    input.value = session.title;
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        void commitRename(session, input).catch(() => undefined);
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        endEdit();
      }
    });
    input.addEventListener("blur", () => {
      if (ui.editing?.id === session.id) endEdit();
    });
    ui.editor = input;
    return input;
  }

  function afterRender() {
    if (ui.focusEditor && ui.editor?.isConnected) {
      ui.focusEditor = false;
      ui.editor.focus();
      ui.editor.select();
    }
  }

  // ---- top bar -------------------------------------------------------------------------------

  function effectiveRoute() {
    if (state.route.name === "draft" && !state.draft) return { name: "home" };
    if (state.route.name === "session" && !store.byId(state.route.id)) return { name: "home" };
    return state.route;
  }

  function renderTop(route) {
    renderConnection();
    if (ui.editing?.where === "head" && ui.editing.mounted) return;
    const session = route.name === "session" ? store.byId(route.id) : null;
    const sig = [route.name, session?.id, session?.title, session?.status, session?.tokens_used, session?.budget_tokens, ui.editing];
    if (!changed("top", sig)) return;
    if (!session) {
      els.topTitle.replaceChildren(h("span", { class: "top-plain" }, TOP_TITLES[route.name] ?? "New session"));
      els.topMeta.replaceChildren();
      return;
    }
    if (ui.editing?.where === "head" && ui.editing.id === session.id) {
      els.topTitle.replaceChildren(titleEditor(session));
      ui.editing.mounted = true;
      afterRender();
    } else {
      const title = h("button", { type: "button", class: "title-btn", title: "Rename" }, session.title);
      title.addEventListener("click", () => startEdit(session.id, "head"));
      els.topTitle.replaceChildren(title);
    }
    els.topMeta.replaceChildren(badge(session.status), h("span", { class: "tokens" }, tokensLine(session)));
  }

  function renderConnection() {
    const status = connectionStatus({ online: state.connection.online, failures: state.connection.failures, lastOk: state.connection.lastOk, now: now() });
    if (!changed("conn", status)) return;
    els.conn.setAttribute("data-status", status);
    els.conn.querySelector(".conn-label").textContent = CONNECTION_LABELS[status];
  }

  // ---- views ---------------------------------------------------------------------------------

  function renderView(route) {
    const key = route.name === "session" ? `session:${route.id}` : route.name;
    if (key !== ui.viewKey) {
      ui.viewKey = key;
      ui.view = buildView(route);
      els.viewHost.replaceChildren(ui.view.el);
      if (ui.focusComposer && ui.view.composer) ui.view.composer.focus();
      ui.focusComposer = false;
    }
    ui.view.update(route);
  }

  function buildView(route) {
    if (route.name === "session") return sessionView(route.id);
    if (route.name === "draft") return draftView();
    if (route.name === "budget") return budgetView();
    if (route.name === "needs") return needsView();
    if (route.name === "build") return buildScreen();
    return homeView();
  }

  // ---- ask: questions about the runs, answered by /api/ask. The talk lives in memory only ------

  async function requestAnswer(question, sessionId) {
    let bearer;
    try {
      bearer = await api.accessToken();
    } catch (error) {
      return { status: error?.status ?? 0, data: null };
    }
    try {
      const response = await (options.fetch ?? globalThis.fetch)("/api/ask", {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: JSON.stringify(buildAskBody(question, sessionId)),
        signal: typeof globalThis.AbortSignal?.timeout === "function" ? globalThis.AbortSignal.timeout(35_000) : undefined,
      });
      let data = null;
      try {
        data = JSON.parse(await response.text());
      } catch {
        data = null;
      }
      return { status: response.status, data };
    } catch {
      return { status: 0, data: null };
    }
  }

  function askBubble(message) {
    if (message.role === "assistant") return h("div", { class: "ask-bubble md-bubble" }, markdownToNode(message.text, h));
    return h("div", { class: "ask-bubble" }, message.text);
  }

  function renderAskLog(node) {
    node.hidden = ui.askMode !== "ask" || ui.ask.length === 0;
    node.replaceChildren(...ui.ask.map((message) => h("div", { class: `ask-msg ask-${message.role}` }, askBubble(message))));
  }

  async function ask(question, sessionId) {
    const pending = { role: "pending", text: "Thinking…" };
    ui.ask = trimAskMessages([...ui.ask, { role: "user", text: question }, pending]);
    ui.view?.renderAsk?.();
    const { status, data } = await requestAnswer(question, sessionId);
    const answered = status === 200 && typeof data?.answer === "string" && data.answer.trim() !== "";
    if (answered) {
      pending.role = "assistant";
      pending.text = data.answer;
    } else {
      pending.role = "error";
      pending.text = `Could not answer: ${askErrorMessage(status === 200 ? 502 : status)}`;
      if (status === 401) api.signOut();
    }
    ui.view?.renderAsk?.();
    return { ok: answered };
  }

  function setAskMode(mode) {
    if (mode === ui.askMode) return;
    ui.askMode = mode;
    writeAskMode(storage, mode);
    ui.view?.applyMode?.();
  }

  function newComposer(placeholder, label, sessionId = null) {
    return createComposer({
      placeholder,
      label,
      onSend: (text) => (ui.askMode === "ask" ? ask(text, sessionId) : store.sendPrompt(text)),
      onInvalid: (message) => store.toast(message, "error"),
      getMode: () => ui.askMode,
      setMode: setAskMode,
      texts: { ask: { placeholder: ASK_PLACEHOLDER, label: "Question about the runs" }, task: { placeholder, label } },
      validate: (raw) => (ui.askMode === "ask" ? validateQuestion(raw) : validatePrompt(raw)),
      limit: () => (ui.askMode === "ask" ? MAX_QUESTION : MAX_PROMPT),
    });
  }

  function tonightCard() {
    const running = store.running();
    if (!running) {
      return h("div", { class: "card tonight-card" }, h("p", { class: "muted" }, "Nothing is running. Send a prompt, or start a night on your laptop."));
    }
    const card = h(
      "button",
      { type: "button", class: "card tonight-card is-live" },
      h("span", { class: "card-eyebrow" }, h("span", { class: "pulse-dot is-live" }), "Tonight"),
      h("span", { class: "card-title" }, running.title),
      h("span", { class: "card-line" }, `${running.tasks_done} ${running.tasks_done === 1 ? "task" : "tasks"} done · ${tokensLine(running)}`),
      progressBar(usagePercent(running.tokens_used, running.budget_tokens)),
    );
    card.addEventListener("click", () => openSession(running.id));
    return card;
  }

  function homeView() {
    const changed = createDiff();
    const composer = newComposer("Describe a task for the crew…", "Task for the crew");
    const host = h("div", { class: "tonight-host" });
    const banner = h("div", { class: "banner-host" });
    const askLog = h("div", { class: "ask-log", "aria-live": "polite", hidden: true });
    const lede = h("p", { class: "lede" });
    const chips = h("div", { class: "chips", role: "group", "aria-label": "Suggestions" });
    function applyMode() {
      const asking = ui.askMode === "ask";
      lede.textContent = asking ? "What would you like to know about the runs?" : "What should the crew work on?";
      chips.replaceChildren(
        ...(asking ? ASK_SUGGESTIONS : SUGGESTIONS).map((text) => {
          const chip = h("button", { type: "button", class: "chip-btn" }, text);
          chip.addEventListener("click", () => composer.setText(text));
          return chip;
        }),
      );
      composer.applyMode();
      renderAskLog(askLog);
    }
    applyMode();
    const el = h(
      "div",
      { class: "scroller" },
      h(
        "div",
        { class: "home" },
        banner,
        h("div", { class: "home-mark" }, moonMark(34)),
        h("h1", { class: "greeting" }, greeting(new Date(now()).getHours())),
        lede,
        askLog,
        composer.el,
        chips,
        host,
      ),
    );
    return {
      el,
      composer,
      applyMode,
      renderAsk: () => {
        renderAskLog(askLog);
        el.scrollTop = el.scrollHeight;
      },
      update() {
        const asking = store.openNeeds().length > 0;
        if (changed("banner", asking)) {
          const open = h("button", { type: "button", class: "btn btn-primary" }, "Open Needs you");
          open.addEventListener("click", () => store.navigate({ name: "needs" }));
          banner.replaceChildren(...(asking ? [h("div", { class: "banner", role: "status" }, h("span", { class: "banner-text" }, "The crew needs a top-up decision"), open)] : []));
        }
        const running = store.running();
        if (changed("homeCard", [running?.id, running?.title, running?.tasks_done, running?.tokens_used, running?.budget_tokens])) host.replaceChildren(tonightCard());
      },
    };
  }

  function atBottom(scroller) {
    return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < NEAR_BOTTOM_PX;
  }

  function stamp(ts) {
    return h("time", { class: "stamp", datetime: ts ?? "", title: ts ? new Date(Date.parse(ts)).toLocaleString() : "" }, formatTime(ts, now()));
  }

  function avatar() {
    return h("span", { class: "avatar" }, icon("moon", 14));
  }

  function renderBlock(block) {
    if (block.type === "prompt") return h("div", { class: "bubble-row" }, h("div", { class: "bubble" }, block.text));
    if (block.type === "start") return h("div", { class: "sys-card" }, icon("night", 16), `Overnight run, started ${formatTime(block.ts, now())}`);
    if (block.type === "note") {
      if (block.kind === "system") return h("div", { class: "sys-line" }, block.text, stamp(block.ts));
      return h("div", { class: "msg" }, avatar(), h("div", { class: "msg-body" }, h("p", { class: `note note-${block.kind}` }, block.text), stamp(block.ts)));
    }
    const chips = stepChips(block).map((chip) =>
      h("li", { class: `step step-${chip.state}`, "aria-label": `${chip.name}: ${chip.state === "todo" ? "not yet" : chip.state}` }, chip.state === "done" ? icon("check", 12) : null, chip.name),
    );
    const outcome = block.outcome
      ? h(
          "div",
          { class: "outcome" },
          h("span", { class: `pill pill-${block.outcome.status}` }, icon(outcomeIconName(block.outcome.status), 14), OUTCOME_LABELS[block.outcome.status]),
          block.outcome.reason ? h("span", { class: "reason" }, block.outcome.reason) : null,
        )
      : null;
    return h(
      "div",
      { class: "msg" },
      avatar(),
      h("div", { class: "msg-body" }, h("h3", { class: "task-title" }, block.title), h("ol", { class: "steps" }, ...chips), outcome, stamp(block.outcome?.ts ?? block.ts)),
    );
  }

  function sessionView(id) {
    const changed = createDiff();
    const composer = newComposer("Queue a new session for your laptop…", "Next prompt, queues a new session", id);
    const column = h("div", { class: "column convo" });
    const askLog = h("div", { class: "column convo ask-log", "aria-live": "polite", hidden: true });
    const scroller = h("div", { class: "scroller" }, column, askLog);
    const renderAsk = () => {
      renderAskLog(askLog);
      scroller.scrollTop = scroller.scrollHeight;
    };
    renderAskLog(askLog);
    const jump = h("button", { type: "button", class: "jump", hidden: true }, icon("arrowDown", 14), "Jump to latest");
    jump.addEventListener("click", () => {
      scroller.scrollTop = scroller.scrollHeight;
      jump.hidden = true;
    });
    scroller.addEventListener("scroll", () => {
      if (atBottom(scroller)) jump.hidden = true;
      else if (column.childElementCount > 0) jump.hidden = false;
    });
    let first = true;
    const el = h("div", { class: "session-view" }, scroller, jump, h("div", { class: "dock" }, h("div", { class: "column" }, composer.el)));
    return {
      el,
      composer,
      renderAsk,
      applyMode() {
        composer.applyMode();
        renderAskLog(askLog);
      },
      update() {
        const session = store.byId(id);
        if (!session) return;
        const events = state.events[id] ?? [];
        if (!changed(`convo:${id}`, [session.title, session.kind, session.status, session.started_at, events.length, events.at(-1)?.id])) return;
        const stuck = first || atBottom(scroller);
        const blocks = buildConversation(session, events).map((block) => renderBlock(block));
        if (session.status === "running") {
          blocks.push(h("div", { class: "msg" }, avatar(), h("div", { class: "typing" }, h("span", { class: "typing-dots", "aria-hidden": "true" }, h("i"), h("i"), h("i")), "Crew is working…")));
        }
        column.replaceChildren(...blocks);
        if (stuck) {
          scroller.scrollTop = scroller.scrollHeight;
          jump.hidden = true;
        } else {
          jump.hidden = false;
        }
        first = false;
      },
    };
  }

  function draftView() {
    const changed = createDiff();
    const status = h("div", { class: "draft-status" });
    const el = h("div", { class: "scroller" }, h("div", { class: "column convo" }, h("div", { class: "bubble-row" }, h("div", { class: "bubble draft-text" })), status));
    return {
      el,
      update() {
        const draft = state.draft;
        if (!draft) return;
        el.querySelector(".draft-text").textContent = draft.text;
        if (!changed("draft", [draft.text, draft.waiting])) return;
        if (!draft.waiting) {
          status.replaceChildren(
            h("div", { class: "sys-line is-ok" }, icon("check", 14), "Sent to your laptop"),
            h("div", { class: "msg" }, avatar(), h("div", { class: "typing" }, h("span", { class: "typing-dots", "aria-hidden": "true" }, h("i"), h("i"), h("i")), "Waiting for the crew to pick it up…")),
          );
          return;
        }
        const retry = h("button", { type: "button", class: "btn btn-primary" }, "Retry");
        const cancel = h("button", { type: "button", class: "btn" }, "Cancel");
        retry.addEventListener("click", () => store.retryDraft());
        cancel.addEventListener("click", () => store.cancelDraft());
        status.replaceChildren(
          h("div", { class: "card waiting", role: "alert" }, h("p", null, "Waiting for your laptop. Is ", h("code", null, "moonlighter serve"), " running?"), h("div", { class: "row-actions" }, retry, cancel)),
        );
      },
    };
  }

  function budgetView() {
    const changed = createDiff();
    const ringValue = h("span", { class: "ring-value" });
    const ringSub = h("span", { class: "ring-sub" });
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 100 100");
    svg.setAttribute("class", "ring-svg");
    svg.setAttribute("aria-hidden", "true");
    const ring = h("div", { class: "ring" }, svg, h("div", { class: "ring-text" }, ringValue, ringSub));
    for (const cls of ["ring-track", "ring-fill"]) {
      const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      circle.setAttribute("class", cls);
      circle.setAttribute("cx", "50");
      circle.setAttribute("cy", "50");
      circle.setAttribute("r", "42");
      circle.setAttribute("pathLength", "100");
      svg.append(circle);
    }
    const remaining = h("p", { class: "remaining" });
    const about = h("p", { class: "muted" });
    const commands = h("div", { class: "commands" });

    const amount = h("input", { id: "topup-amount", class: "field", type: "text", inputmode: "numeric", autocomplete: "off", placeholder: "Custom amount", "aria-label": "Custom amount in tokens" });
    const problem = h("p", { class: "form-error", role: "alert" });
    const presets = TOPUP_PRESETS.map((tokens) => {
      const button = h("button", { type: "button", class: "btn preset" }, formatTokens(tokens));
      button.addEventListener("click", () => {
        amount.value = String(tokens);
        problem.textContent = "";
      });
      return button;
    });
    const add = h("button", { type: "button", class: "btn btn-primary" }, "Add tokens");
    add.addEventListener("click", () => {
      void (async () => {
        const result = await store.topUp(amount.value);
        if (result.ok) {
          amount.value = "";
          problem.textContent = "";
        } else if (result.error) {
          problem.textContent = result.error;
        }
      })().catch(() => undefined);
    });
    const stop = h("button", { type: "button", class: "btn btn-danger" }, icon("stop", 16), "Stop the night");
    stop.addEventListener("click", () => {
      void (async () => {
        const confirmed = await confirmDialog({
          title: "Stop the night?",
          body: "Your laptop will be told to stop the crew.",
          confirmLabel: "Stop the night",
          danger: true,
          returnTo: () => stop,
        });
        if (confirmed) await store.stopNight();
      })().catch(() => undefined);
    });

    const el = h(
      "div",
      { class: "scroller" },
      h(
        "div",
        { class: "column budget" },
        h("h1", { class: "page-title" }, "Budget"),
        h("div", { class: "card budget-card" }, ring, h("div", { class: "budget-copy" }, remaining, about)),
        h("div", { class: "card" }, h("h2", { class: "card-heading" }, "Top up"), h("div", { class: "preset-row" }, ...presets), h("div", { class: "topup-row" }, amount, add), problem),
        h("div", { class: "card" }, h("h2", { class: "card-heading" }, "Your laptop's answers"), commands),
        h("div", { class: "card danger-zone" }, h("h2", { class: "card-heading" }, "Stop the night"), h("p", { class: "muted" }, "Ask your laptop to stop the crew."), stop),
      ),
    );
    return {
      el,
      update() {
        const target = store.budgetSession();
        const used = target?.tokens_used ?? 0;
        const budget = target?.budget_tokens ?? 0;
        if (changed("budget", [used, budget, target?.title])) {
          ring.style.setProperty("--pct", String(usagePercent(used, budget)));
          ringValue.textContent = formatTokens(used);
          ringSub.textContent = budget > 0 ? `of ${formatTokens(budget)}` : "no budget";
          remaining.textContent = budget > 0 ? `${formatTokens(Math.max(0, budget - used))} left` : "No budget set";
          about.textContent = target ? `For “${target.title}”.` : "Nothing has run yet.";
        }
        if (changed("commandList", state.commands.map((c) => [c.id, c.status, c.note]))) commands.replaceChildren(...commandRows());
      },
    };
  }

  // ---- needs you -----------------------------------------------------------------------------

  function needsEmpty() {
    return h("div", { class: "needs-empty" }, moonMark(34), h("p", { class: "muted" }, "Nothing needs you right now. The crew is on its own tonight."));
  }

  /** The reply to a top-up request: what was sent and what the laptop made of it. */
  function topupReply(escalation) {
    if (!(escalation.id in state.replies)) return null;
    const command = state.commands.find((c) => c.id === state.replies[escalation.id]) ?? null;
    if (command?.status === "rejected") return { rejected: true, command };
    return { rejected: false, command };
  }

  function topupChoiceButtons(escalation, send) {
    return topupChoices(escalation).map((tokens) => {
      const recommended = tokens === escalation.recommended;
      const button = h(
        "button",
        { type: "button", class: recommended ? "btn preset is-recommended" : "btn preset", "aria-label": `Add ${formatTokens(tokens)} tokens${recommended ? ", recommended" : ""}` },
        formatTokens(tokens),
        recommended ? h("span", { class: "tag-rec" }, "Recommended") : null,
      );
      button.addEventListener("click", () => send(tokens));
      return button;
    });
  }

  function topupCard(escalation, countdowns) {
    const expired = escalation.deadline <= now();
    const titleId = `needs-title-${escalation.id}`;
    const countdown = h("p", { class: expired ? "countdown is-expired" : "countdown", "aria-live": "off" }, countdownText(escalation.deadline, now()));
    countdowns.push({ el: countdown, deadline: escalation.deadline });
    const waiting = escalation.tasks === 1 ? "1 task is waiting." : `${escalation.tasks} tasks are waiting.`;
    const parts = [
      h("h2", { class: "card-heading", id: titleId }, "The crew ran out of budget"),
      h("p", { class: "needs-text" }, `${waiting} About ${formatTokens(escalation.needed)} more tokens would finish them.`),
      countdown,
    ];
    const reply = expired ? null : topupReply(escalation);
    if (reply && !reply.rejected) {
      const status = reply.command?.status;
      parts.push(
        h(
          "div",
          { class: "command" },
          h("span", { class: "command-text" }, "Sent to your laptop"),
          status ? h("span", { class: `badge cmd-${status}` }, COMMAND_STATUS[status] ?? status) : null,
        ),
      );
    } else if (!expired) {
      const problem = h("p", { class: "form-error", role: "alert" });
      const amount = h("input", { class: "field", type: "text", inputmode: "numeric", autocomplete: "off", placeholder: "Custom amount", "aria-label": "Custom amount in tokens" });
      const send = async (value) => {
        const result = await store.answerTopup(escalation, value);
        problem.textContent = result.ok ? "" : (result.error ?? "");
      };
      const go = h("button", { type: "button", class: "btn btn-primary" }, "Send");
      go.addEventListener("click", () => void send(amount.value).catch(() => undefined));
      const later = h("button", { type: "button", class: "btn btn-quiet" }, "Not now");
      later.addEventListener("click", () => store.notNow(escalation.id));
      if (reply?.rejected) parts.push(h("p", { class: "command-note" }, `Your laptop said no: ${reply.command.note ?? "rejected"}`));
      parts.push(
        h("div", { class: "preset-row" }, ...topupChoiceButtons(escalation, (tokens) => void send(tokens).catch(() => undefined))),
        h("div", { class: "topup-row" }, amount, go),
        problem,
        h("div", { class: "row-actions" }, later),
      );
    }
    return h("section", { class: expired ? "card needs-card" : "card needs-card is-open", "aria-labelledby": titleId }, ...parts);
  }

  function taskCard(item) {
    const queued = state.retried.includes(item.id);
    const retry = queued
      ? h("span", { class: "badge cmd-pending" }, "Queued")
      : h("button", { type: "button", class: "btn", "aria-label": `Retry as a new session: ${item.title}` }, "Retry as a new session");
    if (!queued) {
      retry.addEventListener("click", () => {
        retry.disabled = true;
        void store.retryTask(item).then((result) => {
          if (!result.ok) retry.disabled = false;
        }).catch(() => undefined);
      });
    }
    const dismiss = h("button", { type: "button", class: "btn btn-quiet", "aria-label": `Dismiss: ${item.title}` }, "Dismiss");
    dismiss.addEventListener("click", () => store.dismissTask(item.id));
    return h(
      "article",
      { class: "card needs-task" },
      h("h3", { class: "task-title" }, item.title),
      item.reason ? h("p", { class: "reason" }, item.reason) : null,
      stamp(item.ts),
      h("div", { class: "row-actions" }, retry, dismiss),
    );
  }

  function needsView() {
    const changed = createDiff();
    const host = h("div", { class: "needs-list", role: "region", "aria-label": "Things that need you", "aria-live": "polite", "aria-relevant": "additions" });
    let countdowns = [];
    const el = h("div", { class: "scroller" }, h("div", { class: "column needs" }, h("h1", { class: "page-title" }, "Needs you"), host));
    return {
      el,
      tick() {
        for (const { el: line, deadline } of countdowns) line.textContent = countdownText(deadline, now());
      },
      update() {
        const cards = store.needsCards();
        const tasks = store.needsTasks();
        const sig = [state.needs.loaded, cards.map((c) => [c.id, c.deadline <= now(), c.needed, c.tasks, state.replies[c.id] ?? null, state.commands.find((x) => x.id === state.replies[c.id])?.status, state.commands.find((x) => x.id === state.replies[c.id])?.note]), tasks.map((t) => [t.id, t.title, t.reason, state.retried.includes(t.id)])];
        if (!changed("needs", sig)) return;
        countdowns = [];
        if (!state.needs.loaded) host.replaceChildren(h("p", { class: "muted" }, "Loading…"));
        else if (cards.length === 0 && tasks.length === 0) host.replaceChildren(needsEmpty());
        else host.replaceChildren(...cards.map((c) => topupCard(c, countdowns)), ...tasks.map((t) => taskCard(t)));
      },
    };
  }

  // ---- build: stages, milestones, approvals and instructions ---------------------------------

  function stateTag(state) {
    return h("span", { class: `bstate bstate-${state}` }, BUILD_STATE_LABELS[state] ?? state);
  }

  /** One button that sends a command and stays disabled until the answer is in. */
  function actionButton(label, aria, send, extra = "") {
    const button = h("button", { type: "button", class: `btn ${extra}`.trim(), "aria-label": aria }, label);
    button.addEventListener("click", () => {
      button.disabled = true;
      void send().then((result) => {
        if (!result?.ok) button.disabled = false;
      }).catch(() => {
        button.disabled = false;
      });
    });
    return button;
  }

  function stageItem(stage) {
    const name = STAGE_LABELS[stage.name] ?? stage.name;
    const parts = [h("span", { class: "build-name" }, name), stateTag(stage.state)];
    if (stage.detail) parts.push(h("p", { class: "build-note" }, stage.detail));
    if (stage.url) parts.push(h("a", { class: "build-link", href: stage.url, target: "_blank", rel: "noopener noreferrer" }, stage.url));
    if (stage.waiting) {
      parts.push(
        h(
          "div",
          { class: "build-actions" },
          actionButton("Approve", `Approve ${name}`, () => store.answerStage(stage.name, "approve"), "btn-primary"),
          actionButton("Reject", `Reject ${name}`, () => store.answerStage(stage.name, "reject")),
        ),
      );
    }
    return h("li", { class: stage.waiting ? "build-item is-waiting" : "build-item" }, ...parts);
  }

  function milestoneItem(milestone, current) {
    const parts = [h("span", { class: "build-id" }, milestone.label), h("span", { class: "build-name" }, milestone.title || milestone.label), stateTag(milestone.state)];
    if (milestone.reason) parts.push(h("p", { class: "build-note" }, milestone.reason));
    const actions = [];
    if (milestone.state !== "done" && milestone.state !== "skipped") {
      actions.push(actionButton("Skip", `Skip ${milestone.label}`, () => store.sendInstruction("skip", milestone.label)));
    }
    if (milestone.state === "needs_you" || milestone.state === "parked" || milestone.state === "skipped") {
      actions.push(actionButton("Retry", `Retry ${milestone.label}`, () => store.sendInstruction("retry", milestone.label)));
    }
    if (actions.length > 0) parts.push(h("div", { class: "build-actions" }, ...actions));
    return h("li", { class: current ? "build-item is-current" : "build-item" }, ...parts);
  }

  function buildScreen() {
    const changed = createDiff();
    const host = h("div", { class: "build", role: "region", "aria-label": "Build progress", "aria-live": "polite", "aria-relevant": "additions" });
    const el = h("div", { class: "scroller" }, h("div", { class: "column" }, h("h1", { class: "page-title" }, "Build"), host));
    return {
      el,
      update() {
        const session = store.budgetSession();
        const info = deriveBuild(session ? (state.events[session.id] ?? []) : []);
        const sig = [session?.id, session?.tokens_used, session?.budget_tokens, info];
        if (!changed("build", sig)) return;
        if (!session || !info.isBuild) {
          host.replaceChildren(h("p", { class: "muted" }, session ? "This session is not a build." : "No build yet."));
          return;
        }
        const summary = h(
          "div",
          { class: "build-summary" },
          h("span", null, `Current: ${info.current ? `${info.current.label} ${info.current.title}` : "none"}`),
          h("span", null, tokensLine(session)),
          info.paused ? h("span", null, "Paused") : null,
        );
        const controls = h(
          "div",
          { class: "build-controls" },
          actionButton("Pause", "Pause the build", () => store.sendInstruction("pause")),
          actionButton("Resume", "Resume the build", () => store.sendInstruction("resume")),
        );
        host.replaceChildren(
          summary,
          controls,
          h("section", { class: "build-section", "aria-label": "Stages" }, h("h2", { class: "card-heading" }, "Stages"), h("ul", { class: "build-list" }, ...info.stages.map((s) => stageItem(s)))),
          h("section", { class: "build-section", "aria-label": "Milestones" }, h("h2", { class: "card-heading" }, "Milestones"), h("ul", { class: "build-list" }, ...info.milestones.map((m) => milestoneItem(m, m.id === info.current?.id)))),
        );
      },
    };
  }

  function describeCommand(command) {
    if (command.type === "instruction") return `Instruction: ${command.payload?.text ?? ""}`;
    if (command.type === "approve" || command.type === "reject") return `${command.type === "approve" ? "Approve" : "Reject"} ${command.payload?.stage ?? "a stage"}`;
    if (command.type === "topup") return `Top-up of ${formatTokens(command.payload?.tokens)} tokens`;
    if (command.type === "stop") return "Stop the night";
    return "New prompt";
  }

  const COMMAND_STATUS = { pending: "Pending", taken: "Taken", done: "Done", rejected: "Rejected" };

  function commandRows() {
    const recent = state.commands.slice(0, 4);
    if (recent.length === 0) return [h("p", { class: "muted" }, "Nothing sent yet.")];
    return recent.map((command) =>
      h(
        "div",
        { class: "command" },
        h("span", { class: "command-text" }, describeCommand(command)),
        h("span", { class: `badge cmd-${command.status}` }, COMMAND_STATUS[command.status] ?? command.status),
        command.note ? h("span", { class: "command-note" }, command.note) : null,
      ),
    );
  }

  // ---- render loop ---------------------------------------------------------------------------

  /** What the "Needs you" screen depends on that changes with the clock alone. */
  function needsClockKey() {
    return JSON.stringify([store.needsBadge(), store.needsCards().map((c) => c.deadline <= now())]);
  }

  function render() {
    applyTheme();
    renderToasts();
    if (!state.user) {
      renderAuth();
      return;
    }
    if (ui.mode !== "app") buildShell();
    ui.needsKey = needsClockKey();
    const route = effectiveRoute();
    renderSidebar();
    renderTop(route);
    renderView(route);
    afterRender();
    if (ui.focusMenu) {
      ui.focusMenu = false;
      els.history.querySelector(".menu-item")?.focus();
    }
  }

  // ---- global events -------------------------------------------------------------------------

  listen(document, "keydown", (event) => {
    const mod = event.ctrlKey || event.metaKey;
    const key = String(event.key).toLowerCase();
    if (event.key === "Escape") {
      if (ui.menuId) {
        const id = ui.menuId;
        ui.menuId = null;
        render();
        document.querySelector(`[data-menu-btn="${id}"]`)?.focus();
      } else if (ui.mode === "app") {
        closeDrawer();
      }
      return;
    }
    if (!mod || ui.mode !== "app") return;
    if (key === "k" && !event.shiftKey) {
      event.preventDefault();
      if (!state.sidebarOpen) store.setSidebar(true);
      els.search.focus();
    } else if (key === "o" && event.shiftKey) {
      event.preventDefault();
      startNew();
    } else if (key === "b" && !event.shiftKey) {
      event.preventDefault();
      toggleSidebar();
    }
  });
  listen(document, "click", (event) => {
    if (ui.menuId && !event.target.closest?.(".row")) {
      ui.menuId = null;
      render();
    }
  });
  listen(window, "online", () => store.setOnline(true));
  listen(window, "offline", () => store.setOnline(false));
  const unsubscribe = store.subscribe(render);
  const clock = setInterval(() => {
    if (ui.mode === "app") renderConnection();
  }, 5000);
  const countdownClock = setInterval(() => {
    if (ui.mode !== "app") return;
    ui.view?.tick?.();
    if (needsClockKey() !== ui.needsKey) render();
  }, 1000);

  function start() {
    store.start();
    render();
  }

  function destroy() {
    unsubscribe();
    clearInterval(clock);
    clearInterval(countdownClock);
    store.stopPolling();
    for (const undo of cleanups.splice(0)) undo();
    document.querySelectorAll(".backdrop").forEach((node) => node.remove());
    root.replaceChildren();
    toastsEl.replaceChildren();
  }

  return { store, start, destroy, render };
}

export function registerServiceWorker(win = window) {
  if (!win.navigator?.serviceWorker) return;
  void win.navigator.serviceWorker.register("sw.js").catch(() => undefined);
}

if (!globalThis.__MOONLIGHTER_TEST__) {
  createApp().start();
  registerServiceWorker();
}
