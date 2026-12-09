import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createLocalLibraryChecker, formatLocalLibraryResult } from "../src/local-library.js";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "telegram-library-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("matches video names with punctuation but not partial downloads or title substrings", async (t) => {
  const root = await fixture(t);
  await writeFile(path.join(root, "Example.Movie.2024.1080p.mkv"), "video");
  await writeFile(path.join(root, "Example.Movie.2024.mp4.part"), "partial");
  await writeFile(path.join(root, "Example.Movieland.mkv"), "other video");
  await writeFile(path.join(root, "Example.Movie.srt"), "subtitle");
  const check = createLocalLibraryChecker({ moviesPath: root }, () => {});
  const query = { title: "Example Movie", kind: "movie", season: null };

  const result = await check(query);

  assert.equal(result.status, "possible_matches");
  assert.equal(result.matchCount, 1);
  assert.equal(result.matches[0].relativePath, "Example.Movie.2024.1080p.mkv");
  assert.equal(result.downloadComplete, null);
  assert.match(formatLocalLibraryResult({ query, result }), /non confermano/);
});

test("recognizes seasons from folders and episodes from filenames without claiming completeness", async (t) => {
  const root = await fixture(t);
  const folder = path.join(root, "Example Show", "Season 2");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "Example.Show.S02E03.mkv"), "video");
  await writeFile(path.join(folder, "Episode.04.mp4"), "video");
  await writeFile(path.join(folder, "Example.Show.S01E03.mkv"), "other season");
  const check = createLocalLibraryChecker({ tvPath: root }, () => {});

  const result = await check({ title: "Example Show", kind: "show", season: 2 });

  assert.equal(result.matchCount, 2);
  assert.deepEqual(result.episodesFound, [3]);
  assert.equal(result.seasonComplete, null);
});

test("missing library is unavailable and logged, not absent", async (t) => {
  const root = await fixture(t);
  const events = [];
  const check = createLocalLibraryChecker({ moviesPath: path.join(root, "missing") },
    (level, event) => events.push({ level, event }));
  const query = { title: "Example Movie", kind: "movie", season: null };

  const result = await check(query);

  assert.equal(result.status, "unavailable");
  assert.deepEqual(events, [{ level: "warn", event: "library.scan.failed" }]);
  assert.match(formatLocalLibraryResult({ query, result }), /Impossibile leggere/);
});

test("limits the returned file list while counting matches", async (t) => {
  const root = await fixture(t);
  for (let index = 0; index < 21; index += 1) {
    await writeFile(path.join(root, `Example.Movie.${index}.mkv`), "video");
  }
  const check = createLocalLibraryChecker({ moviesPath: root }, () => {});

  const result = await check({ title: "Example Movie", kind: "movie", season: null });

  assert.equal(result.matchCount, 21);
  assert.equal(result.matches.length, 20);
  assert.equal(result.resultsTruncated, true);
});

test("does not follow directory links and reports the scan as partial", async (t) => {
  const root = await fixture(t);
  const library = path.join(root, "library");
  const outside = path.join(root, "outside");
  await mkdir(library);
  await mkdir(outside);
  await writeFile(path.join(outside, "Example.Movie.mkv"), "video");
  await symlink(outside, path.join(library, "linked"), process.platform === "win32" ? "junction" : "dir");
  const check = createLocalLibraryChecker({ moviesPath: library }, () => {});

  const result = await check({ title: "Example Movie", kind: "movie", season: null });

  assert.equal(result.status, "incomplete");
  assert.equal(result.matchCount, 0);
});
