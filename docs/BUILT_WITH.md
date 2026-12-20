# Built with

Which tool wrote which part of the builder (see `IMPLEMENTATION_PLAN_BUILDER.md`). Tirion writes the phases; other tools only review, run checks and fix small leftovers.

| Phase | What | Written by | Tirion session | Checked by |
| --- | --- | --- | --- | --- |
| 1 | `packages/builder`: plan parser, lint rules, preview | Tirion | `sess_ca7312579777bb3a` (1m44s) | typecheck clean, 29 tests pass (run by hand, outside Tirion) |
| 2 | Milestones as tasks: stacked branches (`stackOn`), `dependsOn` skipping, extra `checks`, `milestoneTasks` | Tirion | `sess_f9d2a06b48795605` (provider dropped at the end; files were complete) | typecheck clean; one test bug fixed by hand (the fake Tirion split the prompt on spaces only); daemon, agents, policy and builder suites pass: 257 tests, crash tests included |
| 3 | `packages/builder/src/integrate.ts`: start services on free ports, wait for health, run e2e, bounded repair rounds, always stop children | Tirion | `sess_b13fd8196247acc4` (1m40s) | typecheck clean, 9 tests pass with real child processes (run by hand, outside Tirion) |
| 4 | `packages/deploy`: HTTP client with retries, vault and redaction, find-or-create adapters for Supabase, Render and Vercel, fakes with fault injection, `untrustedEnv` strips the three vault names | Tirion | `sess_70e878f78bb8de7d` (4m16s) | 12 strict-index errors in the tests fixed by hand; typecheck clean, 55 tests pass, 3 live tests skipped unless LIVE=1. **Endpoint paths are unverified until a live run.** |
| 6 + CLI + 0.4 | `moonlighter build lint/preview`; build guardrail profile (test fixtures and migrations allowed, vault tokens tripwire); `require_awake` refuses an unattended night when sleep protection is not confirmed | Tirion | `sess_997075167c267344` (provider dropped at the end; files complete) | typecheck clean; 127 policy, cli, awake and agents tests plus 41 daemon tests pass; the earlier expected-failure fixture test now passes |
