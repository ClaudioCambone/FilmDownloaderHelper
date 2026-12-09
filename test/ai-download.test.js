import assert from "node:assert/strict";
import test from "node:test";
import { AIMessage } from "@langchain/core/messages";
import { createAiDownloadController } from "../src/ai-download.js";

const filters = { title: "Example Movie", kind: "movie", quality: "1080p", lang: "it", season: null, episode: null };
const source = `magnet:?xt=urn:btih:${"a".repeat(40)}`;
const config = { geminiApiKey: "test", geminiTimeoutMs: 1000, actionTtlMs: 60000, actionMaxItems: 100, moviesPath: "movies", tvPath: "tv" };
const message = { chat: { id: 100 }, from: { id: 11 }, message_id: 1 };

function call(name, args, id = "call") {
  return new AIMessage({ content: "", tool_calls: [{ name, args, id, type: "tool_call" }] });
}

function setup(responses, overrides = {}) {
  const sent = [];
  const additions = [];
  const categories = [];
  let modelCalls = 0;
  const model = {
    bindTools(tools) {
      assert.deepEqual(tools.map((item) => item.name), ["search_catalog", "check_local_library", "start_download"]);
      return {
        async invoke(messages) {
          const response = responses[modelCalls++];
          assert.ok(response, "Unexpected model invocation");
          return typeof response === "function" ? response(messages) : response;
        },
      };
    },
  };
  const dependencies = {
    searchCatalog: async () => [{
      title: "Example Movie", quality: "1080p", lang: "it", sizeGb: "3 GB", seeders: 80, magnet: source,
    }],
    checkLocalLibrary: async () => ({ status: "no_matches", matchCount: 0, matches: [] }),
    qbitClient: {
      listTorrents: async () => [],
      ensureCategory: async (...args) => categories.push(args),
      addTorrent: async (args) => {
        additions.push(args);
        return { alreadyPresent: false };
      },
    },
    sendMessage: async (chatId, text) => sent.push(text),
    isAllowed: (msg) => msg.from.id === 11,
    log: () => {},
    ...overrides,
  };
  return {
    handle: createAiDownloadController(config, dependencies, model),
    sent, additions, categories,
    confirmation: () => sent.findLast((text) => /Per avviare rispondi:/.test(text)).match(/confermo [a-f0-9]{8}/)[0],
  };
}

function propose(messages) {
  const result = JSON.parse(messages.at(-1).content).results[0];
  assert.doesNotMatch(messages.at(-1).content, /magnet/);
  return call("start_download", { resultId: result.resultId });
}

test("requires exact user confirmation then adds the selected real torrent once", async () => {
  const fixture = setup([call("search_catalog", filters), propose]);
  await fixture.handle(message, "/downloadai Example Movie in italiano 1080p");
  assert.equal(fixture.additions.length, 0);
  assert.match(fixture.sent.at(-1), /3 GB.*80/);
  assert.doesNotMatch(fixture.sent.at(-1), /magnet|locandina/);

  await fixture.handle(message, "confermo sbagliato");
  assert.equal(fixture.additions.length, 0);
  const confirmation = fixture.confirmation();
  await fixture.handle(message, confirmation);
  await fixture.handle(message, confirmation);

  assert.deepEqual(fixture.additions, [{ source, category: "Film", savePath: "movies" }]);
  assert.deepEqual(fixture.categories, [["Film", "movies"]]);
  assert.match(fixture.sent.at(-1), /aggiunto a qBittorrent/);
});

test("keeps result IDs across preference clarification turns without exposing sources to the model", async () => {
  let resultId;
  const fixture = setup([
    call("search_catalog", filters),
    (messages) => {
      resultId = JSON.parse(messages.at(-1).content).results[0].resultId;
      return new AIMessage({ content: "Preferisci leggerezza o qualita'?" });
    },
    (messages) => {
      assert.ok(messages.some((item) => Array.isArray(item) && item[1].includes(resultId)));
      assert.doesNotMatch(JSON.stringify(messages), /magnet:\?/);
      return call("start_download", { resultId });
    },
  ]);
  await fixture.handle(message, "/downloadai Example Movie");
  assert.match(fixture.sent.at(-1), /Preferisci leggerezza/);
  await fixture.handle(message, "Preferisco leggerezza");
  assert.equal(fixture.additions.length, 0);
  await fixture.handle(message, fixture.confirmation());
  assert.equal(fixture.additions.length, 1);
});

