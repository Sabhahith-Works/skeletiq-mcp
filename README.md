# @skeletiq/mcp

[![npm](https://img.shields.io/npm/v/@skeletiq/mcp)](https://www.npmjs.com/package/@skeletiq/mcp)
[![licence](https://img.shields.io/npm/l/@skeletiq/mcp)](./LICENSE)
[![node](https://img.shields.io/node/v/@skeletiq/mcp)](https://nodejs.org)
[![CI](https://github.com/Sabhahith-Works/skeletiq-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/Sabhahith-Works/skeletiq-mcp/actions/workflows/ci.yml)
[![Sabhahith-Works/skeletiq-mcp MCP server](https://glama.ai/mcp/servers/Sabhahith-Works/skeletiq-mcp/badges/score.svg)](https://glama.ai/mcp/servers/Sabhahith-Works/skeletiq-mcp)

Design in [SkeletIQ](https://skeletiq.com), build with your coding agent.

SkeletIQ turns a prompt into a critiqued system architecture — components, data stores,
connections, decisions, open questions — that you refine on a canvas and then **release**. This MCP
server hands that release to any MCP-capable coding agent: it orients from a brief written into
your repository's `AGENTS.md`, builds in a deterministic order, and reports back what it built.

## Install

Nothing to install — the server runs via `npx`.

You need a **personal API token**: in SkeletIQ, go to **Settings → Agent access**, create one, and
copy it (it is shown once).

### Claude Code

```bash
claude mcp add skeletiq \
  --env SKELETIQ_API_KEY=skq_your_token_here \
  -- npx -y @skeletiq/mcp
```

### opencode

```json
{
  "mcp": {
    "skeletiq": {
      "type": "local",
      "command": ["npx", "-y", "@skeletiq/mcp"],
      "environment": { "SKELETIQ_API_KEY": "{env:SKELETIQ_API_KEY}" },
      "timeout": 600000
    }
  }
}
```

The `timeout` matters. A generation runs for around 217 seconds typically and up to 450 at the
limit; opencode's default is far below that, and it will kill a perfectly healthy run.

### Any other host

Run `npx -y @skeletiq/mcp` over stdio with `SKELETIQ_API_KEY` in the environment.

## Configuration

| Variable | Required | Default | Notes |
|---|---|---|---|
| `SKELETIQ_API_KEY` | yes | — | A personal API token, starting `skq_`. Not a browser session token. |
| `SKELETIQ_API_URL` | no | `https://api.skeletiq.com` | For self-hosted installs. A trailing `/api/v1` is accepted and trimmed. |

Every request carries a User-Agent of the form `skeletiq-mcp/<version> (<host name>/<host version>)`, naming the MCP host that launched the server.

## Scopes

A token grants only what you tick. The server's tools need:

| Scope | What it unlocks | Tools |
|---|---|---|
| `read` | Projects, designs, briefs, build order, readiness, gaps, jobs | `list_projects`, `get_design`, `get_generation_status` |
| `generate` | Running generations — **that spends credits** — and payload critique, which is free | `generate_architecture`, `critique_architecture` |
| `report` | Recording what got built, and asking a person to change a decision. **Needs `read` as well** | `check_drift`, `request_decision_change` |
| `import` | Sending a scan of your repo as a proposed design, which a person must accept in SkeletIQ | `propose_import` |

`scan_repo` needs no scope: it runs on your machine, sends nothing and writes nothing.

`read` alone is a good starting point: the agent can orient and build, but cannot spend anything.

Two things the table above cannot say in a cell:

- **`report` on its own does nothing.** `check_drift` and `request_decision_change` look the project and the version up before
  they can report against them, and those lookups are `read`. A `report`-only token is refused.
- **`generate` without `read` still generates**, but the answer is thinner: the tool reads back the
  design it just created to describe it, and reports that failure as a thinner answer rather than a
  failed generation — telling an agent the generation failed would invite it to pay for the whole
  thing again.

Everything else is out of reach by construction — a token cannot mint another token, read or
change your provider keys, see billing, or delete your account, whatever scopes it carries.

## Tools

| Tool | What it does |
|---|---|
| `list_projects` | Find a project by name. Returns the candidates rather than guessing between them. |
| `get_design` | Read a design, in one of nine modes: `overview`, `component`, `brief`, `todo`, `readiness`, `build_order`, `gaps`, `fitness`, `decisions`. `readiness` opens with a verdict-first headline ("22 of 24 met · Ready · score 87"). `fitness` lists the tests to write in your own repo and report through `check_drift`; `decisions` lists the version's decisions with what was chosen, why, and what was rejected. Where a version records its requirements, `overview` and `component` resolve the design's `R`-ids to the requirements they name, and say what became of each. |
| `generate_architecture` | Design a system from a prompt. Spends credits and takes minutes. A prompt that states no load comes back with a question instead, and nothing is charged: ask your human, and answer "Not sure yet" when they do not know rather than guessing. |
| `get_generation_status` | Poll a generation started with `wait: false`. |
| `critique_architecture` | Check a design against SkeletIQ's rules. Deterministic, free, stores nothing. Tell it the `domain` and the `exposure`. |
| `check_drift` | Report what you built; hear what is missing, half done, or not in the design. For a design with a part imported from this repository it also runs the local scan and sends what the scan found, listing it in the answer; for any other design it scans only when you pass `scan: true`, and `scan: false` never scans. A server with import paused leaves the scan's findings out and says so; your own report is still recorded. |
| `request_decision_change` | Ask a person to change a design decision, or poll a request you filed. A person on the project reviews it in To-do; nothing changes until they accept. |
| `scan_repo` | Scan the repo on your machine for the parts and connections its files declare. Sends nothing, writes nothing, needs no scope. Pass `section` and `page` to read the rows of one section, 50 a page. |
| `propose_import` | Build a proposed design from a fresh scan. A dry run by default; it sends only when called again with the digest the dry run returned. Takes your grouping (`components`, `resolutions`), the `connections` you found that the worklist did not ask about, and your own `questions`. Needs the `import` scope. |

## Import an existing codebase

The import tools need `@skeletiq/mcp` 0.8.0 or later, and a token with the `import` scope for `propose_import`.

1. `scan_repo(repo_root)` reads the files that declare your system, locally, and returns a preview and a worklist of connections to confirm by reading the code. Pass `scope_path` to scan one directory of a larger repo. Pass `section` and `page` to read the rows of one section, 50 a page.
2. `propose_import` with no `confirm_digest` is a dry run: it returns a summary and a digest, and the agent shows you what would be sent. The dry run has eight sections you can read with `show` (and `page`): `components`, `connections`, `questions`, `units`, `unit_connections`, `env_names`, `repo` and `skipped`. Pass `show` with the dry run's `digest` to read a section of a dry run this process already holds, without sending the grouping again. The secret check runs before anything is shown.
3. When you say so, `propose_import` is called again with `confirm_digest` set to that digest. The digest is valid for 30 minutes and only in the process that printed it. The proposal is filed, and you accept it in SkeletIQ; nothing changes before that.

The grouping is the agent's: `components` group the scanned units, `resolutions` settle the worklist (a connection, a dismissal with a reason, or an open question), `connections` add ones the code shows that the worklist did not ask about (they always need your decision, and one connection is kept per pair of parts), and `questions` raise the agent's own questions. A call that passes none of these, after a grouped dry run for the same repo and scope, is refused unless it passes `grouping: "scan_only"`.

What the scan reads: Compose files, Kubernetes manifests, Helm `Chart.yaml`, Dockerfiles, package manifests (`package.json`, `pyproject.toml`, `requirements*.txt`, `go.mod`, `pom.xml`, `build.gradle` and `build.gradle.kts`, `Cargo.toml`, `Gemfile`, `composer.json`, `*.csproj`), `Procfile`, `fly.toml`, Serverless and AWS SAM templates, Spring configuration, Terraform, OpenAPI specs, and variable names in env templates (a value is read in memory only to spot a provider's hostname and is never kept) such as `.env.example` and `.env.example.complete`. It never opens `.env` files, `*.tfvars` or other secret-named files, follows no symbolic link, and opens no file over 1 MB, except git's own files (`HEAD`, `config`, refs, `packed-refs`, and a `gitdir:` or `commondir` pointer), which it reads up to 64 MB. Compose files in one folder are read as one project; services in different folders stay separate parts.

To keep files or directories out of a scan, list them in `.skeletiq/import-ignore`, in `.gitignore` syntax. `.gitignore` is honoured as well. Folders named `fixtures`, `__fixtures__`, `testdata`, `test-fixtures` or `__snapshots__` are left out by default; to include one, add a line starting with `!` for it in `.skeletiq/import-ignore`.

After a send, `.skeletiq/scan.lock.json` is written in your repo. It records a hash of each cited line range and how each connection was settled, so the next scan keeps the same component ids and does not ask again about a signal you dismissed. Each send rewrites the file, and entries for parts that no longer exist are dropped, except those citing a file that was too large to read. It is never sent. You may commit it or add it to `.gitignore`. What is read, written and sent is set out in [SECURITY.md](./SECURITY.md).

Agents that support skills can follow this procedure from a skill. In a repo, run `npx -y @skeletiq/mcp install-skill` to write `.claude/skills/skeletiq-import/SKILL.md` into the current folder (`--force` replaces a different file that is already there); it needs no token and makes no network call. For another agent, copy the `skills/skeletiq-import` folder from this package into its skills folder. Agents without skills get the short form in the server's instructions.

## How a session goes

1. `list_projects` → resolve the project a person named.
2. `get_design(mode: "brief")` → write the fenced block into `AGENTS.md`.
3. `get_design(mode: "readiness")` → see what is still undecided, and ask.
4. `get_design(mode: "build_order")` → build in that order.
5. `get_design(mode: "component", component_id: …)` → read each piece as you reach it.
6. `check_drift(covers: [...])` → report progress.

## Four things to know

**The brief is a managed block.** It goes inside a `skeletiq:brief` HTML-comment fence in your
`AGENTS.md`. A refresh replaces the whole block. Never append a second, and never edit inside one:
your edits will disappear on the next refresh, silently.

**A draft is not a release.** An unreleased version changes on every canvas save, with nothing to
tell your repository it moved. The tools label drafts, and tell you when a newer release exists.

**Component ids belong to one version.** A regeneration mints new ones. When `check_drift` returns
unknown ids with suggestions, they are suggestions — put them to a person rather than assuming the
mapping.

**`critique_architecture`'s optional inputs are not neutral.** Omitting one does not skip a
question; it answers it. With no `domain`, no compliance framework applies (`secondary_domains`
select none — they add that domain's design checks as advice — so name a framework when it must
apply), so no compliance finding is possible and the score comes back higher than the SkeletIQ app shows
for the same design — by up to 15 points. With no `exposure`, the design is assessed as
internet-facing, which is how an air-gapped system gets told to add a CDN and a WAF. The response
says what was actually used — `frameworks_checked` and `exposure_assessed` — and the text output
warns when a default was applied. Read those before reporting a score to a person.

## Which model runs a generation

Whichever one the account holder chose under **Settings → Agent access**. The tools take no runtime
argument, deliberately: the model asking for a design does not get to choose what it costs you.

## Development

This repository is the source of the published `@skeletiq/mcp` package. The connector is developed
in SkeletIQ's monorepo, alongside the API it talks to, and mirrored here — so the history you see is
the package's real history, not a squashed snapshot. A pull request opened here cannot be merged,
because the next sync would overwrite it; [CONTRIBUTING.md](./CONTRIBUTING.md) explains what to do
instead.

Node 20 or newer.

```bash
npm install
npm test          # vitest — hermetic: no network, no services, nothing to seed
npm run build     # tsup, to dist/index.js
npm run typecheck
npm run lint
```

The tests mock the SkeletIQ API rather than calling it, so a clean clone runs them without a token
and without an account.

**If `npm install` fails with `Cannot read properties of null (reading 'edgesOut')`,** you are on npm
10.9.x — the version Node 22 ships — which cannot resolve this tree; `vitest@4` alone triggers it.
`npm install -g npm@11` fixes it. This affects cloning and building only: installing the published
package with `npx` works on that npm.

## Licence

MIT — see [LICENSE](./LICENSE). Source:
[Sabhahith-Works/skeletiq-mcp](https://github.com/Sabhahith-Works/skeletiq-mcp) — issues and questions
go [there](https://github.com/Sabhahith-Works/skeletiq-mcp/issues).

The SkeletIQ platform is AGPL-3.0-or-later; this connector is MIT so it can be embedded, vendored
and forked freely.

"SkeletIQ" is a mark of Sabhahith Works Private Limited — see [NOTICE](./NOTICE). Security reports go
to security@skeletiq.com, not to the issue tracker: [SECURITY.md](./SECURITY.md).
