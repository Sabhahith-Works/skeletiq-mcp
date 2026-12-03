# Security

## Reporting a vulnerability

Email **security@skeletiq.com**. Please don't open a public issue for anything that could be used
against someone before it is fixed.

Useful to include: what you did, what happened, what you expected, and which version you were
running. `npx -y @skeletiq/mcp` resolves the latest release unless you pinned one, so if you did not
pin, say when you last started the server. A proof of concept helps and will not be shared beyond
the people fixing it.

## Supported version

The latest release published to npm. Fixes go out as a new version rather than as a patch to an
existing one — npm releases are immutable, so a fixed `0.1.x` is always a higher `0.1.x`.

## What this server does with your credentials

Worth reading before you hand any MCP server a token, and all of it is checkable in `src/`.

This connector runs on your machine, inside your coding agent, as a stdio process. It reads **one**
credential: a SkeletIQ personal API token, from the `SKELETIQ_API_KEY` environment variable
(`src/config.ts`). After it is read, that value appears in exactly one place in the code — the
`Authorization: Bearer` header in `src/http/client.ts` — and nowhere else. It is not written to
either of the server's two stderr diagnostics.

It sends that token to exactly one destination: the SkeletIQ API at `SKELETIQ_API_URL`, which
defaults to `https://api.skeletiq.com`. There is no other network call in the package, and no
telemetry.

It **starts no processes**: there is no `child_process` import anywhere in `src/`. It writes **one
file**, and only in one case (below). Everything else on disk is a read.

### What `scan_repo` and `propose_import` read

The walk stays inside the repository root your agent names (`src/scan/walk.ts`). Both tools
read the files that declare a system: Compose files, Kubernetes manifests, Dockerfiles, package
manifests (`package.json`, `pyproject.toml`, `requirements*.txt`, `go.mod`, `pom.xml`,
`build.gradle`), OpenAPI specs, and the variable *names* in environment templates such as
`.env.example`. They also read `.gitignore` and `.skeletiq/import-ignore` to know what to skip, and
the repo's git files (`HEAD`, refs, `packed-refs` and the `origin` remote in `config`) to find the
commit id, the branch and the repo's name. When `.git` is a pointer file (a linked worktree or a
submodule), these git files are read from the git directory it points to, which can be outside the
repository root (`src/scan/git.ts`). The walk skips secret-named files (`.env`, `*.pem`,
`*.key`, `id_rsa*`, `.npmrc`, `credentials*.json` and the like; templates are the exception), never
follows a symlink, skips files over 1 MB, and stops at 20,000 files, 12 directories deep or 60
seconds. `scan_repo` sends nothing and writes nothing.

`propose_import` also reads the line ranges your agent cites for a connection, under the same guards
(inside the root, not secret-named, not through a symlink, up to 1 MB), to check each citation and to
hash it for the lockfile. It sends the path, the line numbers and whether the citation held, never the
text. It also reads `.skeletiq/scan.lock.json` when that file exists.

### The one file written

`propose_import` writes `.skeletiq/scan.lock.json` inside the repo root, and only after a proposal
has been sent. It holds paths, line numbers and a SHA-256 of each cited line range, so a later scan
can tell which citations have changed. That file stays on your machine; its hashes are not part of
what is sent.

### What a proposal carries

Names, types and technologies of components and connections, environment variable names, file paths,
line numbers, the commit id and branch, the repo's remote host and path (user-info and port removed),
and the results of the checks the tool ran. It also carries the free text your agent writes: component
descriptions and connection labels and protocols. The scan itself puts in no source text, variable
values or hashes; the agent-written fields are capped in length and pass the secret check below.

### The secret check

Before a send, the values that would leave (names, descriptions, paths, keys, and the project title
when a new project is made) are checked against patterns for common credentials and for long
high-entropy strings (`src/scan/secrets.ts`). A hit stops the send and names the field and the file,
never the matched text.

### What still holds

One network destination, the SkeletIQ API at `SKELETIQ_API_URL`. No telemetry. No processes. A
dry run (the default) sends no proposal, though it may ask the SkeletIQ API which project a title
names, or what became of the last proposal; a send happens only when `confirm_digest` matches a fresh build
of the proposal. A proposal changes nothing until a person accepts it in SkeletIQ.

Your coding agent reads your code to close what the scan could not, and it sends what it reads to the
model provider you chose. SkeletIQ does not see that traffic and does not control it.

The older readers are unchanged for a design that was not imported: a file is read for a drift check
or a decision request only when your agent cites it as evidence, only inside the repository root,
and only up to 1 MB (`src/lib/evidence.ts`). For a design that was imported from code, `check_drift`
also runs the local scan described above and sends what it found, unless your agent passes
`scan: false`. For each citation it sends the path and whether the cited text or symbol was found,
never the file's text. When the docs describe a brief being written into your repository's
`AGENTS.md`, that is your coding agent writing it, using text this server returned.

## Scoping the token you give it

A SkeletIQ token carries explicit scopes, and this server needs only the ones you intend to use —
`read` alone lets an agent orient and build without spending anything. The README's
[Scopes](./README.md#scopes) section is the authoritative table of which tool needs which; grant the
smallest set that covers what you want, because that is the blast radius if the token leaks.

Tokens are revocable in SkeletIQ under **Settings → Agent access**. If you believe one has been
exposed, revoke it there first, then tell us if the exposure came from this software.
