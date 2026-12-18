// Wires the DOM to the API client. Nothing from the API is ever inserted as HTML: only textContent and createElement.
import { createClient } from "./api.js";
import { burnSeries, clampText, describeAge, formatTokens, parsePairHash, quietEvent, statusLabel, topupAction } from "./logic.js";

const TABS = ["tonight", "budget", "needs", "compose"];
const MAX_NOTE = 2000;
const POLL_MS = 10_000;
const THROTTLE_MS = 1000;
const MAX_TIMELINE = 50;
const SVG_NS = "http://www.w3.org/2000/svg";

/** A readable default name for this phone, from its user agent. */
export function defaultDeviceName(userAgent) {
  const ua = typeof userAgent === "string" ? userAgent : "";
  if (/iPhone/i.test(ua)) return "iPhone";
  if (/iPad/i.test(ua)) return "iPad";
  if (/Android/i.test(ua)) return "Android phone";
  return "phone";
}

/** The token in pasted text: a whole pairing link, a `#pair=` fragment or the bare token. */
export function tokenFromInput(text) {
  const value = typeof text === "string" ? text.trim() : "";
  const hashAt = value.indexOf("#");
  if (hashAt >= 0) return parsePairHash(value.slice(hashAt)) ?? "";
  return value;
}

export function registerServiceWorker(nav) {
  if (!nav || !("serviceWorker" in nav)) return Promise.resolve(false);
  return nav.serviceWorker.register("sw.js").then(
    () => true,
    () => false,
  );
}

function make(doc, tag, cls, text) {
  const node = doc.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function svg(doc, tag, attrs, text) {
  const node = doc.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs ?? {})) node.setAttribute(name, String(value));
  if (text !== undefined) node.textContent = text;
  return node;
}

const eventKey = (e) => `${e.at}\u0000${e.kind}\u0000${e.detail}`;

