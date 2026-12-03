#!/usr/bin/env node
/**
 * Assemble the static marketing site for GitHub Pages.
 *
 * The page only needs HTML/CSS/JS. The one build step pulls the release
 * manifest at build time (GitHub Release assets do not send CORS headers),
 * validates it, and writes it next to index.html. The browser then reads its
 * own origin's downloads.json and upgrades the stable download URLs with the
 * exact installer URLs and version.
 *
 * Usage: node scripts/build-site.mjs
 *   GROK_SITE_REPO=owner/name  overrides the default repository.
 */
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const siteDir = path.join(root, "site");
const outDir = path.join(root, "dist-site");
const repo = process.env.GROK_SITE_REPO || "BoringLink/grok-app";
const manifestUrl = `https://github.com/${repo}/releases/latest/download/downloads.json`;
// 官网的唯一地址；manifest 由发布脚本生成，旧版本可能带过时域名，这里统一改写。
const siteOrigin = "https://boringlink.github.io/grok-app/";

const REQUIRED_INSTALLERS = ["mac-x64", "windows-x64"];
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

function isReleaseUrl(value) {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.hostname === "github.com" &&
      url.pathname.startsWith(`/${repo}/releases/`)
    );
  } catch {
    return false;
  }
}

async function assertSiteInput(files) {
  for (const file of files) {
    try {
      await readFile(path.join(siteDir, file));
    } catch {
      throw new Error(`[site] Missing required file: ${file}`);
    }
  }
}

async function loadManifest() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch(manifestUrl, {
      redirect: "follow",
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const data = await response.json();
    if (data.schemaVersion !== 1) {
      throw new Error(`Unsupported downloads.json schemaVersion: ${data.schemaVersion}`);
    }
    if (!data.installers || typeof data.installers !== "object") {
      throw new Error("downloads.json is missing the installers map");
    }
    if (typeof data.version !== "string" || !VERSION_RE.test(data.version)) {
      throw new Error(`downloads.json has an invalid version: ${data.version}`);
    }
    for (const id of REQUIRED_INSTALLERS) {
      if (!data.installers[id]) {
        throw new Error(`downloads.json is missing installer: ${id}`);
      }
    }
    for (const [id, installer] of Object.entries(data.installers)) {
      if (!installer || typeof installer !== "object") {
        throw new Error(`downloads.json installer ${id} is not an object`);
      }
      if (!isReleaseUrl(installer.url)) {
        throw new Error(`downloads.json installer ${id} has an unexpected url`);
      }
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  await assertSiteInput(["index.html", "styles.css", "main.js", "i18n.js", "images/logo.png"]);

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  await cp(siteDir, outDir, { recursive: true });
  await writeFile(path.join(outDir, ".nojekyll"), "");

  let manifest = null;
  try {
    manifest = await loadManifest();
  } catch (error) {
    console.warn(`[site] Could not load ${manifestUrl}`);
    console.warn(`[site] ${error instanceof Error ? error.message : String(error)}`);
    console.warn("[site] Deploying with the static stable download URLs.");
  }

  if (manifest) {
    manifest.officialSite = siteOrigin;
    await writeFile(path.join(outDir, "downloads.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(`[site] Release manifest: ${manifest.tag} (${Object.keys(manifest.installers).length} installers)`);
  }

  console.log(`[site] Built ${path.relative(root, outDir)}/ from ${path.relative(root, siteDir)}/`);
}

main().catch((error) => {
  console.error("[site] Build failed:", error);
  process.exitCode = 1;
});
