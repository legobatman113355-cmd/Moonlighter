# Remaining work

Each item is sized for one Tirion session, in priority order. Run `npm run typecheck` and `npm test` before finishing any of them.

## Unverified against the real services (do these first)
- [x] Run one task with the real Tirion. Confirm the flags in `packages/agents/src/worker.ts` and the key names inside `usage.session` in the result file (token parsing assumes `input_tokens`/`output_tokens` or camelCase equivalents).
- [x] Run one task with `publish: true` against a fork connected to SonarQube Cloud. Confirm push, draft PR, the API responses assumed in `packages/agents/src/sonar.ts`, and `gh pr ready`.
- [x] Get CI green on GitHub (the kill tests have only run on Windows so far) and the Sonar gate passing on `main`.
- [x] Do a 1-hour unattended run, then the 6-hour run (night e9b740ae: 9h19m unbroken, 223 done, one 102-minute quota wait)

## Must-have, not built yet
- [x] Awake mode: `packages/awake`, powercfg lid action on Windows with save/restore, battery watchdog (plan 4.5)
- [x] Goals: `goals.yaml` with a checkable definition of done, fed to the Planner (plan 4.4)
- [x] Budget top-up request pushed to the phone when tasks are dropped (plan 4.4)
- [x] `moonlighter stop` (plan 4.8)
- [ ] `moonlighter guardrails --dry-run` (plan 4.3)
- [ ] Git pre-push hook as a second layer for the branch rules (plan 4.3)
- [x] Daemon API: built on `node:http` with a Server-Sent Events stream instead of Fastify/WebSocket; inbox read between tasks (plan 4.6)
- [x] Phone PWA: Tonight, Budget, Needs you, Compose; QR pairing (plan 4.6)
- [ ] Morning report: cost, before/after totals (issues closed, coverage gained), options with a recommendation (plan 4.7)
- [ ] Ink CLI styling and interactive `morning` (plan 4.8)

## Known gaps in what was built
- [ ] Instructions and goals sent from the phone are saved and shown in the morning report, but in the repair mode the Planner does not act on them yet (in the builder, skip/retry/pause/resume/add milestone/repair rounds are applied between tasks)
- [ ] Builder: nothing has run against real Supabase, Render or Vercel; the deploy API paths are unchecked
- [ ] Builder: `build lint`, `preview` and the pre-flight still show a flat 250,000 tokens per milestone, while the night uses the size-based estimate (five existing tests assert the flat number)
- [ ] Builder: the Build screen is tested with fake data only; MCP versus HTTP adapters is undecided (docs/SPIKE.md)
- [ ] Awake mode: checked for real on the dev laptop (settings identical before and after). Windows hides the lid-close setting there and un-hiding it needs an administrator terminal, so without admin the lid is left alone and closing it still sleeps the machine. Try it from an elevated terminal, and the power watchdog on a real battery drain
- [ ] The phone app has not been tried on a real phone over Tailscale (headless Chrome only)

## Stretch (only after a 6-hour run has succeeded)
- [ ] Audience briefs, ready-made choices, replay timeline, learned guardrails
