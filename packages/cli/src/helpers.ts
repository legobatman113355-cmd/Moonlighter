import { taskFromPrompt, type Config } from "@moonlighter/agents";
import { describeMissing, loadCloudCredentials, type CloudCredentials } from "../../cloud/src/credentials.ts";

export type PromptCheck = { ok: true; text: string } | { ok: false; message: string };

/** Checks a prompt the way `taskFromPrompt` will, so a bad one is refused before it is queued. */
export function checkPrompt(text: string | undefined): PromptCheck {
  if (text === undefined) return { ok: false, message: 'usage: moonlighter task "<prompt>"' };
  try {
    taskFromPrompt(text);
    return { ok: true, text };
  } catch (error) {
    return { ok: false, message: (error as Error).message };
  }
}

export type CloudWiring =
  | { status: "off" }
  | { status: "missing"; missing: string[] }
  | { status: "ready"; credentials: CloudCredentials };

/** Whether the cloud bridge should start: enabled in the config and every sign-in variable present. */
export function cloudWiring(cloud: Config["cloud"], env: Record<string, string | undefined> = process.env): CloudWiring {
  if (!cloud.enabled) return { status: "off" };
  const credentials = loadCloudCredentials(env);
  if (credentials) return { status: "ready", credentials };
  return { status: "missing", missing: describeMissing(env) };
}

/** The arguments for the supervised child: the public command becomes its hidden loop command. */
export function childArgs(args: string[]): string[] {
  return args.map((arg) => (arg === "start" ? "night" : arg === "serve" ? "serve-loop" : arg));
}
