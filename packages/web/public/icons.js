// Small inline SVG icons, drawn here and built with the DOM (never from strings).

const NS = "http://www.w3.org/2000/svg";

// Each icon is a list of [tag, attributes] on a 24 x 24 grid, stroked with currentColor.
const SHAPES = {
  moon: [["path", { d: "M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z" }]],
  plus: [["path", { d: "M12 5v14M5 12h14" }]],
  sidebar: [
    ["rect", { x: "3.5", y: "4.5", width: "17", height: "15", rx: "3" }],
    ["path", { d: "M9.5 4.5v15" }],
  ],
  search: [
    ["circle", { cx: "11", cy: "11", r: "6.5" }],
    ["path", { d: "m16 16 4 4" }],
  ],
  more: [
    ["circle", { cx: "5.5", cy: "12", r: "1.2" }],
    ["circle", { cx: "12", cy: "12", r: "1.2" }],
    ["circle", { cx: "18.5", cy: "12", r: "1.2" }],
  ],
  send: [["path", { d: "M12 19V6M6.5 11.5 12 6l5.5 5.5" }]],
  check: [["path", { d: "m5 12.5 4.5 4.5L19 7.5" }]],
  alert: [["path", { d: "M12 7v6M12 16.5v.5" }]],
  cross: [["path", { d: "m7 7 10 10M17 7 7 17" }]],
  stop: [["rect", { x: "7", y: "7", width: "10", height: "10", rx: "2" }]],
  circle: [["circle", { cx: "12", cy: "12", r: "4.5" }]],
  dot: [["circle", { cx: "12", cy: "12", r: "4", fill: "currentColor" }]],
  sun: [
    ["circle", { cx: "12", cy: "12", r: "4" }],
    ["path", { d: "M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4" }],
  ],
  signout: [["path", { d: "M9 4.5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h3M14 8l4 4-4 4M18 12H9" }]],
  budget: [
    ["circle", { cx: "12", cy: "12", r: "8" }],
    ["path", { d: "M12 7.5v9M9.5 10c0-1 1-1.6 2.5-1.6s2.5.6 2.5 1.6c0 2.2-5 1-5 3.4 0 1 1 1.7 2.5 1.7s2.5-.7 2.5-1.7" }],
  ],
  night: [
    ["path", { d: "M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z" }],
    ["path", { d: "M17 4v3M15.5 5.5h3" }],
  ],
  pencil: [["path", { d: "m5 19 .8-3.6L16.2 5a1.9 1.9 0 0 1 2.7 2.7L8.6 18.2z" }]],
  trash: [["path", { d: "M5 7h14M10 7V5h4v2M7 7l.8 12h8.4L17 7M10.5 11v5M13.5 11v5" }]],
  eye: [
    ["path", { d: "M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" }],
    ["circle", { cx: "12", cy: "12", r: "2.8" }],
  ],
  eyeOff: [
    ["path", { d: "M4 4l16 16M9.9 6A9 9 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a16 16 0 0 1-3 3.8M6.2 7.6A15.7 15.7 0 0 0 2.5 12S6 18.5 12 18.5c1.3 0 2.5-.3 3.5-.8" }],
  ],
  arrowDown: [["path", { d: "M12 5v14M6.5 13.5 12 19l5.5-5.5" }]],
};

export function icon(name, size = 18) {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", `icon icon-${name}`);
  for (const [tag, attrs] of SHAPES[name] ?? SHAPES.circle) {
    const part = document.createElementNS(NS, tag);
    for (const [key, value] of Object.entries(attrs)) part.setAttribute(key, value);
    svg.append(part);
  }
  return svg;
}

export const ICON_NAMES = Object.keys(SHAPES);

/** The icon that stands for a session status, so colour is never the only signal. */
export function statusIconName(status) {
  switch (status) {
    case "running":
      return "dot";
    case "done":
      return "check";
    case "failed":
      return "cross";
    case "stopped":
      return "stop";
    default:
      return "circle";
  }
}

/** The icon for a task outcome. */
export function outcomeIconName(status) {
  if (status === "done") return "check";
  if (status === "needs_you") return "alert";
  return "stop";
}
