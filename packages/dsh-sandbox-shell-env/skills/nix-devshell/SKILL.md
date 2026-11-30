---
name: nix-devshell
description: Use when building, testing, or running anything in a project that declares a Nix flake or a direnv environment while the shell is confined (sandbox mode `workspace-write`) — a `nix develop`, `nix build`, `nix shell`, or `nix flake` failure that mentions a readonly SQLite database, `~/.cache/nix`, `~/.local/state/nix`, or a permission error outside the workspace; and whenever the temptation appears to reconstruct the environment by adding `/nix/store` paths to `PATH`, or when the harness cache `.dsh/` must be kept out of Git.
---

# Working in a Nix flake project under confinement

## The one rule

**Never assemble an environment by hand.** If a command needs a tool, it runs inside the
environment the flake declares:

```sh
nix develop -c <command>          # the project's devShell
nix develop .#docs -c <command>   # a named devShell
nix shell nixpkgs#<tool> -c <tool> # one tool, still declared
nix build --no-link .#<attr>      # a build without a ./result symlink
```

Reaching into `/nix/store` and putting paths on `PATH` is the failure mode this skill exists to
prevent. It works by accident: the store already holds something, so the command runs — but it runs
against an environment the flake never declared, it cannot be reproduced by CI or a teammate, and it
converts "the tests passed" into a claim nobody can check. When the declared environment cannot
start, fix *that*, and say so if you cannot.

## Ignore `.dsh/` immediately

The harness writes its cache and session state to `<workspace>/.dsh/`. Treat it as dirt from the
first command, not something to clean up at the end: add it to the project's ignore list before any
Nix command can create it.

```sh
git check-ignore -q .dsh || echo '.dsh/' >> .gitignore
```

Use `.git/info/exclude` instead when the ignore itself should stay untracked. Never commit `.dsh/`,
and do not fold this into a later "cleanup" step — if you are already in a Git repo, do it now.

## Why a confined Nix command fails

Under `workspace-write` only the workspace and the platform temp area are writable. Nix writes in
two places, and only one of them is affected:

| Path | Who writes it | Under `workspace-write` |
|---|---|---|
| `/nix/store`, substituters | the `nix-daemon` | **works** — the daemon runs outside the fence, so builds and downloads are unaffected |
| `~/.cache/nix` (eval cache, `fetcher-cache-v3.sqlite`, tarball cache) | the `nix` client | **denied** |
| `~/.local/state/nix` (profiles, gc roots) | the `nix` client | **denied** |

The client-side failure is the confusing one, because it does not look like a sandbox denial:

```text
error: … while fetching the input 'github:…'
       error: executing SQLite statement 'insert or replace into Cache(…)': attempt to write a
       readonly database, attempt to write a readonly database
       (in '/Users/you/.cache/nix/fetcher-cache-v3.sqlite')
```

`--offline` does not avoid it: the write-back is unconditional. A *flake input* (nixpkgs, any
`github:`/`https:` reference) always touches this cache, which is why even a fully substituted build
can fail here.

## The fix

When the `dsh-sandbox-shell-env` plugin is mounted, this is already handled: confined calls receive
`XDG_CACHE_HOME` (and optionally `XDG_STATE_HOME`) under the workspace, and nothing below is needed.
Check it before working around anything:

```sh
nix develop -c sh -c 'echo "XDG_CACHE_HOME=$XDG_CACHE_HOME"'   # empty means the plugin is not active
```

Without the plugin, redirect the cache into the writable area for exactly the commands that need it:

```sh
export XDG_CACHE_HOME="$PWD/.dsh/cache"      # keep it stable: a cold cache re-downloads flake inputs
nix develop -c ./scripts/test.sh
```

Prefer a stable path over `mktemp -d`: the store is shared through the daemon, but the tarball cache
is not, so a fresh directory per call re-downloads every flake input. Point `XDG_CACHE_HOME` at
`.dsh/cache`; the rule above keeps that path out of Git.

## Symptom → action

| Symptom | Action |
|---|---|
| `readonly database`, `~/.cache/nix`, eval or fetcher cache | Cache redirect (plugin, or `XDG_CACHE_HOME` as above). Do not retry with more permissions. |
| `~/.local/state/nix`, gc roots, `nix profile install` | Add `XDG_STATE_HOME="$PWD/.dsh/cache/state"` when the state is disposable, or escalate (below) when it genuinely belongs to the host. |
| `direnv allow`, `~/.local/share/direnv` | `direnv` is not needed to run the project: use `nix develop -c …`. Escalate only if the `.envrc` itself must be trusted. |
| `nix store ping` fails, or a build fails inside the daemon | Not a sandbox problem. Diagnose it as a Nix problem. |
| A write inside the workspace still fails | Check the working directory is inside the session workspace, not a symlink pointing out of it. |

## Escalating, when nothing weaker works

For the few commands that genuinely need a fence-external path, retry **the exact command** once with
the narrowest wider mode and a one-sentence justification of what it writes and why the workspace
cannot hold it:

```jsonc
{ "sandbox_permissions": "danger-full-access",
  "justification": "nix profile install writes the user profile under ~/.local/state/nix, outside the workspace." }
```

Then run the *real* command again under the normal mode, so the verified result is the reproducible
one. Never escalate to avoid diagnosing a failure, and never escalate a command that only reads.

## Reporting

State the exact command that was verified, so the claim is checkable:

- good: `nix develop -c cargo test` — 42 passed
- useless: "tests pass"

If the devShell could not be started, say that plainly and report what blocked it. A truthful "the
declared environment does not start under this sandbox mode" is worth far more than a green result
produced in an environment nobody else has.

Also check `git status` afterwards: evaluating a flake can rewrite `flake.lock`. When that update is
not part of the task, rerun with `--no-update-lock-file` rather than committing it.
