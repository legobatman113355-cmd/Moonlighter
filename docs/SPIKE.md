# SPIKE: MCP versus HTTP adapters (Phase 4, task 4.1)

Status: documentation only. No MCP server was started, no agent session was run, and no network call was made.

## Method

- Ran `tirion --help`, `tirion mcp --help` and `tirion help mcp`. Read only the output.
- Read IMPLEMENTATION_PLAN_BUILDER.md section 3 (architecture) and Phase 4.
- Did not run `tirion --prompt`. Did not contact Supabase, Render or Vercel.

## Verified (from Tirion help on this machine)

- `tirion --prompt` runs headlessly and prints the answer.
- `--mcp-config <JSON|@FILE>` injects a `{name: server-config}` map into the interactive session or the `--prompt` run. It does not change settings files.
- Each server entry takes the keys of a `[mcp.servers.<name>]` settings table: `transport`, `command`, `args`, `url`, `env`, `http_headers`.
  - `transport` is one of `stdio`, `sse`, `http`.
  - An unknown key is refused by name.
- Tirion has a `tirion mcp` command group: `list`, `test`, `auth`, `logout`, `status`, `add`, `enable`, `disable`, `remove`, `secret`, `logs`, `show`, `import`.
  - `mcp test` brings up a server's protocol lifecycle and discovers its tools. It is the right tool for a read-only check later.
  - `mcp auth` signs in to remote servers through the browser (OAuth).
  - `mcp secret` keeps MCP secrets in the protected credential store.
  - `mcp list --json` and `mcp show --json` withhold secrets.
- The live access policy here has `mcp=ask`. An MCP call in a headless run needs an approval policy. The help lists `fail-on-ask` for CI, which denies approvals and exits non-zero. Whether a headless run can pre-approve MCP tool calls was not confirmed.

## Not verified (unknown)

- Whether a `--prompt` run really starts MCP servers and calls their tools. The help says it injects them. No run was made.
- Whether the Supabase, Render and Vercel MCP servers exist in a version we can run, their transport (stdio, http or sse), and their auth method (OAuth in a browser or a token in env or headers). Unknown.
- Which tools each server exposes. For each of the following, the answer is **unknown**, because their docs were not readable offline:

| Operation | Supabase MCP | Render MCP | Vercel MCP |
|---|---|---|---|
| Create project or service | unknown | unknown | unknown |
| Deploy | unknown | unknown | unknown |
| Set env vars | unknown | unknown | unknown |
| Health or status | unknown | unknown | unknown |
| Apply SQL migration | unknown | n/a | n/a |
| Idempotent find-by-name | unknown | unknown | unknown |

- Whether read-only or scoped credentials are possible for each server. Unknown.
- Whether a programmatic MCP client (not the agent) can call these tools without an LLM turn. Tirion's help describes MCP as tools the agent borrows. It documents no way to call a tool directly. Unknown.
- Token or quota cost of driving cloud operations through an agent turn. Not measured.

## Constraints from the plan

- The adapter must be idempotent. It checks by name before creating, so a crash mid-create does not make a second project on resume. A free-running agent cannot guarantee this.
- Tirion runs with `untrustedEnv()`. Handing it cloud tokens breaks the existing security model.
- The `Adapter` interface in packages/deploy stays the same either way.
- The spike uses the shared Tirion quota and must not run during an unattended night.

## Recommendation

Keep the HTTP adapters in packages/deploy (`supabase.ts`, `render.ts`, `vercel.ts`). They already exist, use the fakes and fault injection, and have tests. Do not add an MCP-backed adapter now.

Reasons:

1. MCP in Tirion is documented as tools for the agent. Nothing verified shows a deterministic client path that the adapters could use. An agent-driven call would be non-deterministic and could not meet the idempotency requirement.
2. Cloud tokens would have to reach Tirion, which conflicts with `untrustedEnv()`.
3. Tool coverage for create, deploy, env and health on all three servers is unknown. Any MCP adapter would need a fallback to HTTP anyway.

Revisit only if a later spike, run when no night is running and using read-only credentials in a scratch folder, shows all of these:

- `tirion mcp test` lists the needed tools for each server.
- A direct, non-LLM client can call them.
- Credentials can stay out of Tirion's environment.

If so, add the MCP client behind the existing `Adapter` interface as an alternative implementation, with the HTTP adapter kept as the default.

## Next steps for the owner

1. Read the Supabase, Render and Vercel MCP docs with network access and fill in the table above.
2. Run `tirion mcp test` per server with read-only credentials. This is a read-only check.
3. Record the outcome here, then confirm or change the recommendation.
