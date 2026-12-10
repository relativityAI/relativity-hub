#!/usr/bin/env node
/**
 * sync.mjs — incremental sync engine for relativity-hub.
 *
 * For every enabled source in sources.json: resolve upstream HEAD, skip when
 * unchanged (pin match), otherwise sparse-clone into .sync-tmp (never the repo
 * tree), discover skills (platform rule: dir + valid SKILL.md frontmatter, max
 * 3 levels, shallower shadows deeper, dedupe by name), mirror each skill dir
 * verbatim plus the source's extraPaths, verify every path-like reference in
 * every SKILL.md resolves inside the mirror, hash, tombstone removals, and
 * rewrite index.json / catalog/ / sources/*.pinned / .claude-plugin/marketplace.json
 * / README (via render-readme.mjs).
 *
 * NEVER executes skill code — parse only. Zero npm dependencies.
 *
 * Usage: node scripts/sync.mjs [--force] [--only <source-id>] [--dry-run]
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, lstatSync, readdirSync, statSync, copyFileSync } from "node:fs";
import { join, resolve, dirname, relative, sep, basename } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseFrontmatter,
  SPEC_NAME_RE,
  slugifyDirName,
  dirDigest,
  sha256Hex,
  walkFiles,
  extractPathRefs,
  mapUpstreamToMirror,
  validateSources,
} from "./validate.mjs";
import { renderReadme } from "./render-readme.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TMP_ROOT = join(REPO_ROOT, ".sync-tmp");
const SKIP_DISCOVERY = new Set([".git", "node_modules", "__pycache__", ".venv"]);
const MAX_SKILL_DEPTH = 3; // levels of nesting below the source subpath

// ── git helpers (plain CLI, unauthenticated) ─────────────────────────────────

function git(args, opts = {}) {
  try {
    return execFileSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      ...opts,
    });
  } catch (e) {
    const err = (e.stderr || e.stdout || e.message || "").toString().trim();
    throw new Error(`git ${args.join(" ")} failed: ${err.slice(0, 500)}`);
  }
}

function resolveHeadSha(repo, branch) {
  const out = git(["ls-remote", `https://github.com/${repo}.git`, `refs/heads/${branch}`]).trim();
  if (!out) throw new Error(`${repo}: no ref for branch "${branch}"`);
  return out.split(/\s+/)[0];
}

function cloneSource(source, tmpDir) {
  const url = `https://github.com/${source.repo}.git`;
  const dir = join(tmpDir, source.id);
  // subpath "." mirrors the repo root (small repos) — full shallow checkout.
  // Anything else: sparse cone of subpath + closure paths, so upstream junk
  // (ai-berkshire's reports/ + assets/) never enters the temp clone.
  const sparse = source.subpath !== ".";
  const args = ["clone", "--depth", "1", "--filter=blob:none", "--branch", source.branch];
  if (sparse) args.push("--sparse");
  args.push(url, dir);
  git(args);
  if (sparse) {
    const cone = [source.subpath, ...closurePaths(source)];
    git(["-C", dir, "sparse-checkout", "set", "--cone", ...cone]);
  }
  return dir;
}

/** extraPaths + repo-root tools/ when mirrorTools is set. */
function closurePaths(source) {
  const out = [...source.extraPaths];
  if (source.mirrorTools && !out.includes("tools")) out.push("tools");
  return out;
}

// ── License detection (from the clone, no API) ───────────────────────────────

function detectLicense(cloneDir) {
  for (const name of ["LICENSE", "LICENSE.md", "LICENSE.txt", "COPYING"]) {
    let text = null;
    try {
      text = readFileSync(join(cloneDir, name), "utf8");
    } catch {
      try {
        text = git(["-C", cloneDir, "show", `HEAD:${name}`]);
      } catch {
        /* try next */
      }
    }
    if (!text) continue;
    if (/MIT License/i.test(text) && /Permission is hereby granted/i.test(text)) return "MIT";
    if (/Apache License/i.test(text) && /Version 2\.0/i.test(text)) return "Apache-2.0";
    if (/GNU AFFERO GENERAL PUBLIC LICENSE/i.test(text)) return "AGPL-3.0";
    if (/GNU GENERAL PUBLIC LICENSE/i.test(text)) return "GPL-3.0";
  }
  return "UNKNOWN";
}

