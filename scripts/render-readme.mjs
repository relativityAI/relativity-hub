#!/usr/bin/env node
/**
 * render-readme.mjs — regenerates every derived README block from index.json
 * (+ sources.json for upstream labels/stars), so the README can never drift
 * from reality. Hand-written sections outside the markers are preserved:
 *
 *   <!-- hub:navigator:start -->    … Navigator table (stars desc) … <!-- hub:navigator:end -->
 *   <!-- hub:collections:start -->  … one ### per source …        <!-- hub:collections:end -->
 *     (each source also wrapped in <!-- hub:section:<id>:start/end -->)
 *
 * Also refreshes the skills-count badge in place. Zero npm dependencies.
 *
 * Usage: node scripts/render-readme.mjs
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** GitHub-style heading anchor slug (keeps unicode letters, e.g. CJK). */
export function slugifyHeading(text) {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N} -]/gu, "")
    .trim()
    .replace(/\s+/g, "-");
}

/** Collapse a description into one table-safe line. */
function oneLine(desc, max = 140) {
  let s = String(desc || "")
    .replace(/\s*\n\s*/g, " ")
    .replace(/\|/g, "\\|")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length > max) {
    const cut = s.slice(0, max - 1);
    s = cut.slice(0, cut.lastIndexOf(" ") > 40 ? cut.lastIndexOf(" ") : max - 1) + "…";
  }
  return s;
}

function shortSha(sha) {
  return String(sha || "").slice(0, 7);
}

/** Replace the text between two markers (inclusive of the markers). */
function replaceBlock(text, startMarker, endMarker, body) {
  const start = text.indexOf(startMarker);
  const end = text.indexOf(endMarker);
  if (start < 0 || end < 0 || end < start) {
    throw new Error(`README.md: missing markers ${startMarker} / ${endMarker}`);
  }
  return text.slice(0, start) + startMarker + "\n" + body.trimEnd() + "\n" + endMarker + text.slice(end + endMarker.length);
}

/**
 * Regenerate the README from index.json. Returns { changed }.
 * Throws when markers are missing — never writes a half-rendered README.
 */
export function renderReadme(repoRoot = REPO_ROOT) {
  const readmePath = join(repoRoot, "README.md");
  if (!existsSync(readmePath)) throw new Error("README.md not found");
  const index = JSON.parse(readFileSync(join(repoRoot, "index.json"), "utf8"));
  const sourcesData = JSON.parse(readFileSync(join(repoRoot, "sources.json"), "utf8"));
  const sources = sourcesData.sources;
  const prev = readFileSync(readmePath, "utf8");

  const live = index.skills.filter((s) => !s.removed);
  const byRepo = (repo) => live.filter((s) => s.source.repo === repo);

  // ── Navigator: sources sorted by stars desc ────────────────────────────────
  const navRows = [...sources]
    .sort((a, b) => (b.stars || 0) - (a.stars || 0))
    .map((s) => {
      const count = byRepo(s.repo).length;
      const anchor = slugifyHeading(s.label);
      const owner = s.repo.split("/")[0];
      const name = s.repo.split("/")[1];
      return `| [${s.label}](#${anchor}) | ${count} | [${s.repo}](https://github.com/${s.repo}) | ![Stars](https://img.shields.io/github/stars/${owner}/${name}?style=social&logo=github) |`;
    })
    .join("\n");
  const navigator = [
    "| Collection | Skills | Upstream | ⭐ Stars |",
    "|---|---:|---|---|",
    navRows,
  ].join("\n");

  // ── Per-source sections ────────────────────────────────────────────────────
  const sections = sources.map((s) => {
    const skills = byRepo(s.repo).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const sample = skills[0];
    const license = sample ? sample.license : "—";
    const commit = sample ? sample.source.commit : "";
    const syncedAt = sample ? sample.source.syncedAt.slice(0, 10) : "—";
    const head = [
      `### ${s.label}`,
      "",
      `${oneLine(s.description, 400)} — [${s.repo}](https://github.com/${s.repo}) · ${license} · synced [\`${shortSha(commit)}\`](https://github.com/${s.repo}/commit/${commit}) on ${syncedAt}`,
      "",
      "| Skill | Path | Description |",
      "|---|---|---|",
      ...skills.map((sk) => `| [${sk.name}](${sk.path}/SKILL.md) | [${sk.path}](${sk.path}) | ${oneLine(sk.description)} |`),
    ].join("\n");
    return `<!-- hub:section:${s.id}:start -->\n${head}\n<!-- hub:section:${s.id}:end -->`;
  }).join("\n\n");

  let next = prev;
  next = replaceBlock(next, "<!-- hub:navigator:start -->", "<!-- hub:navigator:end -->", navigator);
  next = replaceBlock(next, "<!-- hub:collections:start -->", "<!-- hub:collections:end -->", sections);

  // skills-count badge (static shields endpoint, count refreshed here)
  next = next.replace(/img\.shields\.io\/badge\/skills-\d+-/g, `img.shields.io/badge/skills-${live.length}-`);

  const changed = next !== prev;
  if (changed) writeFileSync(readmePath, next);
  return { changed };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const { changed } = renderReadme();
    console.log(changed ? "✓ README regenerated" : "✓ README already up to date");
  } catch (e) {
    console.error(`✗ render-readme failed: ${e.message}`);
    process.exit(1);
  }
}
