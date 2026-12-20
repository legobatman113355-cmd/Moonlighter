# Built with

Which tool wrote which part of the builder (see `IMPLEMENTATION_PLAN_BUILDER.md`). Tirion writes the phases; other tools only review, run checks and fix small leftovers.

| Phase | What | Written by | Tirion session | Checked by |
| --- | --- | --- | --- | --- |
| 1 | `packages/builder`: plan parser, lint rules, preview | Tirion | `sess_ca7312579777bb3a` (1m44s) | typecheck clean, 29 tests pass (run by hand, outside Tirion) |
| 2 | Milestones as tasks: stacked branches (`stackOn`), `dependsOn` skipping, extra `checks`, `milestoneTasks` | Tirion | `sess_f9d2a06b48795605` (provider dropped at the end; files were complete) | typecheck clean; one test bug fixed by hand (the fake Tirion split the prompt on spaces only); daemon, agents, policy and builder suites pass: 257 tests, crash tests included |