// ── Skill discovery (port of the platform rule) ──────────────────────────────

/**
 * A directory containing a SKILL.md whose YAML frontmatter has a spec-valid
 * `name` and a 1-1024 char `description` is a skill. Scan under `start` at max
 * MAX_SKILL_DEPTH levels of nesting; a claimed dir is never descended into
 * (shallower SKILL.md shadows deeper ones); dedupe by skill name, shallowest
 * first.
 */
function discoverSkills(start) {
  const found = [];
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    if (entries.includes("SKILL.md")) {
      let fm = null;
      try {
        fm = parseFrontmatter(readFileSync(join(dir, "SKILL.md"), "utf8"));
      } catch {
        /* broken file — not a skill */
      }
      const name = fm && typeof fm.name === "string" ? fm.name : null;
      const desc = fm && typeof fm.description === "string" ? fm.description : null;
      if (name && SPEC_NAME_RE.test(name) && desc && desc.length >= 1 && desc.length <= 1024) {
        found.push({ dir, depth, name });
      }
      return; // claimed — never descend (shallower shadows deeper)
    }
    if (depth >= MAX_SKILL_DEPTH) return;
    for (const entry of entries) {
      if (entry.startsWith(".") || SKIP_DISCOVERY.has(entry)) continue;
      const p = join(dir, entry);
      try {
        if (statSync(p).isDirectory()) walk(p, depth + 1);
      } catch {
        /* unreadable — skip */
      }
    }
  };
  walk(start, 0);
  // dedupe by skill name: shallowest wins, then path order
  found.sort((a, b) => a.depth - b.depth || (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
  const seen = new Set();
  const out = [];
  for (const f of found) {
    if (seen.has(f.name)) continue;
    seen.add(f.name);
    out.push(f);
  }
  return out.sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
}

// ── Copying (verbatim, lean, safe) ───────────────────────────────────────────

function matchGlob(pattern, path) {
  const rx = "^" + pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\u0000/g, ".*") + "$";
  return new RegExp(rx).test(path);
}

function makeExcluder(source, cloneDir) {
  const exempt = closurePaths(source);
  const patterns = source.exclude || [];
  if (!patterns.length) return () => false;
  return (cloneRel) => {
    if (exempt.some((p) => cloneRel === p || cloneRel.startsWith(p + "/"))) return false; // extraPaths are never excluded
    return patterns.some((p) => matchGlob(p, cloneRel));
  };
}

/**
 * Recursively copy srcDir → destDir. Rejects symlinks and oversized files
 * (per-source maxFileBytes override, default 5MB). `isExcluded` receives the
 * clone-relative path of each entry.
 */
function copyTree(srcDir, destDir, { isExcluded, cloneDir, maxBytes, label }) {
  const walk = (s, d, cloneRel) => {
    let entries;
    try {
      entries = readdirSync(s).sort();
    } catch (e) {
      throw new Error(`${label}: unreadable ${cloneRel || "."} (${e.message})`);
    }
    mkdirSync(d, { recursive: true });
    for (const entry of entries) {
      const src = join(s, entry);
      const dest = join(d, entry);
      const rel = cloneRel ? `${cloneRel}/${entry}` : entry;
      const st = lstatSync(src);
      if (st.isSymbolicLink()) throw new Error(`${label}: symlink rejected at ${rel}`);
      if (isExcluded(rel)) continue;
      if (st.isDirectory()) {
        walk(src, dest, rel);
      } else if (st.isFile()) {
        if (st.size > maxBytes) throw new Error(`${label}: ${rel} is ${st.size} bytes — over the ${maxBytes}-byte cap`);
        copyFileSync(src, dest);
      }
    }
  };
  walk(srcDir, destDir, "");
}

// ── Entry building ───────────────────────────────────────────────────────────

