import { randomUUID } from "node:crypto";
import { createAiSearchAgent } from "./ai-search.js";

function torrentHash(source) {
  const url = new URL(source);
  if (url.protocol !== "magnet:") return null;
  const hash = url.searchParams.getAll("xt").find((value) => /^urn:btih:/i.test(value))?.slice(9);
  if (/^[a-f0-9]{40}$/i.test(hash || "")) return hash.toLowerCase();
  if (!/^[a-z2-7]{32}$/i.test(hash || "")) {
    throw new Error("Il magnet del risultato non contiene un hash BitTorrent valido.");
  }
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...hash.toUpperCase()].map((character) => alphabet.indexOf(character).toString(2).padStart(5, "0")).join("");
  return Array.from({ length: 20 }, (_, index) =>
    Number.parseInt(bits.slice(index * 8, index * 8 + 8), 2).toString(16).padStart(2, "0")).join("");
}

function describeResult(result) {
  return [
    String(result.displayTitle || result.title || "Titolo non disponibile").slice(0, 300),
    ...[result.season !== null && result.season !== undefined ? `Stagione: ${result.season}` : "",
      result.episode !== null && result.episode !== undefined ? `Episodio: ${result.episode}` : ""].filter(Boolean),
    `Qualita': ${result.quality || "non indicata"} | Lingua: ${result.lang || "non indicata"}`,
    `Peso: ${result.sizeGb || "non indicato"} | Seeders: ${result.seeders ?? "non indicati"}`,
  ].join("\n");
}

