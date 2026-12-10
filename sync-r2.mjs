#!/usr/bin/env node
/**
 * Syncs all album folders, image filenames, and per-album soundtracks from the
 * Cloudflare R2 bucket (`travel-map-photos`) into `index.html`.
 *
 * Usage:
 *   node sync-r2.mjs
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const BUCKET_NAME = "travel-map-photos";
const IMAGE_EXTENSIONS = /\.(jpe?g|png|webp|gif|avif)$/i;
const AUDIO_EXTENSIONS = /\.(mp3|m4a|ogg|wav|aac)$/i;
const START_MARKER = "// <TRIP_REGISTRY_START>";
const END_MARKER = "// <TRIP_REGISTRY_END>";

const __dirname = dirname(fileURLToPath(import.meta.url));
const indexPath = join(__dirname, "index.html");

function resolveCfBin() {
  const userBin = join(homedir(), ".npm-global", "bin", "cf");
  if (existsSync(userBin)) return userBin;
  return "cf";
}

function naturalCompare(a, b) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

function listAllBucketObjects(cfBin) {
  const allObjects = [];
  let startAfter = null;

  while (true) {
    const args = [
      "r2",
      "buckets",
      "objects",
      "list",
      "--bucket-name",
      BUCKET_NAME,
      "--per-page",
      "1000",
      "--quiet",
    ];
    if (startAfter) {
      args.push("--start-after", startAfter);
    }

    const stdout = execFileSync(cfBin, args, {
      encoding: "utf8",
      maxBuffer: 50 * 1024 * 1024,
    });

    const page = JSON.parse(stdout);
    if (!Array.isArray(page) || page.length === 0) break;

    allObjects.push(...page);
    if (page.length < 1000) break;
    startAfter = page[page.length - 1].key;
  }

  return allObjects;
}

function indentBlock(prefix, obj) {
  return JSON.stringify(obj, null, 2)
    .split("\n")
    .map((line, i) => (i === 0 ? `    ${prefix}${line}` : `    ${line}`))
    .join("\n");
}

function main() {
  const cfBin = resolveCfBin();
  console.log(`Fetching albums and soundtracks from R2 bucket "${BUCKET_NAME}"...`);

  const objects = listAllBucketObjects(cfBin);
  const folders = new Map();
  const audioByFolder = new Map();

  for (const obj of objects) {
    const key = obj.key;
    if (!key || key.endsWith("/") || !key.includes("/")) continue;

    const slashIndex = key.indexOf("/");
    const folder = key.slice(0, slashIndex);
    const fileName = key.slice(slashIndex + 1);

    if (!fileName || fileName.includes("/")) continue;

    if (IMAGE_EXTENSIONS.test(fileName)) {
      if (!folders.has(folder)) folders.set(folder, []);
      folders.get(folder).push(fileName);
    } else if (AUDIO_EXTENSIONS.test(fileName)) {
      if (!audioByFolder.has(folder)) audioByFolder.set(folder, []);
      audioByFolder.get(folder).push({
        file: fileName,
        v: String(obj.etag || "").replace(/"/g, "").slice(0, 8) || "1",
      });
    }
  }

  const registry = {};
  const tripAudio = {};
  const sortedFolderNames = Array.from(folders.keys()).sort(naturalCompare);

  for (const folder of sortedFolderNames) {
    registry[folder] = folders.get(folder).sort(naturalCompare);

    const tracks = (audioByFolder.get(folder) || []).sort((a, b) => naturalCompare(a.file, b.file));
    if (tracks.length > 0) {
      // Prefer a file named soundtrack.* if present, otherwise first track
      const preferred = tracks.find((t) => /^soundtrack\./i.test(t.file)) || tracks[0];
      tripAudio[folder] = preferred;
    }
  }

  const html = readFileSync(indexPath, "utf8");
  const startIdx = html.indexOf(START_MARKER);
  const endIdx = html.indexOf(END_MARKER);

  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    throw new Error(
      `Could not find ${START_MARKER} ... ${END_MARKER} markers in index.html`
    );
  }

  const generatedBlock = [
    indentBlock("const tripRegistry = ", registry) + ";",
    indentBlock("const tripAudio = ", tripAudio) + ";",
  ].join("\n\n");

  const updatedHtml =
    html.slice(0, startIdx + START_MARKER.length) +
    "\n" +
    generatedBlock +
    "\n    " +
    html.slice(endIdx);

  writeFileSync(indexPath, updatedHtml, "utf8");

  console.log("Updated index.html with R2 albums:");
  for (const [album, files] of Object.entries(registry)) {
    const audioNote = tripAudio[album]
      ? ` | soundtrack: ${tripAudio[album].file} (v=${tripAudio[album].v})`
      : " | soundtrack: default";
    console.log(`  - ${album}: ${files.length} photos${audioNote}`);
  }
}

main();
