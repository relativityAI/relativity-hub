# Contributing to relativity-hub

Thanks for helping curate the hub. There are exactly **two things humans edit**; everything else is CI-owned.

## 1. Add an upstream source (PR to `sources.json`)

Add one entry to `sources.json` — the only manual source list:

```jsonc
{
  "id": "my-source",                       // unique slug
  "repo": "owner/name",                    // GitHub repo (MIT / Apache-2.0 only)
  "branch": "main",                        // branch the pin follows
  "subpath": "skills",                     // where skills live; "." = repo root
  "label": "My Source",                    // README display name
  "description": "Upstream repo description…", // shown in the per-source section
  "category": "trading",                   // category applied to its skills
  "enabled": true,                         // false = tombstone without deleting
  "mirrorTools": false,                    // true = also mirror repo-root tools/
  "extraPaths": ["path/from/repo/root"],   // closure copied once per source
  "exclude": ["tests/**"],                 // globs stripped (extraPaths exempt)
  "stars": 1234                            // initial star count for Navigator sorting (shields keeps it live)
}
```

Rules the sync enforces for you:

- **Skill discovery**: a directory with a `SKILL.md` whose frontmatter has a spec-valid `name` (1–64 chars `a-z0-9-`, matching the directory name) and a `description` (1–1024 chars), scanned at most **3 levels** below `subpath`. Shallower `SKILL.md` shadows deeper ones; names dedupe within a repo.
- **Lean mirror**: only skill dirs + `extraPaths` are copied. Repo junk (`reports/`, `evals/`, duplicate plugin trees, …) never enters the mirror. If the upstream quadruplicates its skills, point `subpath` at the canonical copy only.
- **Closure verification**: every path-like reference in every mirrored `SKILL.md` must resolve inside the mirror — dangling references fail the sync.
- **Safety**: symlinks are rejected, path traversal is rejected, files > 5MB are rejected (per-source `maxFileBytes` override available), skill dirs > 10MB warn. Skill code is never executed — parse only.

The next `sync` run (daily cron, `sources.json` push, or manual dispatch) mirrors, validates, and regenerates `index.json`, `catalog/`, `sources/*.pinned`, `marketplace.json` and the README tables.

## 2. Add a first-party skill (PR under `skills/relativity/`)

```
skills/relativity/<skill-id>/SKILL.md
skills/relativity/<skill-id>/…            # references/, scripts/, assets/
```

- `SKILL.md` follows the [agentskills.io spec](https://agentskills.io/specification): frontmatter `name` (must equal the directory name) + `description`.
- First-party skills are flagged `official: true` in the index.
- Keep it self-contained; add an entry to `NOTICE` if you vendor third-party content.

## Never hand-edit (CI-owned)

| Path | Owner |
|---|---|
| `index.json` | `scripts/sync.mjs` |
| `catalog/**` | `scripts/sync.mjs` |
| `sources/*.pinned` | `scripts/sync.mjs` |
| `.claude-plugin/marketplace.json` | `scripts/sync.mjs` |
| README blocks between `<!-- hub:*:start/end -->` markers | `scripts/render-readme.mjs` |

`validate.yml` runs `node scripts/validate.mjs` on every PR and blocks violations (frontmatter, safety, digests, README↔index drift).

## Local pipeline (Node 22, zero npm dependencies)

```bash
node scripts/sync.mjs            # incremental sync (use --force to ignore pins, --only <id>)
node scripts/validate.mjs        # full gate — exits non-zero on violations
node scripts/render-readme.mjs   # regenerate README from index.json
node scripts/package.mjs         # per-skill tarballs + SHA256SUMS for the Release
```

## Commits

CI commits only when something changed, with the deterministic message:

```
sync: N updated, M added, K removed (source-a, source-b)
```
