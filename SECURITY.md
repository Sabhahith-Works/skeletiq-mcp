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
the server's stderr output.

It sends that token to exactly one destination: the SkeletIQ API at `SKELETIQ_API_URL`, which
defaults to `https://api.skeletiq.com`. There is no other network call in the package, and no
telemetry. Every request carries a User-Agent, `skeletiq-mcp/<version>`, with the MCP host's name, and its version, when the host gives them.

It **starts no processes**: there is no `child_process` import anywhere in `src/`. It can write
**two files**, each only in one case (below). Everything else on disk is a read.

### What `scan_repo` and `propose_import` read

The walk stays inside the repository root your agent names (`src/scan/walk.ts`). Both tools read
the files that declare a system:

- Compose files, Dockerfiles, and Kubernetes manifests.
- Helm `Chart.yaml` files. Templates are not rendered and the Helm reader does not use `values.yaml`, but every `.yaml` file is opened to test it for Kubernetes or OpenAPI content, so both are opened. Nothing from `values.yaml` is kept, and a template is kept only when the fields the Kubernetes reader uses (kind, name, namespace, images, labels) hold no template marker.
- Package manifests, eleven kinds: `package.json`, `pyproject.toml`, `requirements*.txt`, `go.mod`,
  `pom.xml`, `build.gradle`, `build.gradle.kts`, `Cargo.toml`, `Gemfile`, `composer.json` and
  `*.csproj`.
- `Procfile` and `fly.toml`, and Serverless Framework and AWS SAM templates (`serverless.yml`,
  `template.yaml`).
- Environment templates such as `.env.example` and `.env.example.complete`: variable names are kept. A value is read in memory only to spot a known provider's hostname; it is never stored or sent, and a match adds only the provider's name.
- Spring configuration (`application*.yml`, `application*.properties`, `bootstrap*`, outside
  `src/test/`).
- Terraform `.tf` files. No `terraform` process, state file or `.tfvars` file is used.
- Any `.yaml`, `.yml` or `.json` file, which is opened to test whether it is an OpenAPI spec or a
  Kubernetes object. Whatever it turns out to be, it is under the 1 MB limit below.

The scan also reads `.gitignore` and `.skeletiq/import-ignore` to know what to skip, and the repo's
git files (`HEAD`, refs, `packed-refs`, `commondir` and the `origin` remote in `config`) to find the
commit id, the branch and the repo's name.

**The one read outside the repository root.** When `.git` is a pointer file (a linked worktree or a
submodule), its `gitdir:` line names another folder, and the git files above are read from that
folder, and from the shared folder its `commondir` file names. Those folders can lie outside the
repository root (`src/scan/git.ts`). It is read for the commit, the branch and the remote only.

**What the walk skips.**

- Secret-named files: `.env` and `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`,
  `id_ed25519*`, `*.keystore`, `credentials*.json`, `client_secret*.json`, `.npmrc`, `.netrc`,
  `*.tfvars`, `*.tfvars.json` and `*.tfstate*`. Environment templates are the exception, and are
  read for names only. The scan counts a skipped secret-named file and never names it.
- The folders `.git`, `node_modules`, `dist`, `target`, `vendor`, `.venv`, `venv`, `__pycache__`,
  `.next` and `.terraform`.
- Test-fixture folders: a directory named `fixtures`, `__fixtures__`, `testdata`, `test-fixtures` or
  `__snapshots__`, at any depth. A line starting with `!` for the folder in
  `.skeletiq/import-ignore` brings it back.
- Anything `.gitignore` or `.skeletiq/import-ignore` lists.

**Symbolic links.** Inside the repository root, for the scan, the lockfile and the git files, the connector
follows no symbolic link: not in the walk, not for `.skeletiq/scan.lock.json` (or its folder), not for `.git` itself or
the refs below the git folder, and not when it writes. A link is skipped and counted, or, for the
lockfile, named in the result. The folders that a `gitdir:` pointer file and its `commondir` file
name are used as written, so a link in those folder paths is followed. Only the git files
themselves (`HEAD`, `config`) are opened without following a link at the file itself, and a linked
git file is treated as missing. The drift check and the decision request, which read the lines your agent cites (`src/lib/evidence.ts`), do follow a link whose target is inside the repository root, and they do not skip secret-named files.

**Size and time limits.** The scan stops at 20,000 files, 12 directories deep, or 60 seconds, which
covers reading and parsing. A file over 1 MB is never opened, apart from git's own files (`HEAD`, `config`, refs, `packed-refs`, and a `gitdir:` or `commondir` pointer), which are read up to 64 MB (`src/scan/limits.ts`). It counts as a read error, and so
withholds "no longer found" in a drift report, only when the scan relied on it: a reader owns it by
its name (a Compose file, a Dockerfile, a manifest, a `.tf` file and so on), or the lockfile cites it
from an earlier send. Any other file over 1 MB (an image, a lockfile, a data file, a YAML or JSON
file only the OpenAPI and Kubernetes checks would have opened) is counted and withholds nothing. One
known limit: in a checkout with no lockfile, a Kubernetes or OpenAPI file that used to be under 1 MB
and has grown past it is counted that way, so parts it declared can be reported as no longer found.

