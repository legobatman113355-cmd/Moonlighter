# Project plan template

A plan file for the future project mode (see "Roadmap" in the README). Copy this file, fill it in, and keep each milestone small enough to finish in one sitting. Project mode does not exist yet; this is the shape the plan would take.

Rules for writing a good plan:

- One milestone builds on the one before it. Put them in order.
- Every milestone has checks a machine can run. If you cannot write a check, the milestone is too vague.
- Write what the crew may touch and what it must leave alone. Anything that changes production belongs in "Manual steps", not in a milestone.
- Never put a secret in this file. Name the environment variable instead.

---

## Project

- Name:
- One sentence on what it is:
- Who uses it:
- Repo to build in (an empty or scratch repo):

## Stack

- Frontend:
- Backend:
- Database:
- Hosting (frontend / backend):

## Environment the crew can rely on

List what is already set up before the night starts, and how the crew reaches it.

- Tools installed (for example Node version, Supabase CLI, Vercel CLI):
- Environment variable names that exist (names only, not values):
- Accounts already logged in on this machine:
- Local services the checks can use (for example a local Supabase instance):

## Allowed and not allowed

- May edit: (folders and file types)
- May run: (commands, for example `npm install`, `supabase db reset` against local only)
- Must never touch: (production databases, billing, DNS, secrets files, CI settings)
- Dependencies it may add:
- Token budget for the night:

## Milestones

Copy this block for each milestone.

### M1: (short name)

- Goal: (one or two sentences)
- Depends on: (nothing, or the earlier milestone)
- Files and areas it will create or change:
- Done when these checks pass:
  - Command: `npm run build` expects exit 0
  - Command: `npm test` expects exit 0
  - Smoke check: (for example "GET /health returns 200 on the local server")
- If it gets stuck: (what the crew should write in the report, and whether to stop or go on to M2)

### M2: (short name)

- Goal:
- Depends on: M1
- Files and areas:
- Done when:
- If it gets stuck:

## Verification the report must show

For every milestone the morning report should list the checks that ran, their exit codes, and the commit they ran against.

- Build:
- Tests:
- Migrations apply to a local database:
- Smoke checks:
- Quality gate (SonarQube) result:

## Manual steps for the morning

Things the crew must not do alone. It writes the exact commands and what to look at, and you run them.

- Create or change the production database:
- Set production environment variables:
- Deploy the frontend:
- Deploy the backend:
- Point a domain:
- Review and merge the branches:

## Stop conditions

The crew stops the night and says so in the report if:

- A check that guards a guardrail fails twice in a row.
- The budget is used up and no top-up is granted.
- A milestone's checks fail after the retry and the next milestone depends on it.
- It would need a secret, a paid service or a production change to continue.

## Morning report sections

1. Built: milestones finished, with their checks and commits.
2. Stuck: milestones not finished, where, and why.
3. Guardrails: every time a rule stopped it, with the rule and the file.
4. Manual steps: the list above, with the commands filled in.
5. Cost: tokens used against the budget.
