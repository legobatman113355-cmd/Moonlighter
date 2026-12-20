const isWordChar = (char: string | undefined): boolean => char !== undefined && /[A-Za-z0-9_]/.test(char);
const isSeparator = (char: string | undefined): boolean => char === "/" || char === "\\";
const endsName = (char: string | undefined): boolean =>
  char === undefined || isSeparator(char) || char === '"' || char === "'" || char === "`" || /\s/.test(char);

/** Where the name after `<prefix length>` ends, or -1 when there is no name. */
function nameEnd(text: string, from: number): number {
  let end = from;
  while (end < text.length && !endsName(text[end])) end++;
  return end > from ? end : -1;
}

/** The index just after a home directory (`C:\Users\name`, `/home/name`, `/Users/name`) starting at `at`, or -1. */
function homeEnd(text: string, at: number): number {
  if (isWordChar(text[at - 1])) return -1;
  const char = text[at] ?? "";
  if (/[A-Za-z]/.test(char) && text[at + 1] === ":" && isSeparator(text[at + 2])) {
    if (text.slice(at + 3, at + 8).toLowerCase() !== "users" || !isSeparator(text[at + 8])) return -1;
    return nameEnd(text, at + 9);
  }
  if (char === "/") {
    if (text.startsWith("/home/", at)) return nameEnd(text, at + 6);
    if (text.startsWith("/Users/", at)) return nameEnd(text, at + 7);
  }
  return -1;
}

/**
 * Makes text safe to leave the laptop: home directories become `~`, whitespace collapses to single
 * spaces, and the result is at most `max` characters (the last one an ellipsis when cut). One pass, linear time.
 */
export function cleanText(text: string, max: number): string {
  if (max <= 0) return "";
  const parts: string[] = [];
  let length = 0;
  let pendingSpace = false;
  let at = 0;
  // Stops once there is more than enough text: the rest would be cut anyway.
  while (at < text.length && length <= max) {
    const char = text[at] as string;
    if (/\s/.test(char)) {
      pendingSpace = length > 0;
      at++;
      continue;
    }
    const end = homeEnd(text, at);
    const piece = end >= 0 ? "~" : char;
    if (pendingSpace) {
      parts.push(" ");
      length++;
      pendingSpace = false;
    }
    parts.push(piece);
    length += piece.length;
    at = end >= 0 ? end : at + 1;
  }
  const clean = parts.join("");
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}