function detectLanguage(text) {
  const cjk = (text.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length;
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  return cjk + latin > 0 && cjk / (cjk + latin) > 0.35 ? "zh" : "en";
}

function tagsFromFm(fm) {
  const out = [];
  const md = fm && fm.metadata;
  if (md && typeof md === "object" && typeof md.tags === "string") out.push(...md.tags.split(",").map((t) => t.trim()).filter(Boolean));
  if (typeof fm?.tags === "string") out.push(...fm.tags.split(",").map((t) => t.trim()).filter(Boolean));
  if (Array.isArray(fm?.tags)) out.push(...fm.tags.map(String));
  return [...new Set(out)];
}

function entryForSkill({ source, skillDir, cloneSkillDir, cloneRoot, mirrorRel, headSha, syncedAt, license }) {
  const dirName = basename(skillDir);
  const slug = slugifyDirName(dirName);
  if (!slug) throw new Error(`${mirrorRel}: directory name "${dirName}" is not a spec-valid slug`);
  const skillMd = join(skillDir, "SKILL.md");
  const fm = parseFrontmatter(readFileSync(skillMd, "utf8"));
  if (!fm) throw new Error(`${mirrorRel}: missing frontmatter`);
  const name = typeof fm.name === "string" ? fm.name : "";
  if (name !== slug) throw new Error(`${mirrorRel}: frontmatter name "${name}" != directory slug "${slug}"`);
  const description = typeof fm.description === "string" ? fm.description : "";
  if (!description || description.length > 1024) throw new Error(`${mirrorRel}: bad description`);

  const files = walkFiles(skillDir).map((f) => ({
    path: relative(skillDir, f.abs).split(sep).join("/"),
    content: readFileSync(f.abs),
  }));
  const bytes = files.reduce((n, f) => n + f.content.length, 0);

  // Reference closure against upstream ground truth: resolve each ref in
  // upstream coordinates (skill-dir-relative, then repo-root-relative), map
  // the target through the mirror layout, and require it on disk — a ref that
  // resolves upstream but not in the mirror means the mirror LOST content.
  // Refs that resolve nowhere upstream (runtime-generated files like
  // trader/plan.json) are recorded in the catalog as upstreamUnresolved and
  // skipped by validate.mjs — we mirror upstream verbatim, we don't invent files.
  const mirrorRootRel = `skills/${source.repo.split("/")[0]}/${source.repo.split("/")[1]}`;
  const upstreamUnresolved = [];
  for (const ref of extractPathRefs(readFileSync(skillMd, "utf8"))) {
    const clean = ref.replace(/^\.\//, "").replace(/\/+$/, "");
    if (!clean) continue;
    const cands = [resolve(cloneSkillDir, clean), resolve(cloneRoot, clean)].filter(
      (abs) => !relative(cloneRoot, abs).startsWith(".."),
    );
    const inMirror = (abs) =>
      existsSync(join(REPO_ROOT, mapUpstreamToMirror(relative(cloneRoot, abs).split(sep).join("/"), source.subpath, mirrorRootRel)));
    if (cands.some(inMirror)) continue;
    if (cands.some((abs) => existsSync(abs))) {
      throw new Error(`${mirrorRel}: dangling reference "${ref}" — resolves upstream but not in the mirror`);
    }
    upstreamUnresolved.push(ref);
  }

  return {
    id: `${source.repo}/${name}`,
    name,
    description,
    category: source.category,
    tags: tagsFromFm(fm),
    license: typeof fm.license === "string" && fm.license.trim() ? fm.license.trim() : license,
    official: false,
    language: detectLanguage(description + "\n" + readFileSync(skillMd, "utf8")),
    source: { repo: source.repo, commit: headSha, subpath: source.subpath, syncedAt },
    path: mirrorRel,
    digest: "sha256:" + dirDigest(files),
    bytes,
    closure: closurePaths(source),
    removed: false,
    lastSeen: null,
    upstreamUnresolved,
    // helpers (stripped before writing index.json)
    _files: files.map((f) => ({ path: f.path, sha256: sha256Hex(f.content), bytes: f.content.length })),
  };
}

// ── Catalog + marketplace ────────────────────────────────────────────────────

function writeCatalog(entry) {
  const p = join(REPO_ROOT, "catalog", `${entry.id}.json`);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(
    p,
    JSON.stringify(
      {
        id: entry.id,
        name: entry.name,
        path: entry.path,
        digest: entry.digest,
        bytes: entry.bytes,
        files: entry._files,
        closure: entry.closure,
        upstreamUnresolved: entry.upstreamUnresolved || [],
      },
      null,
      2,
    ) + "\n",
  );
}

function writeMarketplace(index, sources) {
  const live = index.skills.filter((s) => !s.removed);
  const plugins = [];
  for (const src of sources) {
    const skills = live.filter((s) => s.source.repo === src.repo).map((s) => s.path).sort();
    if (!skills.length) continue;
    const synced = live.find((s) => s.source.repo === src.repo).source.syncedAt;
    plugins.push({
      name: src.id,
      source: "./",
      strict: false,
      description: src.description || src.label,
      version: synced.slice(0, 10).replace(/-/g, "."),
      author: { name: src.repo.split("/")[0], url: `https://github.com/${src.repo.split("/")[0]}` },
      homepage: `https://github.com/${src.repo}`,
      repository: `https://github.com/${src.repo}`,
      license: live.find((s) => s.source.repo === src.repo).license,
      keywords: [src.category, "skills"],
      skills: skills.map((p) => `./${p}`),
    });
  }
  const p = join(REPO_ROOT, ".claude-plugin", "marketplace.json");
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(
    p,
    JSON.stringify(
      {
        name: "relativity-hub",
        owner: { name: "relativityAI", url: "https://github.com/relativityAI" },
        metadata: {
          description: "Curated aggregation of finance & trading agent skills — mirrored, validated and versioned from 7 upstream repositories.",
          version: "1.0.0",
        },
        plugins,
      },
      null,
      2,
    ) + "\n",
  );
}

// ── Main ─────────────────────────────────────────────────────────────────────

function loadJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

function main() {
  const argv = process.argv.slice(2);
  const force = argv.includes("--force");
  const dryRun = argv.includes("--dry-run");
  const onlyIdx = argv.indexOf("--only");
  const only = onlyIdx >= 0 ? argv[onlyIdx + 1] : null;

  const { errors: srcErrors, sources } = validateSources();
  if (srcErrors.length) {
    console.error("✗ sources.json invalid:");
    for (const e of srcErrors) console.error(`  - ${e}`);
    process.exit(1);
  }
  const enabled = sources.filter((s) => s.enabled && (!only || s.id === only));
  if (!enabled.length) {
    console.error(`✗ no enabled sources${only ? ` matching --only ${only}` : ""}`);
    process.exit(1);
  }

  const prevIndex = loadJson(join(REPO_ROOT, "index.json"), null);
  const prevSkills = prevIndex && Array.isArray(prevIndex.skills) ? prevIndex.skills : [];
  const prevById = new Map(prevSkills.map((s) => [s.id, s]));

  rmSync(TMP_ROOT, { recursive: true, force: true });
  mkdirSync(TMP_ROOT, { recursive: true });

  const entries = []; // live entries for this run
  const stats = []; // { source, added, updated, removed, skipped }
  const touchedSources = new Set();

  for (const source of sources) {
    const owner = source.repo.split("/")[0];
    const repoName = source.repo.split("/")[1];
    const mirrorRel = `skills/${owner}/${repoName}`;
    const mirrorAbs = join(REPO_ROOT, mirrorRel);
    const pinPath = join(REPO_ROOT, "sources", `${owner}/${repoName}.pinned`);

    if (!source.enabled || (only && source.id !== only)) {
      // disabled source: tombstone its skills below (absent from entries)
      if (!source.enabled) {
        for (const s of prevSkills.filter((p) => p.source.repo === source.repo && !p.removed)) {
          entries.push({ ...s, removed: true, lastSeen: s.source.commit });
          touchedSources.add(source.id);
        }
      }
      continue;
    }

    const headSha = resolveHeadSha(source.repo, source.branch);
    const pin = loadJson(pinPath, null);
    const prevEntries = prevSkills.filter((s) => s.source.repo === source.repo && !s.removed);
    const unchanged =
      !force &&
      pin &&
      pin.sha === headSha &&
      existsSync(mirrorAbs) &&
      prevEntries.length > 0 &&
      existsSync(join(REPO_ROOT, "index.json"));

    if (unchanged) {
      // Incremental skip: rebuild catalogs from the local mirror (digest drift
      // is caught by validate.mjs), carry index entries as-is. The catalog's
      // upstreamUnresolved allow-list is preserved across the rewrite.
      for (const entry of prevEntries) {
        const skillDir = join(REPO_ROOT, entry.path);
        const files = walkFiles(skillDir).map((f) => ({
          path: relative(skillDir, f.abs).split(sep).join("/"),
          content: readFileSync(f.abs),
        }));
        let upstreamUnresolved = [];
        try {
          const cat = JSON.parse(readFileSync(join(REPO_ROOT, "catalog", `${entry.id}.json`), "utf8"));
          upstreamUnresolved = Array.isArray(cat.upstreamUnresolved) ? cat.upstreamUnresolved : [];
        } catch {
          /* no catalog yet — validate will flag it */
        }
        entries.push({
          ...entry,
          upstreamUnresolved,
          _files: files.map((f) => ({ path: f.path, sha256: sha256Hex(f.content), bytes: f.content.length })),
        });
      }
      stats.push({ id: source.id, count: prevEntries.length, skipped: true });
      continue;
    }

    console.log(`↻ ${source.id}: ${pin ? `${pin.sha.slice(0, 7)} → ${headSha.slice(0, 7)}` : `initial sync @ ${headSha.slice(0, 7)}`}`);
    const cloneDir = cloneSource(source, TMP_ROOT);
    const license = detectLicense(cloneDir);

    const start = source.subpath === "." ? cloneDir : join(cloneDir, source.subpath);
    if (!existsSync(start)) throw new Error(`${source.id}: subpath "${source.subpath}" missing in clone`);
    const discovered = discoverSkills(start);
    if (!discovered.length && prevEntries.length) {
      throw new Error(`${source.id}: discovery found 0 skills but ${prevEntries.length} are pinned — refusing to wipe the mirror`);
    }

    // wipe the source mirror, then copy skills + closure
    rmSync(mirrorAbs, { recursive: true, force: true });
    mkdirSync(mirrorAbs, { recursive: true });
    const isExcluded = makeExcluder(source, cloneDir);
    const maxBytes = typeof source.maxFileBytes === "number" ? source.maxFileBytes : 5 * 1024 * 1024;

    for (const skill of discovered) {
      const relFromStart = relative(start, skill.dir).split(sep).join("/");
      const dest = join(mirrorAbs, relFromStart);
      copyTree(skill.dir, dest, { isExcluded, cloneDir, maxBytes, label: source.id });
    }
    for (const extra of closurePaths(source)) {
      const src = join(cloneDir, extra);
      if (!existsSync(src)) throw new Error(`${source.id}: extraPath "${extra}" missing in clone`);
      copyTree(src, join(mirrorAbs, extra), {
        isExcluded: () => false, // extraPaths are exempt from exclude patterns
        cloneDir,
        maxBytes,
        label: `${source.id} (extraPath ${extra})`,
      });
    }

    const syncedAt = new Date().toISOString();
    let count = 0;
    for (const skill of discovered) {
      const relFromStart = relative(start, skill.dir).split(sep).join("/");
      const mirrorRelSkill = `${mirrorRel}/${relFromStart}`;
      const entry = entryForSkill({
        source,
        skillDir: join(mirrorAbs, relFromStart),
        cloneSkillDir: skill.dir,
        cloneRoot: cloneDir,
        mirrorRel: mirrorRelSkill,
        headSha,
        syncedAt,
        license,
      });
      const prev = prevById.get(entry.id);
      if (prev && prev.digest === entry.digest && prev.source.commit === entry.source.commit) {
        entries.push({ ...entry, _files: entry._files }); // content unchanged, commit advanced — still "updated"? no: digest same → unchanged content
      } else {
        entries.push(entry);
      }
      count++;
    }

    // tombstones: skills that upstream dropped
    const nowIds = new Set(entries.filter((e) => e.source.repo === source.repo).map((e) => e.id));
    let removed = 0;
    for (const prev of prevEntries) {
      if (!nowIds.has(prev.id)) {
        entries.push({ ...prev, removed: true, lastSeen: prev.source.commit });
        removed++;
        touchedSources.add(source.id);
      }
    }
    if (count || removed) touchedSources.add(source.id);

    mkdirSync(dirname(pinPath), { recursive: true });
    writeFileSync(pinPath, JSON.stringify({ sha: headSha, syncedAt }, null, 2) + "\n");
    stats.push({ id: source.id, count, removed, skipped: false });
  }

  // tombstone skills whose source vanished from sources.json entirely
  const liveIds = new Set(entries.filter((e) => !e.removed).map((e) => e.id));
  const knownRepos = new Set(sources.map((s) => s.repo));
  for (const prev of prevSkills) {
    if (prev.removed) { entries.push(prev); continue; } // keep existing tombstones
    if (liveIds.has(prev.id)) continue;
    if (knownRepos.has(prev.source.repo)) continue; // handled above
    entries.push({ ...prev, removed: true, lastSeen: prev.source.commit });
    touchedSources.add(prev.source.repo);
  }

  entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // diff vs previous index → commit stats
  let added = 0;
  let updated = 0;
  let removedCount = 0;
  for (const e of entries) {
    if (e.removed) {
      if (!prevById.has(e.id)) removedCount++; // fresh tombstone this run
      continue;
    }
    const prev = prevById.get(e.id);
    if (!prev) added++;
    else if (prev.digest !== e.digest || prev.source.commit !== e.source.commit) updated++;
  }

  const index = {
    version: 1,
    generatedAt: new Date().toISOString(),
    counts: { skills: entries.filter((e) => !e.removed).length, sources: sources.length },
    skills: entries.map(({ _files, upstreamUnresolved, ...rest }) => rest),
  };

  const prevSerialized = prevIndex ? JSON.stringify({ counts: prevIndex.counts, skills: prevIndex.skills }) : null;
  const nextSerialized = JSON.stringify({ counts: index.counts, skills: index.skills });
  const contentChanged = prevSerialized !== nextSerialized;

  if (dryRun) {
    console.log(`\n[dry-run] ${index.counts.skills} skills, ${index.counts.sources} sources — nothing written`);
    for (const s of stats) console.log(`  ${s.id}: ${s.skipped ? "skipped (up to date)" : `${s.count} skills${s.removed ? `, ${s.removed} removed` : ""}`}`);
    rmSync(TMP_ROOT, { recursive: true, force: true });
    return;
  }

  // catalogs for every live skill (idempotent content — no diff when unchanged)
  for (const e of entries.filter((x) => !x.removed)) writeCatalog(e);

  if (contentChanged || !prevIndex) writeFileSync(join(REPO_ROOT, "index.json"), JSON.stringify(index, null, 2) + "\n");
  else console.log("index.json unchanged");

  writeMarketplace(index, sources);
  const { changed: readmeChanged } = renderReadme(REPO_ROOT);

  // commit message (only when something actually changed) — kept at the repo
  // root because .sync-tmp is removed at the end of a successful run
  const msgPath = join(REPO_ROOT, ".sync-commit-msg");
  const changedSources = [...touchedSources];
  const somethingChanged = contentChanged || !prevIndex || readmeChanged || stats.some((s) => !s.skipped);
  if (somethingChanged && (added || updated || removedCount || readmeChanged || !prevIndex)) {
    const srcList = changedSources.length ? ` (${changedSources.join(", ")})` : "";
    const msg = `sync: ${updated} updated, ${added} added, ${removedCount} removed${srcList}`;
    writeFileSync(msgPath, msg + "\n");
    console.log(`\n📝 ${msg}`);
  } else {
    rmSync(msgPath, { force: true });
    console.log("\n✓ no changes");
  }

  for (const s of stats) console.log(`  ${s.id}: ${s.skipped ? "skipped (pin matches upstream)" : `${s.count} mirrored${s.removed ? `, ${s.removed} tombstoned` : ""}`}`);
  console.log(`✓ ${index.counts.skills} live skills from ${index.counts.sources} sources`);

  rmSync(TMP_ROOT, { recursive: true, force: true });
}

try {
  main();
} catch (e) {
  console.error(`✗ sync failed: ${e.message}`);
  console.error(`  (temp clone kept at ${TMP_ROOT} for inspection)`);
  process.exit(1);
}
