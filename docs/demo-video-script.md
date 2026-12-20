# Demo video script (3 minutes or less)

The judges want to see Tirion working, the agents, and pull-the-plug. Record the screen with a voice-over. Use the real run in `runs/2026-12-19-e9b740ae/`, not a mock-up. The pull-the-plug part is recorded live on a short fresh night, because the long run was not killed on purpose.

Before recording: run `npm run moonlighter -- plan` once so the terminal is warm, open `runs/2026-12-19-e9b740ae/night.log` and `report.md` in an editor, and have the SonarCloud project page and PR #1 open in browser tabs. For the pull-the-plug part, start a short night with `--pull-the-plug 2` in a second terminal and keep it ready.

| Time | On screen | Say |
| --- | --- | --- |
| 0:00–0:15 | README title and the one-line summary | "Moonlighter is a crew of Omega agents that fixes a repo's tech debt overnight. Every change is written by Tirion, and nothing merges until SonarQube passes it. You wake up to a report." |
| 0:15–0:40 | The agents table in the README, then `moonlighter plan` output | "Five agents. The Planner turns Sonar issues and low-coverage files into tasks and orders them by value per token. It stays inside a token budget." |
| 0:40–1:10 | A short screen capture of one task in `night.log`: `step 3 of 7, tirion`, then `verify`, `commit`, `done`. Split screen with a Tirion session if you have one | "Each task is a seven-step Omega workflow. Step three hands the task to Tirion in its own git worktree. Then the Verifier checks the diff against the guardrails, runs the tests, and commits. Tirion writes every change." |
| 1:10–1:35 | PR #1 on GitHub with the Sonar check, then the SonarCloud project page showing the gate | "When publishing is on, the commit becomes a draft pull request. The crew waits for the SonarQube gate and only then marks it ready. It never merges." |
| 1:35–2:15 | Live in the terminal: a short night started with `--pull-the-plug 2`. Show `pull-the-plug test: killing this process now`, then `restarted after an interruption` a few seconds later, then the task carrying on from its saved step | "Now the pull-the-plug test. The daemon kills itself two minutes into the night. The supervisor restarts it seconds later and the same night carries on from the step it was on. Every step is checkpointed, and a finished step never runs twice." |
| 2:15–2:40 | `report.md` of night `e9b740ae`: the "Done by itself" list, the budget line, the "Needs you" and "Blocked by a guardrail" lists. Then the log line `Tirion's quota is used up; waiting 102 min for it to reset` | "In the morning you get this report. The long run logged 9 hours 19 minutes unattended: 223 changes done, 17 handed back to me, 8 stopped by a guardrail, 47 million tokens used. In the middle Tirion's quota ran out; the crew waited 102 minutes for the reset and carried on. Many of the handed-back ones are Tirion saying a file needs no change." |
| 2:40–3:00 | Phone app screenshot (headless Chrome capture), then the README "What the long runs showed" table | "A phone app shows the night live and lets you top up the budget or stop it. The first run found a real bug, which I fixed. The logs are in the repo, including the parts that went wrong." |

## Notes for recording

- Keep to 3:00 or less. Cut the phone app part first if you run over.
- Say plainly that the 95 changes passed local tests only, because those runs had publishing off, and that PR #1 is the real Sonar-gated example.
- Do not show `.env`, your Sonar token, or any terminal with a token in its history.
- The README discloses that Claude Code did the initial scaffold and Tirion did the feature work. Say it in the video as well if you mention how it was built.
