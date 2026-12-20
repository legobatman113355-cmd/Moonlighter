import { createHash } from "node:crypto";

const MAX_SLUG = 30;

function trimDashes(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === "-") start++;
  while (end > start && text[end - 1] === "-") end--;
  return text.slice(start, end);
}

export function resourceName(planName: string, nightId: string): string {
  const slug = trimDashes(trimDashes(planName.toLowerCase().replace(/[^a-z0-9]+/g, "-")).slice(0, MAX_SLUG));
  const hash = createHash("sha256").update(nightId).digest("hex").slice(0, 6);
  return `${slug}-${hash}`;
}