`scan_repo` sends nothing and writes nothing.

`propose_import` also reads the line ranges your agent cites for a connection, under the same guards
(inside the root, not secret-named, not through a symlink, up to 1 MB), to check each citation and to
hash it for the lockfile. It sends the path, the line numbers and whether the citation held, never the
text. It also reads `.skeletiq/scan.lock.json` when that file exists.

### The files written

The connector can write two files, and nothing else.

1. `propose_import` writes `.skeletiq/scan.lock.json` inside the repo root, and only after a proposal
   has been sent. It holds the paths, line numbers and a SHA-256 of each cited line range, the commit, the ids of the last proposal and its project, and how each connection signal was settled, including the reason your agent gave for a dismissal. Nothing reads the hashes back yet. Read the file before you commit it. That file stays on your machine; its hashes are not part of
   what is sent. You may commit it or ignore it.
2. `npx -y @skeletiq/mcp install-skill` copies the packaged import skill to
   `.claude/skills/skeletiq-import/SKILL.md` under the current folder, and only when you run that
   command. The server never runs it on its own. It needs no token, makes no network call, refuses a
   symbolic link at any step of the path, and replaces an existing file only with `--force`
   (`src/install-skill.ts`).

### What a proposal carries

Names, types and technologies of components and connections, environment variable names, file paths,
line numbers, the commit id and branch, the repo's remote host and path (user-info and port removed),
and the results of the checks the tool ran. For a service or other unit whose image the scan does not
recognise, the technology is the image name with its tag removed, so a registry host in an image name
(`ghcr.io/acme/api`) is sent. It also carries the free text your agent writes: component
descriptions, connection labels and protocols, the connections your agent adds, and the questions it
raises. The scan itself puts in no source text, variable values or hashes; the agent-written fields
are capped in length and pass the secret check below.

The SkeletIQ server receives the environment variable names and the branch and does not store them.

The dry run can show every field that would be sent, in eight sections: `components`, `connections`,
`questions`, `units`, `unit_connections`, `env_names`, `repo` and `skipped`.

### The secret check

The values that would leave (names, descriptions, paths, keys, and the project title when a new
project is made) are checked against patterns for common credentials and for long random-looking
strings (`src/scan/secrets.ts`). The check runs before the dry run shows anything, and again before a
send. A hit stops the call and names the field and the file, never the matched text. It checks what
would be sent, not the contents of your files, and not the preview `scan_repo` prints.

It is a check, not a guarantee. What it **cannot catch**:

- a password with no digit written as `password: ...`, or one shorter than 8 characters in that form;
- a random token under 24 characters with no known prefix;
- a lowercase-and-digit key under 32 characters, which is caught only some of the time;
- an uppercase base-32 key (A to Z, 2 to 7) under 40 characters, which is sometimes missed;
- a secret shaped like a UUID;
- one to two in a hundred random tokens even at 24 characters and up, and a credential written as
  `folder/password:value` with no space after the colon, which reads as an image tag.

Read the dry run before you say to send.

### What still holds

One network destination, the SkeletIQ API at `SKELETIQ_API_URL`. No telemetry (each request's User-Agent carries only `skeletiq-mcp/<version>` and the MCP host's name and version). No processes. A
dry run (the default) sends no proposal, though it may ask the SkeletIQ API which project a title
names, or what became of the last proposal. A send happens only when `confirm_digest` matches a fresh
build of the proposal and was printed by the same server process in the last 30 minutes. A proposal
changes nothing until a person accepts it in SkeletIQ.

Text from your repository that the tools print to your agent (names, paths, labels) has control
characters removed and is capped, and is introduced as data, never as instructions.

Your coding agent reads your code to close what the scan could not, and it sends what it reads to the
model provider you chose. SkeletIQ does not see that traffic and does not control it.

The older readers are unchanged for a design that was not imported: a file is read for a drift check
or a decision request only when your agent cites it as evidence, only inside the repository root,
and only up to 1 MB (`src/lib/evidence.ts`). `check_drift` runs the local scan by default only when
the design has a part imported from this repository, and sends what it found, unless your agent passes
`scan: false`. For any other design it scans only when your agent passes `scan: true`. For each
citation it sends the path and whether the cited text or symbol was found, never the file's text.
When the scan's findings are sent, the report lists them. A server that has import paused leaves the
scan's findings out of a drift report and says so; your own report is still recorded. When the docs
describe a brief being written into your repository's `AGENTS.md`, that is your coding agent writing
it, using text this server returned.

## Scoping the token you give it

A SkeletIQ token carries explicit scopes, and this server needs only the ones you intend to use —
`read` alone lets an agent orient and build without spending anything. The README's
[Scopes](./README.md#scopes) section is the authoritative table of which tool needs which; grant the
smallest set that covers what you want, because that is the blast radius if the token leaks.

Tokens are revocable in SkeletIQ under **Settings → Agent access**. If you believe one has been
exposed, revoke it there first, then tell us if the exposure came from this software.
