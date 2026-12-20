const COULD_NOT = /\bcould not (read|restore|be started)\b|\bfailed\b|\bskipped\b|\bis off\b|\bis not available\b|\bnot supported\b/i;

const ADVICE: Partial<Record<NodeJS.Platform, string>> = {
  win32: "Run the terminal as administrator, or set the lid close action once by hand in Power Options.",
  darwin: "Run Moonlighter as root or allow passwordless sudo for pmset, or turn off sleep by hand in System Settings.",
  linux: "Install systemd-inhibit, or turn off suspend on lid close by hand in the system power settings.",
};

const FALLBACK_ADVICE = "Keep the machine awake by hand, or run the night on a supported system.";

function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/**
 * What an unattended night cannot rely on. Reads the notes `startAwake` returned: any note that says a
 * setting could not be read or changed, or that awake mode could not start, becomes one sentence that
 * ends with what to do. An empty list means awake mode is confirmed.
 */
export function unattendedProblems(notes: string[], platform: NodeJS.Platform = process.platform): string[] {
  const advice = ADVICE[platform] ?? FALLBACK_ADVICE;
  return notes.filter((note) => COULD_NOT.test(note)).map((note) => `Awake mode is not confirmed: ${sentence(note)} ${advice}`);
}