export function createAiDownloadController(config, dependencies, model) {
  const { searchCatalog, checkLocalLibrary, qbitClient, sendMessage, isAllowed, log } = dependencies;
  const sessions = new Map();

  return async function handleAiDownload(msg, text) {
    const chatId = msg.chat.id;
    const owner = `${chatId}:${msg.from?.id || chatId}`;
    const commandToken = text.split(/\s+/, 1)[0];
    const command = commandToken.toLowerCase().split("@")[0];
    const now = Date.now();
    const expired = sessions.has(owner) && sessions.get(owner).expiresAt <= now;
    for (const [key, value] of sessions) {
      if (value.expiresAt <= now) sessions.delete(key);
    }
    if (command === "/stopdownloadai") {
      sessions.delete(owner);
      await sendMessage(chatId, "Download AI annullato. Nessun nuovo download avviato.", msg.message_id);
      return true;
    }
    if (expired && !text.startsWith("/")) {
      await sendMessage(chatId, "Sessione download scaduta. Ricomincia con /downloadai.", msg.message_id);
      return true;
    }
    let session = sessions.get(owner);
    if (command !== "/downloadai" && text.startsWith("/")) {
      sessions.delete(owner);
      return false;
    }
    if (!session && command !== "/downloadai") return false;
    if (!isAllowed(msg)) {
      sessions.delete(owner);
      await sendMessage(chatId, "Download AI non autorizzato. Configura un'allowlist Telegram e verifica i permessi.", msg.message_id);
      return true;
    }
    if (command === "/downloadai") {
      if (sessions.size >= config.actionMaxItems) sessions.delete(sessions.keys().next().value);
      session = { history: [], candidates: new Map(), pending: null, expiresAt: now + config.actionTtlMs };
      sessions.set(owner, session);
      text = text.slice(commandToken.length).trim();
      if (!text) {
        await sendMessage(chatId, "Cosa vuoi scaricare? Indica titolo e preferenze. Uso legale; /stopdownloadai per annullare.", msg.message_id);
        return true;
      }
    }

    try {
      if (session.pending && text.toLowerCase() === `confermo ${session.pending.token}`) {
        const pending = session.pending;
        if (pending.expiresAt <= Date.now()) {
          session.pending = null;
          await sendMessage(chatId, "Proposta scaduta: chiedi una nuova ricerca.", msg.message_id);
          return true;
        }
        // Consume before I/O: a duplicate confirmation must not repeat a write.
        sessions.delete(owner);
        const torrents = await qbitClient.listTorrents();
        if (!Array.isArray(torrents)) throw new Error("Elenco torrent non valido.");
        const hash = torrentHash(pending.result.magnet);
        if (hash && torrents.some((torrent) => String(torrent.hash).toLowerCase() === hash)) {
          await sendMessage(chatId, "Questo torrent e' gia' in qBittorrent. Usa /status per verificarlo.", msg.message_id);
          return true;
        }
        const category = pending.filters.kind === "movie" ? "Film" : "SerieTv";
        const savePath = pending.filters.kind === "movie" ? config.moviesPath : config.tvPath;
        await qbitClient.ensureCategory(category, savePath);
        const result = await qbitClient.addTorrent({ source: pending.result.magnet, category, savePath });
        log("info", "download.ai.added", { category, alreadyPresent: result.alreadyPresent });
        await sendMessage(chatId,
          `${result.alreadyPresent ? "Torrent gia' presente" : "Download aggiunto a qBittorrent"}:\n${describeResult(pending.result)}\nUsa /status per seguire il download.`,
          msg.message_id);
        return true;
      }
      if (/^confermo(?:\s|$)/i.test(text)) {
        await sendMessage(chatId, "Conferma non valida. Copia il codice dell'ultima proposta, oppure usa /stopdownloadai.", msg.message_id);
        return true;
      }
      session.pending = null;
      session.expiresAt = now + config.actionTtlMs;
      session.history.push({ role: "user", content: text.slice(0, 2000) });
      session.history = session.history.slice(-12);
      const options = {
        candidateContext() {
          return JSON.stringify([...session.candidates.entries()]
            .filter(([, candidate]) => candidate.expiresAt > Date.now())
            .map(([resultId, candidate]) => ({
              resultId,
              filters: candidate.filters,
              description: describeResult(candidate.result),
            })));
        },
        registerResult(filters, result) {
          const id = randomUUID();
          for (const [key, candidate] of session.candidates) {
            if (candidate.expiresAt <= Date.now()) session.candidates.delete(key);
          }
          if (session.candidates.size >= 50) session.candidates.delete(session.candidates.keys().next().value);
          session.candidates.set(id, { filters: { ...filters }, result: { ...result }, expiresAt: Date.now() + config.actionTtlMs });
          return id;
        },
        prepareDownload(resultId) {
          const candidate = session.candidates.get(resultId);
          if (!candidate || candidate.expiresAt <= Date.now()) {
            throw new Error("Risultato sconosciuto o scaduto: serve una nuova ricerca.");
          }
          const url = new URL(candidate.result.magnet);
          if (!["magnet:", "http:", "https:"].includes(url.protocol) || url.username || url.password) {
            throw new Error("Sorgente del risultato non consentita.");
          }
          torrentHash(candidate.result.magnet);
          session.pending = { ...candidate, token: randomUUID().slice(0, 8) };
          return session.pending;
        },
      };
      const run = createAiSearchAgent(config, searchCatalog, checkLocalLibrary, model, options);
      const outcome = await run(session.history);
      let reply;
      if (outcome.proposal) {
        const local = outcome.library?.result;
        const warning = local
          ? local.matchCount ? "Sono presenti possibili corrispondenze locali; identita' e completamento non verificati.\n"
            : local.status === "unavailable" || local.status === "incomplete" ? "Verifica locale non completa: presenza sul PC non esclusa.\n" : ""
          : "Presenza sul PC non verificata.\n";
        reply = `${warning}Propongo:\n${describeResult(outcome.proposal.result)}\nDestinazione: ${outcome.proposal.filters.kind === "movie" ? "Film" : "SerieTv"}.\nPer avviare rispondi: confermo ${outcome.proposal.token}\nPer annullare: /stopdownloadai`;
      } else {
        reply = outcome.response || "Specifica titolo e preferenze di qualita', lingua e peso.";
        if (outcome.search) {
          reply += `\nOpzioni reali:\n${outcome.search.results.slice(0, 5).map(describeResult).join("\n\n") || "Nessun risultato."}`;
        }
      }
      const safeHistory = outcome.proposal
        ? `Proposta in attesa di conferma:\n${describeResult(outcome.proposal.result)}`
        : reply;
      session.history.push({ role: "assistant", content: safeHistory.slice(0, 6000) });
      await sendMessage(chatId, reply, msg.message_id);
    } catch (error) {
      session.pending = null;
      log("warn", "download.ai.failed", { name: error.name, message: error.message });
      await sendMessage(chatId,
        "Download AI non riuscito. Controlla /status prima di riprovare: un errore di rete puo' lasciare incerto l'esito dell'aggiunta. Verifica Gemini, API, libreria e qBittorrent.",
        msg.message_id);
    }
    return true;
  };
}