test("rejects invented result IDs without writes", async () => {
  const fixture = setup([call("start_download", { resultId: "invented" })]);
  await fixture.handle(message, "/downloadai Example Movie");
  assert.equal(fixture.additions.length, 0);
  assert.match(fixture.sent.at(-1), /non riuscito/);
});

test("does not permit another user or revoked permissions to confirm a proposal", async () => {
  let allowed = true;
  const fixture = setup([call("search_catalog", filters), propose],
    { isAllowed: (msg) => allowed && msg.from.id === 11 });
  await fixture.handle(message, "/downloadai Example Movie");
  const confirmation = fixture.confirmation();
  await fixture.handle({ ...message, from: { id: 12 } }, confirmation);
  assert.equal(fixture.additions.length, 0);
  allowed = false;
  await fixture.handle(message, confirmation);
  assert.match(fixture.sent.at(-1), /non autorizzato/);
  assert.equal(fixture.additions.length, 0);
});

test("expiry and cancellation invalidate confirmations", async (t) => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const fixture = setup([call("search_catalog", filters), propose]);
  await fixture.handle(message, "/downloadai Example Movie");
  const confirmation = fixture.confirmation();
  now += config.actionTtlMs + 1;
  await fixture.handle(message, confirmation);
  assert.match(fixture.sent.at(-1), /scaduta/);
  assert.equal(fixture.additions.length, 0);

  const cancelled = setup([call("search_catalog", filters), propose]);
  await cancelled.handle(message, "/downloadai Example Movie");
  const oldConfirmation = cancelled.confirmation();
  await cancelled.handle(message, "/stopdownloadai");
  await cancelled.handle(message, oldConfirmation);
  assert.equal(cancelled.additions.length, 0);
});

test("changing preferences invalidates the previous proposal", async () => {
  const fixture = setup([call("search_catalog", filters), propose, new AIMessage({ content: "Che peso massimo?" })]);
  await fixture.handle(message, "/downloadai Example Movie");
  const oldConfirmation = fixture.confirmation();
  await fixture.handle(message, "Voglio una versione piu' leggera");
  await fixture.handle(message, oldConfirmation);
  assert.equal(fixture.additions.length, 0);
  assert.match(fixture.sent.at(-1), /Conferma non valida/);
});

test("does not add torrents already known by qBittorrent hash", async () => {
  let writes = 0;
  const fixture = setup([call("search_catalog", filters), propose], {
    qbitClient: {
      listTorrents: async () => [{ hash: "a".repeat(40) }],
      ensureCategory: async () => { writes += 1; },
      addTorrent: async () => { writes += 1; },
    },
  });
  await fixture.handle(message, "/downloadai Example Movie");
  await fixture.handle(message, fixture.confirmation());
  assert.equal(writes, 0);
  assert.match(fixture.sent.at(-1), /gia' in qBittorrent/);
});

test("a failed addition is not reported as success and cannot be retried by duplicate confirmation", async () => {
  let attempts = 0;
  const fixture = setup([call("search_catalog", filters), propose], {
    qbitClient: {
      listTorrents: async () => [],
      ensureCategory: async () => {},
      addTorrent: async () => { attempts += 1; throw new Error("Network failure"); },
    },
  });
  await fixture.handle(message, "/downloadai Example Movie");
  const confirmation = fixture.confirmation();
  await fixture.handle(message, confirmation);
  await fixture.handle(message, confirmation);
  assert.equal(attempts, 1);
  assert.match(fixture.sent.at(-1), /incerto l'esito/);
});
