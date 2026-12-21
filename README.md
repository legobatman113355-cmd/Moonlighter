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

## What the long runs showed

Both runs used the real Tirion on a clone of this repo, on a Windows laptop. Their logs and morning reports are in `runs/`. Personal paths in the logs were replaced with `~`; nothing else was edited.

| | Night `ef306351` | Night `e9b740ae` |
| --- | --- | --- |
| Logged work | 3h53m | 9h19m, one unbroken run (18:59Z to 04:18Z) |
| Tasks | 38 done, 23 needs you | 223 done, 17 needs you, 8 blocked by a guardrail |
| Tokens | 10.7M of 12M (6M topped up) | 47.4M of 60M |

What happened, including the parts that went wrong:

- **Nobody touched it.** `e9b740ae` ran from a single start command. The laptop stayed on AC power with awake mode on. There was no restart and no sleep, and the log has one long silence, described next.
- **A quota wait.** At 00:59:26Z Tirion's provider quota ran out. The log line is `Tirion's quota is used up; waiting 102 min for it to reset`. The crew waited, the same task then finished, and the night went on. An earlier night had marked over 200 tasks as `needs you` in a quota window; waiting for the reset is the fix, and it is why this run has a 103-minute gap.
- **Three tasks needed a retry** after the local tests failed once. All three passed on the second attempt.
- **`needs you` is mostly correct.** All 17 are Tirion saying a file needs no change, usually a file that only re-exports other files.
- **Guardrails stopped 8 tasks, and some of them were false alarms.** The content rules read every added line, so test files whose fixtures mention SQL, publishing or key markers were blocked. They are listed in the report under "Blocked by a guardrail". A fix is planned; it is described in the roadmap below.
- **A bug the first run found.** In `ef306351`, 11 early tasks ended in `needs you` because Tirion's provider dropped at the end of a session, after Tirion had already edited files, and the Worker threw that work away. The Worker now hands such edits to the Verifier. The 11 tasks stay in the log as they were.
- **An interrupted run is not included.** One longer run was stopped by the laptop going to sleep and was restarted hours later. Its log is not in this repository because it is not an unattended run; `e9b740ae` replaces it.
- **No Sonar gate on these branches.** These runs had `publish: false`, so the commits are local branches that passed the local tests only. The real publish loop was run once, as [PR #1](https://github.com/legobatman113355-cmd/Moonlighter/pull/1), which is left open.

The crew has not merged anything. Nothing it makes reaches `main` without a person. The pull-the-plug behaviour is covered by the crash tests (kill before, during and after each step) and is shown in the demo video.

## Builder (experimental): building a project from a plan

Besides repairing an existing repo, Moonlighter can build a small project from a `plan.md` file. The code is written by Tirion and is listed phase by phase in [`docs/BUILT_WITH.md`](docs/BUILT_WITH.md). A template for the plan is in [`docs/project-plan-template.md`](docs/project-plan-template.md).

```
moonlighter build lint plan.md      # checks the plan before any token is spent
moonlighter build preview plan.md   # the milestones in order, with an estimate
moonlighter build start plan.md     # builds locally; add --deploy to let it deploy
```

The plan must be a `.md` file inside the folder you run the command from (under 1 MB); anything else is refused before it is read.

What it does:

- **Plan to milestones.** Each milestone has checks a machine can run. A vague plan fails lint.
- **Stacked branches.** Each milestone starts from the previous one's commit on one branch, `moonlighter/<night>/build`. A milestone whose dependency did not finish is skipped, not built on a broken base.
- **Local check.** If the plan has a `run:` block, the services are started on free ports, the end-to-end command runs, and a failure gets at most a few Tirion repair rounds.
- **Deploys are deterministic.** Supabase, Render and Vercel are driven by plain code that finds a resource by name before creating one, so a restart never creates a second one. Tirion never holds cloud credentials, and a deploy only happens with `--deploy` and a vault file. Production changes stay a manual step unless you opt in.
- **Time and token limits.** A milestone that runs longer than `build.milestone_wall_clock_minutes` (default 90) is parked: the night moves on to milestones that do not depend on it, its dependants keep waiting (they are not failed), and it is retried once at the end of the night. Still stuck, it ends as "Needs you". Each milestone's token estimate is `clamp(100,000 + 40,000 * A + 40 * C, 150,000, 800,000)`, rounded up to the next 1,000, where A is the number of acceptance lines and C the characters in its title, body and acceptance lines. Its hard cap is twice the estimate; going over ends it as "Needs you" and the night continues.
- **Changes from the phone.** While a build runs, `skip M3`, `retry M3`, `pause`, `resume`, `add milestone: ...` and `raise repair rounds to 3` (1 to 5) are applied between tasks, never during one, once each, and listed in the report under "Changes during the night". The web app has a Build screen with the stages, milestones, live URLs and Approve/Reject buttons.
- **Safer unattended starts.** `build start` prints a pre-flight summary (plan lint, budget estimate, whether `--deploy` is on, which vault names are present or missing, whether publish and the Sonar gate are on) and refuses to start if sleep protection cannot be confirmed, unless you pass `--allow-sleep`. When publish is off the report says in its first lines that the Sonar gate did not run.
- **A build report** lists what was built, what needs you, where a guardrail stopped it, and the manual steps.

What has and has not been proven:

- A real run with Tirion: a two-milestone plan (a slug function, then a command line tool that uses it) built as two stacked commits whose tests pass. It used about 184 thousand tokens and nothing was deployed.
- Everything else, including the deploy stages and the repair loop, is covered by tests that use fakes: no real Supabase, Render or Vercel account has been touched, and the API paths in `packages/deploy` have not been checked against the live services.
- Replans from the phone are applied by the running night and tested with a fake Tirion, but not yet on a real long build. The Build screen is tested with fake data and has not been looked at on a real phone.
- The estimate shown by `build lint`, `preview` and the pre-flight is still a flat 250,000 tokens per milestone; the night itself uses the size-based estimate and caps. Whether MCP servers could replace the HTTP adapters is undecided: see [`docs/SPIKE.md`](docs/SPIKE.md).

## Tools used to build this

- Tirion, for the features added after the scaffold (awake mode, goals, top-ups, the phone app) and for every change the crew makes. Tirion's Vortex (SonarQube) integration was not available to this project, so SonarQube was checked through CI and the SonarQube Cloud API instead
- Claude Code, for the initial scaffold: repo setup, the crash-safe task runner, guardrails, budget, the first version of each agent and their tests

## License

MIT
