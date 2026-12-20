import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { taskFromPrompt, type Config } from "@moonlighter/agents";
import { postToInbox, takeInbox, type InboxMessage } from "./inbox.ts";
import { Ledger } from "./ledger.ts";
import { ledgerPath, runNight as realRunNight } from "./night.ts";
import { daemonRunning, takeStopRequest } from "./stop.ts";

export interface ServeOptions {
  /** How often to look for work while idle or while another night holds the lock. Default 3 seconds. */
  pollMs?: number;
  /** Ends the loop (between sessions) when aborted. */
  signal?: AbortSignal;
  /** Replaces `runNight`. For tests. */
  runNight?: typeof realRunNight;
  log?: (who: string, message: string) => void;
}

type PromptMessage = Extract<InboxMessage, { type: "task" }>;

function hasActiveNight(config: Config): boolean {
  if (!existsSync(ledgerPath(config))) return false;
  const ledger = new Ledger(ledgerPath(config));
  try {
    return ledger.activeNight() !== null;
  } finally {
    ledger.close();
  }
}

/**
 * Waits for prompts and runs each as its own night with exactly one task, one after another.
 * Returns when a stop was requested or the signal was aborted.
 */
export async function runServe(config: Config, options: ServeOptions = {}): Promise<void> {
  const pollMs = options.pollMs ?? 3000;
  const runNight = options.runNight ?? realRunNight;
  const log = options.log ?? ((who: string, message: string) => console.log(`${new Date().toISOString()}  ${who}  ${message}`));
  const { signal } = options;
  const stopped = (): boolean => signal?.aborted === true || takeStopRequest(config.stateDir);
  const wait = async (): Promise<void> => {
    try {
      await sleep(pollMs, undefined, { signal });
    } catch {
      // Aborted: the loop notices at the top.
    }
  };

  let announced: "idle" | "busy" | null = null;
  const announce = (state: "idle" | "busy", message: string): void => {
    if (announced === state) return;
    announced = state;
    log("serve", message);
  };

  for (;;) {
    if (stopped()) return;
    if (daemonRunning(config.stateDir)) {
      announce("busy", "a night is running; prompts wait until it ends");
      await wait();
      continue;
    }

    if (hasActiveNight(config)) {
      announced = null;
      log("serve", "resuming an interrupted session");
      try {
        const status = await runNight(config, {
          plan: async () => {
            throw new Error("no new night is planned while resuming");
          },
        });
        if (status === "stopped") return;
      } catch (error) {
        log("serve", `the interrupted session failed: ${(error as Error).message}`);
        await wait();
      }
      continue;
    }

    const queue: PromptMessage[] = takeInbox(config.stateDir, ["task"]);
    if (queue.length === 0) {
      announce("idle", "waiting for prompts");
      await wait();
      continue;
    }

    announced = null;
    while (queue.length > 0) {
      const message = queue.shift() as PromptMessage;
      let status = "finished";
      try {
        const task = taskFromPrompt(message.text);
        log("serve", `prompt session ${task.id}: ${task.title}`);
        status = await runNight(config, { plan: async () => [task] });
      } catch (error) {
        log("serve", `prompt failed: ${(error as Error).message}`);
        // Another daemon took the lock first: the prompt is not lost, it goes back to the queue.
        if (daemonRunning(config.stateDir)) queue.unshift(message);
      }
      if (status === "stopped" || stopped()) {
        for (const left of queue) postToInbox(config.stateDir, left);
        return;
      }
      if (daemonRunning(config.stateDir)) break;
    }
    // Prompts left over because a night took the lock go back so they wait their turn.
    for (const left of queue) postToInbox(config.stateDir, left);
  }
}
