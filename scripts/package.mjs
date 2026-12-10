#!/usr/bin/env node
/**
 * package.mjs — one .tar.gz per live skill (skill dir + its source's closure
 * files, at mirror-relative paths) plus SHA256SUMS, staged for the sync
 * workflow's GitHub Release. Tarballs NEVER enter git history.
 *
 * Zero npm dependencies (node:crypto + the tar CLI already on runners).
 *
 * Usage: node scripts/package.mjs [--out <dir>]   (default: .release-staging)
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, readdirSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function main() {
  const argv = process.argv.slice(2);
  const outIdx = argv.indexOf("--out");
  const outDir = resolve(REPO_ROOT, outIdx >= 0 ? argv[outIdx + 1] : ".release-staging");

  const index = JSON.parse(readFileSync(join(REPO_ROOT, "index.json"), "utf8"));
  const live = index.skills.filter((s) => !s.removed);
  if (!live.length) {
    console.error("✗ index.json has no live skills — run sync first");
    process.exit(1);
  }

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const sums = [];
  for (const skill of live) {
    const mirrorRootRel = skill.path.split("/").slice(0, 3).join("/"); // skills/<owner>/<repo>
    const relInMirror = skill.path.slice(mirrorRootRel.length + 1);
    const safe = `${mirrorRootRel.replace(/\//g, "__")}__${skill.name}.tar.gz`;
    const out = join(outDir, safe);

    const args = ["czf", out, "-C", join(REPO_ROOT, mirrorRootRel), relInMirror];
    for (const extra of skill.closure || []) {
      const extraAbs = join(REPO_ROOT, mirrorRootRel, extra);
      if (existsSync(extraAbs)) args.push("-C", join(REPO_ROOT, mirrorRootRel), extra);
    }
    try {
      execFileSync("tar", args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      console.error(`✗ tar failed for ${skill.id}: ${(e.stderr || e.message).toString().trim()}`);
      process.exit(1);
    }
    const buf = readFileSync(out);
    sums.push(`${createHash("sha256").update(buf).digest("hex")}  ${safe}`);
    console.log(`  packed ${skill.id} (${(buf.length / 1024).toFixed(0)} KB)`);
  }

  writeFileSync(join(outDir, "SHA256SUMS"), sums.join("\n") + "\n");
  const files = readdirSync(outDir).length;
  console.log(`✓ ${live.length} skill tarballs + SHA256SUMS in ${outDir} (${files} files)`);
}

main();