export function createApp({ document: doc, window: win, client, now = Date.now }) {
  const $ = (id) => doc.getElementById(id);
  let timeline = [];
  let tab = "tonight";
  let inApp = false;
  let closeStream = null;
  let pollId = null;
  let pending = null;
  let lastRefresh = 0;
  let fetchFailed = false;
  let streamOffline = false;
  let kind = "instruction";
  let sending = false;
  let lastFocus = null;

  // ---- shared bits ----

  function message(node, text, isError) {
    node.textContent = text;
    node.classList.toggle("error", Boolean(isError));
  }

  function updateBanner() {
    $("offline-banner").hidden = !(fetchFailed || streamOffline);
  }

  function pill(status) {
    const label = statusLabel(status);
    const node = make(doc, "span", `pill tone-${label.tone}`);
    node.append(make(doc, "span", "icon", label.icon), doc.createTextNode(` ${label.text}`));
    node.firstChild.setAttribute("aria-hidden", "true");
    return node;
  }

  // ---- dialogs ----

  function openOverlay(id, focusId) {
    lastFocus = doc.activeElement;
    $(id).hidden = false;
    $(focusId).focus();
  }

  function closeOverlay(id) {
    $(id).hidden = true;
    if (lastFocus && typeof lastFocus.focus === "function") lastFocus.focus();
  }

  // ---- tabs ----

  function showTab(name, updateHash = true) {
    tab = TABS.includes(name) ? name : "tonight";
    for (const id of TABS) {
      const selected = id === tab;
      const button = $(`tab-${id}`);
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
      $(`panel-${id}`).hidden = !selected || !inApp;
    }
    if (updateHash && win.location.hash !== `#${tab}`) win.history.replaceState(null, "", `#${tab}`);
  }

  function routeFromHash() {
    const name = win.location.hash.replace(/^#/, "");
    showTab(TABS.includes(name) ? name : "tonight", false);
  }

  // ---- pairing ----

  function showPairing(error) {
    inApp = false;
    stopLive();
    $("pair-screen").hidden = false;
    $("tabbar").hidden = true;
    $("settings-btn").hidden = true;
    $("offline-banner").hidden = true;
    for (const id of TABS) $(`panel-${id}`).hidden = true;
    if (!$("device-name").value) $("device-name").value = client.deviceName() || defaultDeviceName(win.navigator?.userAgent);
    message($("pair-error"), error ?? "", true);
    $("pair-error").hidden = !error;
  }

  async function pairWith(token) {
    if (!token) return showPairing("Paste the pairing link or token from your computer.");
    const name = ($("device-name").value || "phone").trim().slice(0, 40) || "phone";
    $("pair-btn").disabled = true;
    try {
      await client.pair(token, name);
    } catch (error) {
      $("pair-btn").disabled = false;
      return showPairing(error.message);
    }
    $("pair-btn").disabled = false;
    $("pair-input").value = "";
    enterApp();
  }

  // ---- rendering: tonight ----

  function renderTimeline() {
    const shown = timeline
      .map((e) => ({ e, view: quietEvent(e.kind) }))
      .filter((x) => x.view)
      .slice(-MAX_TIMELINE)
      .reverse();
    const list = $("timeline");
    list.replaceChildren();
    if (shown.length === 0) list.append(make(doc, "li", "empty", "No events yet."));
    for (const { e, view } of shown) {
      const li = make(doc, "li", `event tone-${view.tone}`);
      const icon = make(doc, "span", "icon", view.icon);
      icon.setAttribute("aria-hidden", "true");
      const text = make(doc, "span", "text", view.text);
      li.append(icon, text);
      if (view.showDetail && e.detail) li.append(make(doc, "span", "detail", clampText(e.detail, 140)));
      li.append(make(doc, "time", "age", describeAge(e.at, now())));
      list.append(li);
    }
  }

  function addEvents(events) {
    const seen = new Set(timeline.map(eventKey));
    let added = false;
    for (const e of events) {
      if (!e || typeof e.kind !== "string" || seen.has(eventKey(e))) continue;
      seen.add(eventKey(e));
      timeline.push({ at: e.at, kind: e.kind, detail: typeof e.detail === "string" ? e.detail : "" });
      added = true;
    }
    if (added) {
      timeline.sort((a, b) => String(a.at).localeCompare(String(b.at)));
      timeline = timeline.slice(-200);
    }
    renderTimeline();
  }

  function renderTonight(data) {
    const night = data.night;
    const holder = $("night-pill");
    holder.replaceChildren(pill(night ? night.status : "none"));
    holder.className = "";
    $("current").textContent = data.current
      ? `Now: ${data.current.title}${data.current.step ? ` \u2014 ${data.current.step}` : ""}`
      : "No task running.";
    const list = $("task-list");
    list.replaceChildren();
    for (const task of data.tasks ?? []) {
      const li = make(doc, "li", "card task");
      li.append(make(doc, "span", "title", task.title), pill(task.status), make(doc, "span", "tokens", `${formatTokens(task.tokens)} tokens`));
      list.append(li);
    }
    if (!(data.tasks ?? []).length) list.append(make(doc, "li", "empty", "No tasks."));
    $("stop-btn").disabled = !data.running;
    addEvents(data.events ?? []);
  }

  // ---- rendering: budget ----

  function renderChart(data) {
    const series = burnSeries(data);
    const w = 320;
    const h = 200;
    const left = 52;
    const right = 12;
    const top = 12;
    const bottom = 36;
    const n = series.points.length;
    const x = (i) => left + (n === 0 ? 0 : (i / n) * (w - left - right));
    const y = (v) => h - bottom - (v / series.max) * (h - top - bottom);
    const summary =
      n === 0
        ? `Burn-down chart: no tasks yet. Budget ${formatTokens(series.budget)} tokens.`
        : `Burn-down chart: ${n} tasks, estimated ${formatTokens(series.points[n - 1].estimate)} tokens in total, ` +
          `budget ${formatTokens(series.budget)} tokens.`;
    const chart = svg(doc, "svg", { viewBox: `0 0 ${w} ${h}`, class: "burn", role: "img", "aria-label": summary });
    chart.append(svg(doc, "title", {}, summary));
    chart.append(svg(doc, "line", { class: "axis", x1: left, y1: top, x2: left, y2: h - bottom }));
    chart.append(svg(doc, "line", { class: "axis", x1: left, y1: h - bottom, x2: w - right, y2: h - bottom }));
    chart.append(svg(doc, "text", { class: "label", x: left - 4, y: h - bottom, "text-anchor": "end" }, "0"));
    chart.append(svg(doc, "text", { class: "label", x: left - 4, y: top + 8, "text-anchor": "end" }, formatTokens(series.max)));
    chart.append(svg(doc, "text", { class: "label", x: (left + w - right) / 2, y: h - 6, "text-anchor": "middle" }, "Tasks (in order)"));
    chart.append(svg(doc, "text", { class: "label", x: 4, y: top + 8 }, "Tokens"));
    if (series.budget > 0) {
      chart.append(svg(doc, "line", { class: "budget-line", x1: left, y1: y(series.budget), x2: w - right, y2: y(series.budget) }));
      chart.append(svg(doc, "text", { class: "label", x: w - right, y: y(series.budget) - 3, "text-anchor": "end" }, "Budget"));
    }
    if (n > 0) {
      const est = [`${x(0)},${y(0)}`, ...series.points.map((p, i) => `${x(i + 1)},${y(p.estimate)}`)];
      chart.append(svg(doc, "polyline", { class: "estimate-line", points: est.join(" ") }));
      const known = series.points.map((p, i) => ({ p, i })).filter(({ p }) => p.actual !== null);
      if (known.length > 0) {
        const act = [`${x(0)},${y(0)}`, ...known.map(({ p, i }) => `${x(i + 1)},${y(p.actual)}`)];
        chart.append(svg(doc, "polyline", { class: "actual-line", points: act.join(" ") }));
      }
      chart.append(svg(doc, "text", { class: "label", x: x(n), y: h - bottom + 12, "text-anchor": "end" }, String(n)));
    }
    const legend = make(doc, "p", "legend");
    legend.append(make(doc, "span", "key actual", "\u2014 Actual"), make(doc, "span", "key estimate", "- - Estimated"), make(doc, "span", "key budget", "\u00B7\u00B7\u00B7 Budget"));
    $("chart").replaceChildren(chart, legend);
  }

  function renderBudget(data) {
    $("b-spent").textContent = formatTokens(data.spentTokens);
    $("b-budget").textContent = formatTokens(data.budgetTokens);
    $("b-remaining").textContent = formatTokens(data.remainingTokens);
    $("b-topped").textContent = formatTokens(data.toppedUpTokens);
    $("b-estimated").hidden = !data.estimated;
    renderChart(data);
    const rows = $("budget-rows");
    rows.replaceChildren();
    const tasks = data.tasks ?? [];
    for (const task of tasks) {
      const tr = make(doc, "tr");
      const actual = typeof task.actualTokens === "number" ? formatTokens(task.actualTokens) : "\u2013";
      tr.append(make(doc, "td", "", task.title), make(doc, "td", "num", formatTokens(task.estimatedTokens)), make(doc, "td", "num", actual));
      rows.append(tr);
    }
    if (tasks.length === 0) {
      const tr = make(doc, "tr");
      const td = make(doc, "td", "empty", "No tasks.");
      td.colSpan = 3;
      tr.append(td);
      rows.append(tr);
    }
    const f = data.forecast ?? { fits: [], dropped: [], topUpNeeded: 0 };
    const fits = f.fits?.length ?? 0;
    const dropped = f.dropped?.length ?? 0;
    let text = `${fits} waiting task(s) fit in the remaining budget.`;
    if (dropped > 0) text += ` ${dropped} will be dropped.`;
    if (f.topUpNeeded > 0) text += ` About ${formatTokens(f.topUpNeeded)} more tokens would let them all run.`;
    else if (dropped === 0) text += " No top-up needed.";
    $("forecast").textContent = text;
  }

  // ---- rendering: needs you ----

  function actionButton(item, action, result) {
    const button = make(doc, "button", "action", action.label);
    button.type = "button";
    button.addEventListener("click", async () => {
      button.disabled = true;
      message(result, "Sending\u2026", false);
      try {
        await client.post(action.endpoint, action.body);
        message(result, "Sent.", false);
      } catch (error) {
        message(result, error.message, true);
        button.disabled = false;
      }
    });
    return button;
  }

  function renderNeeds(data) {
    const items = Array.isArray(data.items) ? data.items : [];
    const list = $("needs-list");
    list.replaceChildren();
    $("needs-empty").hidden = items.length > 0;
    const badge = $("needs-badge");
    badge.hidden = items.length === 0;
    badge.textContent = String(items.length);
    for (const item of items) {
      const li = make(doc, "li", `card need need-${String(item.kind).replace(/[^a-z_]/g, "")}`);
      const label = item.kind === "dropped" ? "Not started" : "Needs you";
      li.append(make(doc, "span", "pill tone-needs", `\u26A0 ${label}`), make(doc, "h3", "", item.title), make(doc, "p", "", item.detail));
      const result = make(doc, "p", "result");
      result.setAttribute("role", "status");
      const actions = (Array.isArray(item.actions) ? item.actions : []).filter(
        (a) => a && typeof a.label === "string" && typeof a.endpoint === "string" && a.endpoint.startsWith("/api/") && (a.endpoint !== "/api/topup" || a === topupAction(item)),
      );
      const row = make(doc, "div", "row");
      for (const action of actions) row.append(actionButton(item, action, result));
      li.append(row, result);
      list.append(li);
    }
  }

  // ---- data ----

  async function refreshAll() {
    lastRefresh = now();
    const results = await Promise.allSettled([client.get("/api/tonight"), client.get("/api/budget"), client.get("/api/needs")]);
    const [tonight, budget, needs] = results;
    if (!inApp) return;
    if (tonight.status === "fulfilled") renderTonight(tonight.value);
    if (budget.status === "fulfilled") renderBudget(budget.value);
    if (needs.status === "fulfilled") renderNeeds(needs.value);
    fetchFailed = results.some((r) => r.status === "rejected" && r.reason?.status === 0);
    updateBanner();
  }

  function scheduleRefresh() {
    if (pending) return;
    pending = setTimeout(
      () => {
        pending = null;
        void refreshAll();
      },
      Math.max(0, THROTTLE_MS - (now() - lastRefresh)),
    );
  }

  function startLive() {
    stopLive();
    closeStream = client.stream(
      (event) => {
        addEvents([event]);
        scheduleRefresh();
      },
      (state) => {
        streamOffline = state === "offline";
        updateBanner();
      },
    );
    pollId = setInterval(() => void refreshAll(), POLL_MS);
  }

  function stopLive() {
    if (closeStream) closeStream();
    closeStream = null;
    if (pollId) clearInterval(pollId);
    pollId = null;
    if (pending) clearTimeout(pending);
    pending = null;
  }

  function enterApp() {
    inApp = true;
    fetchFailed = false;
    streamOffline = false;
    $("pair-screen").hidden = true;
    $("tabbar").hidden = false;
    $("settings-btn").hidden = false;
    routeFromHash();
    void refreshAll();
    startLive();
  }

  function unpair() {
    client.clearKey();
    timeline = [];
    $("settings-sheet").hidden = true;
    showPairing("");
  }

  // ---- actions ----

  async function sendTopup(tokens, button) {
    const result = $("topup-result");
    for (const b of doc.querySelectorAll(".preset")) b.disabled = true;
    message(result, "Sending\u2026", false);
    try {
      await client.post("/api/topup", { tokens });
      message(result, `Top-up of ${formatTokens(tokens)} tokens requested. The crew picks it up when it is waiting for one.`, false);
      void refreshAll();
    } catch (error) {
      message(result, error.message, true);
    }
    for (const b of doc.querySelectorAll(".preset")) b.disabled = false;
    button.focus();
  }

  async function stopNow() {
    closeOverlay("confirm-dialog");
    const result = $("stop-result");
    $("stop-btn").disabled = true;
    message(result, "Sending\u2026", false);
    try {
      const reply = await client.post("/api/stop", {});
      message(
        result,
        reply?.running ? "Stop requested. The crew finishes the current task, then stops." : "Stop requested. No night is running right now.",
        false,
      );
      void refreshAll();
    } catch (error) {
      message(result, error.message, true);
      $("stop-btn").disabled = false;
    }
  }

  function updateCompose() {
    const text = $("compose-text").value;
    const length = text.length;
    const over = length > MAX_NOTE;
    const count = $("compose-count");
    count.textContent = `${length} / ${MAX_NOTE}${over ? " \u2014 too long" : ""}`;
    count.classList.toggle("error", over);
    $("compose-send").disabled = sending || over || text.trim().length === 0;
  }

  function setKind(next) {
    kind = next;
    $("kind-instruction").setAttribute("aria-pressed", String(kind === "instruction"));
    $("kind-goal").setAttribute("aria-pressed", String(kind === "goal"));
  }

  async function sendCompose() {
    const text = $("compose-text").value.trim();
    if (!text || text.length > MAX_NOTE) return;
    const result = $("compose-result");
    sending = true;
    updateCompose();
    message(result, "Sending\u2026", false);
    try {
      await client.post("/api/compose", { kind, text });
      $("compose-text").value = "";
      message(result, "Saved in tonight's report. The crew does not act on it automatically yet.", false);
    } catch (error) {
      message(result, error.message, true);
    }
    sending = false;
    updateCompose();
  }

  // ---- start ----

  function onHashChange() {
    if (inApp) routeFromHash();
  }

  function onKeyDown(event) {
    if (event.key !== "Escape") return;
    for (const id of ["confirm-dialog", "settings-sheet"]) if (!$(id).hidden) closeOverlay(id);
  }

  function destroy() {
    stopLive();
    win.removeEventListener("hashchange", onHashChange);
    doc.removeEventListener("keydown", onKeyDown);
  }

  function bind() {
    for (const id of TABS) $(`tab-${id}`).addEventListener("click", () => showTab(id));
    win.addEventListener("hashchange", onHashChange);
    $("pair-btn").addEventListener("click", () => void pairWith(tokenFromInput($("pair-input").value)));
    $("stop-btn").addEventListener("click", () => {
      $("confirm-text").textContent = "Stop after the current task? The crew will not start another one tonight.";
      openOverlay("confirm-dialog", "confirm-no");
    });
    $("confirm-no").addEventListener("click", () => closeOverlay("confirm-dialog"));
    $("confirm-yes").addEventListener("click", () => void stopNow());
    for (const button of doc.querySelectorAll(".preset")) {
      button.addEventListener("click", () => void sendTopup(Number(button.dataset.tokens), button));
    }
    $("compose-text").addEventListener("input", updateCompose);
    $("kind-instruction").addEventListener("click", () => setKind("instruction"));
    $("kind-goal").addEventListener("click", () => setKind("goal"));
    $("compose-send").addEventListener("click", () => void sendCompose());
    $("settings-btn").addEventListener("click", () => {
      $("settings-name").textContent = client.deviceName() || "phone";
      $("settings-api").textContent = win.location.origin;
      openOverlay("settings-sheet", "settings-close");
    });
    $("settings-close").addEventListener("click", () => closeOverlay("settings-sheet"));
    $("unpair-btn").addEventListener("click", unpair);
    doc.addEventListener("keydown", onKeyDown);
    client.onUnpaired(() => {
      if (!inApp && !$("pair-screen").hidden) return;
      timeline = [];
      showPairing("This phone is no longer paired. Pair it again.");
    });
  }

  async function start() {
    bind();
    updateCompose();
    $("device-name").value = client.deviceName() || defaultDeviceName(win.navigator?.userAgent);
    const token = parsePairHash(win.location.hash);
    if (token) {
      // The token is read once and leaves the address bar before anything else happens.
      win.history.replaceState(null, "", `${win.location.pathname}${win.location.search}`);
      await pairWith(token);
    } else if (client.hasKey()) {
      enterApp();
    } else {
      showPairing("");
    }
  }

  return { start, refreshAll, showTab, stopLive, destroy };
}

function boot() {
  const client = createClient({
    fetch: (...args) => globalThis.fetch(...args),
    storage: globalThis.localStorage,
    EventSource: globalThis.EventSource,
  });
  const app = createApp({ document, window, client });
  void app.start();
  void registerServiceWorker(globalThis.navigator);
}

if (!globalThis.__MOONLIGHTER_TEST__) boot();
