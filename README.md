# Moonlighter

A crew of [Omega](https://github.com/future-agi/omega) agents that fixes a repo's tech debt overnight. Every change is written by [Tirion](https://www.tirioncode.com/), checked against guardrails and the repo's tests, and gated on SonarQube. You wake up to a report and some branches.

Built for the WeMakeDevs Night Shift hackathon.

## What the agents do

| Agent | Job |
| --- | --- |
| Planner | Turns open SonarQube issues and low-coverage files into tasks, ordered by value per token |
| Worker | Hands one task to Tirion (headless) in its own git worktree |
| Verifier | Checks the diff against `guardrails.yaml`, runs the tests, commits, and waits for the SonarQube PR gate |
| Dispatcher | Sends a push notice when the night ends |
| Reporter | Writes the morning report from the ledger |

## How a task runs

Each task is one Omega workflow of seven steps:

```
plan -> worktree -> tirion -> verify -> commit -> gate -> record
```

Omega checkpoints after every step, and each step's result is also recorded in a SQLite ledger before the checkpoint is written. If the process dies, a supervisor restarts it and the task continues from the first step with no recorded result. A step that finished never runs again. A step that was interrupted half-way runs again from its start.

A failed verification goes back to Tirion once. If it fails again, the task is listed under "Needs you".

## Run it

Requires Node.js 22.18+, git, [Tirion](https://github.com/tirioncode/tirion), and (for publishing) the `gh` CLI.

```sh
npm install
cp moonlighter.example.yaml moonlighter.yaml   # point it at your repo
cp .env.example .env                           # add SONAR_TOKEN

npm run moonlighter -- plan                    # preview tonight's tasks
npm run moonlighter -- start                   # run the night
npm run moonlighter -- morning                 # read the report
npm run moonlighter -- undo <task-id>          # drop one change
```

Logs and reports are written to `runs/<date>-<night-id>/`.

## Try the pull-the-plug test

```sh
npm run moonlighter -- start --pull-the-plug 10
```

The daemon kills itself at a random moment in the first 10 minutes. The supervisor restarts it and `night.log` shows `resumed at step N of 7`. You can also kill the process yourself, or close the terminal and run `start` again.

The automated version needs no Tirion or API keys. It kills a real run before, during and after each of the seven steps and asserts that no completed step ran twice:

```sh
npm test
```

## Guardrails

Edit `guardrails.yaml`. The policy is checked against the diff Tirion produced, before the tests run and before anything is committed. A blocked change never becomes a commit. A tripwire stops the whole night.

These are checks on the resulting diff. They are not a sandbox for commands Tirion or the tests run while working.

## Budget

`budget_tokens` in `moonlighter.yaml`. The Planner picks tasks by value per token, scales its estimates up when earlier tasks ran over, and does not start a task that no longer fits. Token counts come from Tirion's result file, or are estimated from characters and labelled as estimates. A task already running is not cut off when it crosses the budget.

## Goals

Put a `goals.yaml` next to your config and point `goals:` at it. A goal is a coverage target for a path or a cap on open issues of given severities. Tasks that serve an unmet goal are planned first, `moonlighter goals` shows where each goal stands and whether its tasks fit the budget, and the morning report lists them.

```yaml
goals:
  - title: Cover the policy engine
    kind: coverage
    path: packages/policy
    target: 80
  - title: No serious issues left
    kind: issues
    severities: [BLOCKER, CRITICAL]
    max_open: 0
```

## Awake mode, stop and top-ups

- With `awake: true` the machine stays awake while a night runs (Windows `powercfg`, macOS `caffeinate`/`pmset`, Linux `systemd-inhibit`). The original settings are saved first and put back afterwards, also after a crash. On battery below `min_battery_percent` no new task starts until power is back.
- `moonlighter stop` ends the night after the current task; the next `moonlighter start` resumes it.
- The token budget is a hard stop. When tasks no longer fit, the daemon sends a push notice and waits `topup_wait_minutes` for `moonlighter topup <tokens>` (or the phone app). No answer: the night ends and the report lists the dropped tasks. `max_topup_tokens` caps what one night accepts.

## Phone app

Set `api.enabled: true` and `api.host` to your Tailscale address, start a night, then run `moonlighter pair` and scan the QR code with your phone. The app shows tonight's timeline, the budget burn-down, what needs you, and lets you request a top-up, stop the night or leave a note. Notes are saved in the morning report; the crew does not act on them automatically yet. `moonlighter devices --revoke <name>` removes a phone. Only hashes of pairing tokens and device keys are stored, and the server never writes to the ledger.

## Tools used to build this

- Tirion, with Vortex (SonarQube) checks
- Claude Code, for the initial scaffold: repo setup, the crash-safe task runner, guardrails, budget, the first version of each agent and their tests

## License

MIT
