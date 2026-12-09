import { opendir, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

export const localLibrarySchema = z.object({
  title: z.string().trim().min(1).max(200),
  kind: z.enum(["movie", "show"]),
  season: z.number().int().min(0).nullable(),
});

const VIDEO_EXTENSIONS = new Set([".mkv", ".mp4", ".avi", ".mov", ".m4v", ".webm", ".ts", ".m2ts"]);
const MAX_ENTRIES = 10000;
const MAX_RESULTS = 20;
const SCAN_TIMEOUT_MS = 10000;

function normalizeName(value) {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function identifyEpisode(relativePath) {
  const text = normalizeName(relativePath);
  const episode = text.match(/\bs(\d{1,2})\s*e(\d{1,3})\b/) || text.match(/\b(\d{1,2})x(\d{1,3})\b/);
  const season = episode || text.match(/\b(?:s|season|stagione)\s*(\d{1,2})\b/);
  return {
    season: season ? Number(season[1]) : null,
    episode: episode ? Number(episode[2]) : null,
  };
}

export function createLocalLibraryChecker(config, log) {
  return async function checkLocalLibrary(input) {
    const query = localLibrarySchema.parse(input);
    if (query.kind === "movie" && query.season !== null) {
      throw new Error("Una stagione e' applicabile solo alle serie.");
    }
    const root = query.kind === "movie" ? config.moviesPath : config.tvPath;
    const title = normalizeName(query.title);
    if (!title) {
      throw new Error("Il titolo deve contenere lettere o numeri.");
    }
    const matches = [];
    const episodes = new Set();
    let entriesScanned = 0;
    let matchCount = 0;
    let skippedLinks = 0;
    let limitReached = false;
    const deadline = Date.now() + SCAN_TIMEOUT_MS;

    async function scan(directory) {
      const entries = await opendir(directory);
      for await (const entry of entries) {
        if (entriesScanned >= MAX_ENTRIES || Date.now() >= deadline) {
          limitReached = true;
          return;
        }
        entriesScanned += 1;
        if (entry.isSymbolicLink()) {
          skippedLinks += 1;
          continue;
        }
        const filePath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          await scan(filePath);
          if (limitReached) return;
          continue;
        }
        if (!entry.isFile() || !VIDEO_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
          continue;
        }
        const relativePath = path.relative(root, filePath);
        if (!` ${normalizeName(relativePath)} `.includes(` ${title} `)) {
          continue;
        }
        const identified = identifyEpisode(relativePath);
        if (query.season !== null && identified.season !== query.season) {
          continue;
        }
        const metadata = await stat(filePath);
        if (metadata.size === 0) continue;
        matchCount += 1;
        if (identified.episode !== null) episodes.add(identified.episode);
        if (matches.length < MAX_RESULTS) {
          matches.push({ relativePath, sizeBytes: metadata.size, ...identified });
        }
      }
    }

    try {
      await scan(root);
    } catch (error) {
      log("warn", "library.scan.failed", { kind: query.kind, code: error.code, message: error.message });
      return {
        status: "unavailable",
        reason: "Impossibile leggere la libreria: controlla cartelle, permessi e montaggi Docker.",
        matches: [],
      };
    }

    const incomplete = limitReached || skippedLinks > 0;
    log("info", "library.scan.complete", { kind: query.kind, entriesScanned, matchCount, incomplete });
    return {
      status: incomplete ? "incomplete" : matchCount ? "possible_matches" : "no_matches",
      matchCount,
      matches,
      resultsTruncated: matchCount > matches.length,
      episodesFound: [...episodes].sort((a, b) => a - b),
      seasonComplete: null,
      downloadComplete: null,
      reason: "Corrispondenza basata sui nomi dei file e delle cartelle; identita' e completamento non verificati.",
    };
  };
}

export function formatLocalLibraryResult({ query, result }) {
  const heading = `Libreria locale: ${query.title}${query.season !== null ? ` | stagione ${query.season}` : ""}`;
  if (result.status === "unavailable") {
    return `${heading}\n${result.reason}`;
  }
  const lines = [heading];
  if (result.status === "incomplete") {
    lines.push("Verifica parziale: limite di scansione raggiunto o collegamenti simbolici esclusi.");
  }
  lines.push(result.matchCount
    ? `${result.matchCount} possibili corrispondenze:`
    : "Nessuna corrispondenza nei nomi dei file video esaminati.");
  lines.push(...result.matches.map((match) => `- ${match.relativePath}`));
  if (result.resultsTruncated) lines.push("Elenco abbreviato ai primi 20 file.");
  lines.push("I nomi non confermano l'identita' del contenuto o il completamento del download.");
  if (query.kind === "show") {
    lines.push("La completezza della stagione non e' verificata.");
  }
  return lines.join("\n");
}
