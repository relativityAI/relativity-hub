#!/usr/bin/env node
/**
 * validate.mjs — frontmatter + safety gate for relativity-hub.
 *
 * Zero npm dependencies: node: builtins only. Parses, never executes, skill
 * content. Rules mirror the Relativity platform's agentskills.io parser
 * (services/harness/skills.ts) so a skill accepted here is accepted there.
 *
 * CLI:  node scripts/validate.mjs [--sources] [--skills] [--index] [--readme]
 *       (default: everything present)
 * Exit: non-zero with a readable list of violations.
 */
import { readFileSync, readdirSync, statSync, lstatSync, existsSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep, basename, dirname } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Platform-identical spec rule (services/harness/skills.ts SPEC_NAME_RE). */
export const SPEC_NAME_RE = /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

const MAX_FILE_BYTES_DEFAULT = 5 * 1024 * 1024; // 5MB per-file cap
const SKILL_DIR_WARN_BYTES = 10 * 1024 * 1024; // warn above 10MB per skill dir
const SKIP_DIRS = new Set([".git", "node_modules", "__pycache__", ".venv", ".sync-tmp", ".release-staging"]);

// ── Frontmatter (YAML subset — the agentskills.io shape) ─────────────────────

function stripQuotes(v) {
  if (v.length >= 2 && ((v[0] === '"' && v[v.length - 1] === '"') || (v[0] === "'" && v[v.length - 1] === "'"))) {
    return v.slice(1, -1);
  }
  return v;
}

function parseYamlLite(src) {
  const lines = src.split(/\r?\n/);
  const root = {};
  let i = 0;
  const readValue = (indent) => {
    // called when value after key: is empty — decide block type from following lines
    let j = i + 1;
    while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith("#"))) j++;
    if (j >= lines.length) return { value: null, next: j };
    const nextIndent = lines[j].match(/^ */)[0].length;
    if (nextIndent <= indent) return { value: null, next: j };
    if (lines[j].trim().startsWith("- ")) {
      const arr = [];
      while (j < lines.length) {
        const t = lines[j].trim();
        if (!t) { j++; continue; }
        const ind = lines[j].match(/^ */)[0].length;
        if (ind < nextIndent || !t.startsWith("- ")) break;
        arr.push(stripQuotes(t.slice(2).trim()));
        j++;
      }
      return { value: arr, next: j };
    }
    // nested map
    const obj = {};
    while (j < lines.length) {
      const t = lines[j].trim();
      if (!t) { j++; continue; }
      const ind = lines[j].match(/^ */)[0].length;
      if (ind < nextIndent) break;
      const km = t.match(/^([A-Za-z_][\w.-]*)\s*:\s*(.*)$/);
      if (!km) break;
      obj[km[1]] = km[2].trim() ? stripQuotes(km[2].trim().replace(/\s+#.*$/, "").trim()) : "";
      j++;
    }
    return { value: obj, next: j };
  };
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) { i++; continue; }
    const indent = line.match(/^ */)[0].length;
    if (indent !== 0) { i++; continue; } // stray indentation at root — ignore
    const m = line.match(/^([A-Za-z_][\w.-]*)\s*:\s*(.*)$/);
    if (!m) { i++; continue; }
    const key = m[1];
    let value = m[2].trim();
    if (value === "" || /^[|>][+-]?$/.test(value)) {
      if (value === "") {
        const r = readValue(indent);
        root[key] = r.value;
        i = r.next;
        continue;
      }
      // block scalar
      const fold = value[0] === ">";
      const strip = value.includes("-");
      i++;
      const collected = [];
      let ind = -1;
      while (i < lines.length && (lines[i].trim() === "" || /^\s/.test(lines[i]))) {
        if (ind < 0 && lines[i].trim()) ind = lines[i].match(/^ */)[0].length;
        collected.push(lines[i]);
        i++;
      }
      const body = collected.map((l) => (ind > 0 ? l.slice(Math.min(ind, l.match(/^ */)[0].length)) : l)).join("\n");
      root[key] = fold ? body.replace(/\s*\n\s*/g, " ").trim() : strip ? body.replace(/\n+$/, "") : body.replace(/\n+$/, "\n");
      continue;
    }
    if (value.startsWith("#")) { root[key] = ""; i++; continue; }
    value = value.replace(/\s+#.*$/, "").trim();
    if (value.startsWith("[") && value.endsWith("]")) {
      root[key] = value === "[]" ? [] : value.slice(1, -1).split(",").map((s) => stripQuotes(s.trim()));
    } else {
      root[key] = stripQuotes(value);
    }
    i++;
  }
  return root;
}

/**
 * YAML frontmatter block between --- fences, or null when absent/broken.
 * Same fence regex as the platform's readFrontmatter.
 */
export function parseFrontmatter(src) {
  const normalized = src.startsWith("\uFEFF") ? src.slice(1) : src;
  const m = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return null;
  try {
    const parsed = parseYamlLite(m[1]);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Platform mirrorSlug: dir/file name → spec-valid slug (or null). */
export function slugifyDirName(raw) {
  const slug = raw.toLowerCase().replace(/\.md$/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return SPEC_NAME_RE.test(slug) ? slug : null;
}

// ── Hashing ──────────────────────────────────────────────────────────────────

export function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Deterministic per-skill dir digest: sha256 over files sorted by relative
 * path, streaming `path + NUL + byteLen + NUL + content` for each.
 * files: [{ path (relative, forward slashes), content: Buffer }]
 */
export function dirDigest(files) {
  const h = createHash("sha256");
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const f of sorted) {
    h.update(f.path, "utf8");
    h.update("\0");
    h.update(String(f.content.length), "utf8");
    h.update("\0");
    h.update(f.content);
  }
  return h.digest("hex");
}

// ── Tree walking ─────────────────────────────────────────────────────────────

/**
 * Walk a directory tree (depth-limited), rejecting symlinks and path
 * traversal on the way. Returns flat file list: { rel, abs, size }.
 */
export function walkFiles(root, opts = {}) {
  const { maxDepth = Infinity, onSkip = () => {} } = opts;
  const out = [];
  const walk = (dir, rel, depth) => {
    let entries;
    try {
      entries = readdirSync(dir);
    } catch (e) {
      onSkip(rel || ".", e.message);
      return;
    }
    for (const entry of entries.sort()) {
      const abs = join(dir, entry);
      const r = rel ? `${rel}/${entry}` : entry;
      let st;
      try {
        st = lstatSync(abs);
      } catch (e) {
        onSkip(r, e.message);
        continue;
      }
      if (st.isSymbolicLink()) {
        onSkip(r, "symlink");
        continue;
      }
      if (st.isDirectory()) {
        if (SKIP_DIRS.has(entry)) continue;
        if (depth + 1 <= maxDepth) walk(abs, r, depth + 1);
      } else if (st.isFile()) {
        out.push({ rel: r, abs, size: st.size });
      }
    }
  };
  walk(root, "", 0);
  return out;
}

/** All skill dirs (dirs containing SKILL.md) under root, any depth. */
export function findSkillDirs(root) {
  const out = [];
  const walk = (dir, rel, depth) => {
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    if (entries.includes("SKILL.md")) {
      out.push({ dir, rel: rel || "" });
      return; // claimed — never descend (shallower shadows deeper)
    }
    for (const entry of entries.sort()) {
      if (entry.startsWith(".") || SKIP_DIRS.has(entry)) continue;
      const abs = join(dir, entry);
      try {
        if (statSync(abs).isDirectory()) walk(abs, rel ? `${rel}/${entry}` : entry, depth + 1);
      } catch {
        /* unreadable — skip */
      }
    }
  };
  walk(root, "", 0);
  return out;
}

// ── Path-like reference extraction from a SKILL.md ───────────────────────────

const URL_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i;
const HAS_UNRESOLVABLE = /[*<>{}$~\[\]()"'\s]/;

/**
 * Path-like references in a SKILL.md: relative markdown link targets and
 * inline-code spans that look like files/dirs. Templates, URLs, globs and
 * prose are skipped — they cannot resolve to a concrete path.
 */
export function extractPathRefs(markdown) {
  const refs = new Set();
  const withoutFm = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
  // markdown links: [text](target)
  for (const m of withoutFm.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const target = m[1].split("#")[0]; // drop #fragment
    if (!target || URL_RE.test(m[1]) || HAS_UNRESOLVABLE.test(target)) continue;
    refs.add(target);
  }
  // html-ish src/href
  for (const m of withoutFm.matchAll(/\b(?:src|href)=["']([^"']+)["']/g)) {
    const target = m[1].split("#")[0];
    if (!target || URL_RE.test(m[1]) || HAS_UNRESOLVABLE.test(target)) continue;
    refs.add(target);
  }
  // inline code spans that look like paths
  for (const m of withoutFm.matchAll(/`([^`\n]+)`/g)) {
    const target = m[1].trim();
    if (!target || target.includes("`")) continue;
    if (URL_RE.test(target) || HAS_UNRESOLVABLE.test(target)) continue;
    if (target.startsWith("-") || target.startsWith("/") || target.includes("=")) continue;
    const looksLikePath =
      target.includes("/") ||
      /\.[A-Za-z0-9]{1,6}$/.test(target);
    if (looksLikePath) refs.add(target);
  }
  return [...refs];
}

/**
 * Map an upstream-root-relative path to its mirror location. The mirror keeps
 * the subpath-relative layout of skills and the repo-root layout of extras,
 * so the subpath prefix is stripped when mapping (skills live at
 * skills/<owner>/<repo>/<subpath-stripped path>).
 */
export function mapUpstreamToMirror(rel, subpath, mirrorRootRel) {
  if (subpath && subpath !== ".") {
    if (rel === subpath) return mirrorRootRel;
    if (rel.startsWith(subpath + "/")) rel = rel.slice(subpath.length + 1);
  }
  return mirrorRootRel + (rel ? "/" + rel : "");
}

/**
 * Verify every path-like reference in a SKILL.md resolves within the mirrored
 * tree. Resolution runs in UPSTREAM coordinates (virtual repo root + the
 * skill's upstream location) exactly as the author wrote it, then the target
 * is mapped through the mirror layout and must exist on disk — so `../../
 * examples/workflows/x`, `skills/other-skill/SKILL.md` and `tools/foo.py`
 * all verify correctly despite the subpath-stripped mirror. Refs that resolve
 * neither upstream nor in the mirror are listed by the sync in the catalog
 * (`upstreamUnresolved` — runtime-generated files) and skipped via `allow`.
 * Returns dangling refs.
 */
export function verifySkillRefs({ skillDir, mirrorPathRel, mirrorRootRel, subpath = ".", repoRoot, allow = new Set() }) {
  const file = join(skillDir, "SKILL.md");
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    return [`${skillDir}: unreadable SKILL.md (${e.message})`];
  }
  const relToRoot = mirrorPathRel.slice(mirrorRootRel.length + 1); // skill dir within its mirror root
  const upSub = subpath && subpath !== "." ? `${subpath}/${relToRoot}` : relToRoot;
  const UP = "/__upstream__";
  const upSkillDir = join(UP, upSub);
  const dangling = [];
  for (const ref of extractPathRefs(text)) {
    if (allow.has(ref)) continue;
    const clean = ref.replace(/^\.\//, "").replace(/\/+$/, "");
    if (!clean) continue;
    let ok = false;
    for (const base of [upSkillDir, UP]) {
      const abs = resolve(base, clean);
      const r = relative(UP, abs);
      if (r.startsWith("..")) continue; // escapes the upstream root — nothing to mirror
      const mapped = mapUpstreamToMirror(r.split(sep).join("/"), subpath, mirrorRootRel);
      if (existsSync(join(repoRoot, mapped))) {
        ok = true;
        break;
      }
    }
    if (!ok) dangling.push(`dangling reference "${ref}"`);
  }
  return dangling;
}

// ── sources.json shape ───────────────────────────────────────────────────────

export function validateSources(sourcesPath = join(REPO_ROOT, "sources.json")) {
  const errors = [];
  let data;
  try {
    data = JSON.parse(readFileSync(sourcesPath, "utf8"));
  } catch (e) {
    return { errors: [`sources.json: unparseable (${e.message})`], sources: [] };
  }
  if (data.version !== 1) errors.push("sources.json: version must be 1");
  if (!Array.isArray(data.sources) || !data.sources.length) {
    errors.push("sources.json: sources must be a non-empty array");
    return { errors, sources: [] };
  }
  const seen = new Set();
  const fields = ["id", "repo", "branch", "subpath", "label", "category", "enabled", "mirrorTools", "extraPaths", "exclude"];
  for (const [i, s] of data.sources.entries()) {
    const at = `sources.json: sources[${i}]`;
    for (const f of fields) if (!(f in s)) errors.push(`${at}: missing field "${f}"`);
    if (typeof s.id !== "string" || !SPEC_NAME_RE.test(s.id)) errors.push(`${at}: id must be a spec-valid slug`);
    if (seen.has(s.id)) errors.push(`${at}: duplicate id "${s.id}"`);
    seen.add(s.id);
    if (typeof s.repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(s.repo)) errors.push(`${at}: repo must be "owner/name"`);
    if (typeof s.branch !== "string" || !s.branch) errors.push(`${at}: branch required`);
    if (typeof s.subpath !== "string" || s.subpath.includes("..") || s.subpath.startsWith("/")) errors.push(`${at}: subpath must be a clean relative path`);
    if (typeof s.label !== "string" || !s.label) errors.push(`${at}: label required`);
    if (typeof s.category !== "string" || !s.category) errors.push(`${at}: category required`);
    if (typeof s.enabled !== "boolean") errors.push(`${at}: enabled must be boolean`);
    if (typeof s.mirrorTools !== "boolean") errors.push(`${at}: mirrorTools must be boolean`);
    if (!Array.isArray(s.extraPaths) || s.extraPaths.some((p) => typeof p !== "string" || p.includes("..") || p.startsWith("/")))
      errors.push(`${at}: extraPaths must be an array of clean relative paths`);
    if (!Array.isArray(s.exclude) || s.exclude.some((p) => typeof p !== "string"))
      errors.push(`${at}: exclude must be an array of glob strings`);
    if (s.maxFileBytes !== undefined && (typeof s.maxFileBytes !== "number" || s.maxFileBytes <= 0))
      errors.push(`${at}: maxFileBytes must be a positive number`);
  }
  return { errors, sources: data.sources };
}

// ── index.json schema ────────────────────────────────────────────────────────

const SKILL_KEYS = ["id", "name", "description", "category", "tags", "license", "official", "language", "source", "path", "digest", "bytes", "closure", "removed", "lastSeen"];

export function validateIndex(index, sources) {
  const errors = [];
  if (!index || typeof index !== "object") return ["index.json: missing or not an object"];
  if (index.version !== 1) errors.push("index.json: version must be 1");
  if (typeof index.generatedAt !== "string" || Number.isNaN(Date.parse(index.generatedAt)))
    errors.push("index.json: generatedAt must be an ISO timestamp");
  if (!index.counts || typeof index.counts.skills !== "number" || typeof index.counts.sources !== "number")
    errors.push("index.json: counts.{skills,sources} required");
  if (!Array.isArray(index.skills)) {
    errors.push("index.json: skills must be an array");
    return errors;
  }
  const live = index.skills.filter((s) => !s.removed);
  if (index.counts.skills !== live.length)
    errors.push(`index.json: counts.skills ${index.counts.skills} != live skills ${live.length}`);
  if (sources && index.counts.sources !== sources.length)
    errors.push(`index.json: counts.sources ${index.counts.sources} != sources.json entries ${sources.length}`);
  const seen = new Set();
  for (const [i, s] of index.skills.entries()) {
    const at = `index.json: skills[${i}] (${s?.id ?? "?"})`;
    for (const k of SKILL_KEYS) if (!(k in s)) errors.push(`${at}: missing "${k}"`);
    if (typeof s.id !== "string" || (s.id.match(/\//g) || []).length < 2) errors.push(`${at}: id must be <owner>/<repo>/<name>`);
    if (seen.has(s.id)) errors.push(`${at}: duplicate id`);
    seen.add(s.id);
    if (typeof s.name !== "string" || !SPEC_NAME_RE.test(s.name)) errors.push(`${at}: name must be spec-valid`);
    if (typeof s.description !== "string" || s.description.length < 1 || s.description.length > 1024)
      errors.push(`${at}: description must be 1-1024 chars`);
    if (typeof s.path !== "string" || !s.path.startsWith("skills/")) errors.push(`${at}: path must live under skills/`);
    if (typeof s.digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(s.digest)) errors.push(`${at}: digest must be sha256:<64 hex>`);
    if (typeof s.bytes !== "number" || s.bytes < 0) errors.push(`${at}: bytes must be a number`);
    if (!Array.isArray(s.closure)) errors.push(`${at}: closure must be an array`);
    if (typeof s.removed !== "boolean") errors.push(`${at}: removed must be boolean`);
    if (s.removed && typeof s.lastSeen !== "string") errors.push(`${at}: tombstone requires lastSeen`);
    if (!s.removed && s.lastSeen !== null) errors.push(`${at}: live skill must have lastSeen: null`);
    if (!s.source || typeof s.source.repo !== "string" || typeof s.source.commit !== "string" || typeof s.source.syncedAt !== "string")
      errors.push(`${at}: source.{repo,commit,syncedAt} required`);
    if (typeof s.license !== "string" || !s.license) errors.push(`${at}: license required`);
    if (typeof s.official !== "boolean") errors.push(`${at}: official must be boolean`);
    if (!Array.isArray(s.tags)) errors.push(`${at}: tags must be an array`);
  }
  return errors;
}

// ── Full tree validation ─────────────────────────────────────────────────────

/**
 * Allow-list of refs the sync recorded as dangling UPSTREAM (runtime-generated
 * files like `trader/plan.json`) — read from the CI-owned catalog.
 */
function catalogAllowList(repoRoot, relPath) {
  const segs = relPath.split("/");
  if (segs.length < 4) return new Set(); // first-party skills/relativity/<name>
  const id = `${segs[1]}/${segs[2]}/${segs[segs.length - 1]}`;
  try {
    const cat = JSON.parse(readFileSync(join(repoRoot, "catalog", `${id}.json`), "utf8"));
    return new Set(Array.isArray(cat.upstreamUnresolved) ? cat.upstreamUnresolved : []);
  } catch {
    return new Set();
  }
}

function validateSkillDir(skillDir, relPath, mirrorRootRel, subpath, maxFileBytes, repoRoot) {
  const errors = [];
  const warnings = [];
  const dirName = basename(skillDir);
  const slug = slugifyDirName(dirName);
  if (!slug) {
    errors.push(`${relPath}: directory name "${dirName}" is not a spec-valid skill slug`);
    return { errors, warnings };
  }
  const skillMd = join(skillDir, "SKILL.md");
  let text;
  try {
    text = readFileSync(skillMd, "utf8");
  } catch (e) {
    errors.push(`${relPath}: SKILL.md unreadable (${e.message})`);
    return { errors, warnings };
  }
  const fm = parseFrontmatter(text);
  if (!fm) {
    errors.push(`${relPath}: SKILL.md must start with YAML frontmatter delimited by ---`);
    return { errors, warnings };
  }
  const name = fm.name;
  if (typeof name !== "string" || !SPEC_NAME_RE.test(name)) {
    errors.push(`${relPath}: frontmatter name must be 1-64 chars a-z0-9- (platform SPEC_NAME_RE)`);
  } else if (name !== slug) {
    errors.push(`${relPath}: frontmatter name "${name}" must match skill directory "${slug}"`);
  }
  const desc = fm.description;
  if (typeof desc !== "string" || desc.length < 1 || desc.length > 1024) {
    errors.push(`${relPath}: frontmatter description must be 1-1024 chars`);
  }

  // per-file safety + size caps
  const files = walkFiles(skillDir, {
    onSkip: (r, why) => {
      if (why !== "symlink") errors.push(`${relPath}/${r}: unreadable: ${why}`); // symlinks already reported tree-wide
    },
  });
  let total = 0;
  for (const f of files) {
    total += f.size;
    if (f.size > maxFileBytes) {
      errors.push(`${relPath}/${f.rel}: ${f.size} bytes exceeds the ${maxFileBytes}-byte per-file cap`);
    }
  }
  if (total > SKILL_DIR_WARN_BYTES) warnings.push(`${relPath}: skill dir is ${(total / 1048576).toFixed(1)}MB (>10MB — consider trimming)`);

  // reference closure — every path-like ref must resolve inside the mirror
  // (refs the sync recorded as dangling upstream are allow-listed)
  for (const d of verifySkillRefs({
    skillDir,
    mirrorPathRel: relPath,
    mirrorRootRel,
    subpath,
    repoRoot,
    allow: catalogAllowList(repoRoot, relPath),
  })) {
    errors.push(`${relPath}: ${d}`);
  }
  return { errors, warnings };
}

/** Validate the mirrored skills/ tree + index + catalogs. */
export function validateTree(repoRoot = REPO_ROOT) {
  const errors = [];
  const warnings = [];
  const skillsRoot = join(repoRoot, "skills");

  // sources.json first — it defines per-source overrides
  const { errors: srcErrors, sources } = validateSources(join(repoRoot, "sources.json"));
  errors.push(...srcErrors);
  const overrides = new Map();
  for (const s of sources) {
    if (typeof s.maxFileBytes === "number") overrides.set(s.repo, s.maxFileBytes);
  }

  // index.json up front — skill validation needs each skill's subpath and
  // flags any mirrored skill missing from the catalog of record
  const indexPath = join(repoRoot, "index.json");
  let index = null;
  if (existsSync(indexPath)) {
    try {
      index = JSON.parse(readFileSync(indexPath, "utf8"));
    } catch (e) {
      errors.push(`index.json: unparseable (${e.message})`);
    }
  }
  const entryByPath = new Map((index?.skills ?? []).map((e) => [e.path, e]));

  if (!existsSync(skillsRoot)) {
    errors.push("skills/: missing — nothing mirrored yet");
  } else {
    // whole-tree safety: no symlinks, no traversal names
    const allFiles = walkFiles(skillsRoot, {
      onSkip: (r, why) => errors.push(`skills/${r}: ${why === "symlink" ? "symlinks are rejected" : "unreadable: " + why}`),
    });
    for (const f of allFiles) {
      if (f.rel.split("/").some((seg) => seg === "..")) errors.push(`skills/${f.rel}: path traversal segment ".."`);
    }
    // mirror roots: skills/<owner>/<repo> directories; first-party skills land
    // directly at skills/relativity/<skill> (owner-level, no repo segment).
    const mirrors = new Set();
    for (const owner of readdirSync(skillsRoot).sort()) {
      const ownerAbs = join(skillsRoot, owner);
      let ownerSt;
      try {
        ownerSt = lstatSync(ownerAbs);
      } catch {
        continue;
      }
      if (!ownerSt.isDirectory() || ownerSt.isSymbolicLink()) continue;
      if (owner === "relativity") {
        mirrors.add("skills/relativity");
        continue;
      }
      for (const repo of readdirSync(ownerAbs).sort()) {
        const repoAbs = join(ownerAbs, repo);
        try {
          if (statSync(repoAbs).isDirectory()) mirrors.add(`skills/${owner}/${repo}`);
        } catch {
          /* unreadable — skip */
        }
      }
    }
    for (const mirror of [...mirrors].sort()) {
      const abs = join(repoRoot, mirror);
      const owner = mirror.split("/")[1];
      const repoName = mirror.split("/")[2];
      const maxBytes = overrides.get(repoName ? `${owner}/${repoName}` : owner) ?? MAX_FILE_BYTES_DEFAULT;
      const skillDirs = findSkillDirs(abs);
      if (!skillDirs.length) warnings.push(`${mirror}: contains no skill directories`);
      for (const sd of skillDirs) {
        const rel = relative(repoRoot, sd.dir).split(sep).join("/");
        const segs = rel.split("/");
        const mirrorRootRel = segs.length >= 4 ? `skills/${segs[1]}/${segs[2]}` : `skills/${segs[1]}`;
        const entry = entryByPath.get(rel);
        if (index && !entry) errors.push(`${rel}: not present in index.json`);
        const subpath = entry?.source?.subpath ?? ".";
        const { errors: e2, warnings: w2 } = validateSkillDir(sd.dir, rel, mirrorRootRel, subpath, maxBytes, repoRoot);
        errors.push(...e2);
        warnings.push(...w2);
      }
      // closure files (outside skill dirs) still obey the file cap
      const claimed = new Set();
      for (const sd of skillDirs) for (const f of walkFiles(sd.dir)) claimed.add(join(sd.dir, f.rel));
      for (const f of walkFiles(abs)) {
        if (claimed.has(f.abs)) continue;
        const maxBytes2 = maxBytes;
        if (f.size > maxBytes2) errors.push(`skills/${f.rel}: ${f.size} bytes exceeds the ${maxBytes2}-byte per-file cap`);
      }
    }
  }

  // index.json + catalogs (parsed up front)
  if (index) {
    errors.push(...validateIndex(index, sources.length ? sources : null));
    // path + digest must match the mirrored tree (live skills only)
    for (const s of index.skills.filter((x) => !x.removed)) {
      const abs = join(repoRoot, s.path);
      if (!existsSync(abs)) {
        errors.push(`index.json: ${s.id}: path ${s.path} does not exist`);
        continue;
      }
      const files = walkFiles(abs, { onSkip: () => {} }).map((f) => ({
        path: relative(abs, f.abs).split(sep).join("/"),
        content: readFileSync(f.abs),
      }));
      const digest = "sha256:" + dirDigest(files);
      if (digest !== s.digest) errors.push(`index.json: ${s.id}: digest mismatch (index ${s.digest} != tree ${digest})`);
      const bytes = files.reduce((n, f) => n + f.content.length, 0);
      if (bytes !== s.bytes) errors.push(`index.json: ${s.id}: bytes mismatch (${s.bytes} != ${bytes})`);
      const catPath = join(repoRoot, "catalog", `${s.id}.json`);
      if (!existsSync(catPath)) errors.push(`catalog: missing for ${s.id}`);
      else {
        try {
          const cat = JSON.parse(readFileSync(catPath, "utf8"));
          if (cat.digest !== s.digest) errors.push(`catalog: ${s.id}: digest mismatch with index.json`);
        } catch (e) {
          errors.push(`catalog: ${s.id}: unparseable (${e.message})`);
        }
      }
    }
  }

  // README generated tables must match the index
  const readmePath = join(repoRoot, "README.md");
  if (existsSync(readmePath) && existsSync(indexPath)) {
    try {
      const readme = readFileSync(readmePath, "utf8");
      const index = JSON.parse(readFileSync(indexPath, "utf8"));
      for (const marker of ["hub:navigator:start", "hub:navigator:end", "hub:collections:start", "hub:collections:end"]) {
        if (!readme.includes(`<!-- ${marker} -->`)) errors.push(`README.md: missing marker <!-- ${marker} -->`);
      }
      const navRows = (readme.match(/^\| \[.*?\]\(#.*?\) \|/gm) || []).length;
      if (navRows !== sources.length) errors.push(`README.md: Navigator has ${navRows} rows, expected ${sources.length} (sources)`);
      for (const s of sources) {
        const idx = index.skills.filter((x) => !x.removed && x.source.repo === s.repo);
        const section = readme.split(`<!-- hub:section:${s.id}:start -->`)[1]?.split(`<!-- hub:section:${s.id}:end -->`)[0];
        if (!section) {
          errors.push(`README.md: missing generated section for ${s.id}`);
          continue;
        }
        const rows = (section.match(/^\| \[/gm) || []).length;
        if (rows !== idx.length) errors.push(`README.md: ${s.id} section lists ${rows} skills, index has ${idx.length}`);
      }
    } catch (e) {
      errors.push(`README.md: validation failed (${e.message})`);
    }
  }

  // marketplace.json must exist and be derivable structure
  const mpPath = join(repoRoot, ".claude-plugin", "marketplace.json");
  if (existsSync(mpPath)) {
    try {
      const mp = JSON.parse(readFileSync(mpPath, "utf8"));
      if (mp.name !== "relativity-hub") errors.push("marketplace.json: name must be relativity-hub");
      if (!Array.isArray(mp.plugins) || !mp.plugins.length) errors.push("marketplace.json: plugins must be a non-empty array");
      for (const p of mp.plugins ?? []) {
        if (!p.name || !p.source) errors.push(`marketplace.json: plugin "${p.name}" needs name and source`);
        if (!Array.isArray(p.skills)) errors.push(`marketplace.json: plugin "${p.name}" needs a skills array`);
        for (const sk of p.skills ?? []) {
          if (!existsSync(join(repoRoot, sk, "SKILL.md"))) errors.push(`marketplace.json: plugin "${p.name}" lists missing skill ${sk}`);
        }
      }
    } catch (e) {
      errors.push(`marketplace.json: unparseable (${e.message})`);
    }
  }

  return { errors, warnings };
}

// ── CLI ──────────────────────────────────────────────────────────────────────

function main() {
  const argv = process.argv.slice(2);
  const only = argv.filter((a) => a.startsWith("--")).map((a) => a.slice(2));
  const wants = (name) => only.length === 0 || only.includes(name);
  const errors = [];
  const warnings = [];

  if (wants("sources")) {
    const { errors: e } = validateSources();
    errors.push(...e);
  }
  if (wants("skills") || wants("index") || wants("readme") || only.length === 0) {
    const r = validateTree();
    errors.push(...r.errors);
    warnings.push(...r.warnings);
  }

  for (const w of warnings) console.warn(`⚠ ${w}`);
  if (errors.length) {
    console.error(`\n✗ ${errors.length} violation${errors.length === 1 ? "" : "s"}:`);
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log(`✓ validation passed${warnings.length ? ` (${warnings.length} warning${warnings.length === 1 ? "" : "s"})` : ""}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main();
}
