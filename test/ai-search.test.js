import assert from "node:assert/strict";
import test from "node:test";
import { AIMessage } from "@langchain/core/messages";
import { createAiSearchAgent } from "../src/ai-search.js";

const config = {
  geminiApiKey: "test-key",
  geminiSearchModel: "test-model",
  geminiModel: "test-model",
  geminiTimeoutMs: 1000,
};

test("the agent calls only catalog search and returns its real results", async () => {
  const filters = {
    title: "Inception",
    kind: "movie",
    quality: "2160p",
    lang: "it",
    season: null,
    episode: null,
  };
  let searchCalls = 0;
  let toolOutput;
  let modelCalls = 0;
  const model = {
    bindTools(tools) {
      assert.equal(tools.length, 2);
      assert.equal(tools[0].name, "search_catalog");
      assert.equal(tools[1].name, "check_local_library");
      return {
        async invoke(messages) {
          modelCalls += 1;
          if (modelCalls === 1) {
            return new AIMessage({
              content: "",
              tool_calls: [{ name: "search_catalog", args: filters, id: "call-1", type: "tool_call" }],
            });
          }
          toolOutput = messages.at(-1).content;
          return new AIMessage({ content: "Ho trovato un risultato compatibile." });
        },
      };
    },
  };
  const agent = createAiSearchAgent(config, async (requestedFilters) => {
    searchCalls += 1;
    assert.deepEqual(requestedFilters, filters);
    return [{
      title: "Inception",
      displayTitle: "Inception",
      quality: "2160p",
      lang: "it",
      sizeGb: "12 GB",
      seeders: 42,
      magnet: "magnet:?xt=private-result",
    }];
  }, async () => { throw new Error("Local check not requested by mock"); }, model);

  const result = await agent([{ role: "user", content: "Cerca Inception in 4K in italiano" }]);

  assert.equal(searchCalls, 1);
  assert.equal(result.search.results.length, 1);
  assert.equal(result.search.filters.title, "Inception");
  assert.equal(result.response, "Ho trovato un risultato compatibile.");
  assert.doesNotMatch(toolOutput, /magnet|private-result/i);
});

test("the agent can ask for clarification without searching", async () => {
  let searchCalls = 0;
  const model = {
    bindTools() {
      return {
        async invoke() {
          return new AIMessage({ content: "Quale titolo stai cercando?" });
        },
      };
    },
  };
  const agent = createAiSearchAgent(config, async () => {
    searchCalls += 1;
    return [];
  }, async () => { throw new Error("Local check not requested by mock"); }, model);

  const result = await agent([{ role: "user", content: "Cerca quel film con l'attore famoso" }]);

  assert.equal(searchCalls, 0);
  assert.equal(result.search, null);
  assert.equal(result.response, "Quale titolo stai cercando?");
});

test("the agent can check the local library without searching and does not send paths to Gemini", async () => {
  const query = { title: "Example Show", kind: "show", season: 2 };
  const localResult = {
    status: "possible_matches",
    matchCount: 1,
    matches: [{ relativePath: "private-folder\\Example.Show.S02E03.mkv" }],
    seasonComplete: null,
    downloadComplete: null,
  };
  let modelCalls = 0;
  const model = {
    bindTools() {
      return {
        async invoke(messages) {
          modelCalls += 1;
          if (modelCalls === 1) {
            return new AIMessage({
              content: "",
              tool_calls: [{ name: "check_local_library", args: query, id: "local-1", type: "tool_call" }],
            });
          }
          const summary = JSON.parse(messages.at(-1).content);
          assert.equal(summary.matchCount, 1);
          assert.equal(summary.seasonComplete, null);
          assert.doesNotMatch(messages.at(-1).content, /private-folder|relativePath/);
          return new AIMessage({ content: "Ho trovato una possibile corrispondenza." });
        },
      };
    },
  };
  const agent = createAiSearchAgent(config,
    async () => { throw new Error("Catalog search must not be called"); },
    async (input) => {
      assert.deepEqual(input, query);
      return localResult;
    }, model);

  const outcome = await agent([{ role: "user", content: "Ho gia' Example Show stagione 2 sul PC?" }]);

  assert.equal(outcome.search, null);
  assert.deepEqual(outcome.library, { query, result: localResult });
});

test("rejects tools not on the allowlist without executing them", async () => {
  const model = {
    bindTools() {
      return {
        async invoke() {
          return new AIMessage({
            content: "",
            tool_calls: [{ name: "delete_file", args: {}, id: "bad-1", type: "tool_call" }],
          });
        },
      };
    },
  };
  const agent = createAiSearchAgent(config,
    async () => { throw new Error("Must not run"); },
    async () => { throw new Error("Must not run"); }, model);

  await assert.rejects(agent([{ role: "user", content: "Cancella un file" }]), /non consentita/);
});

test("limits local checks to two calls per request", async () => {
  let checks = 0;
  const model = {
    bindTools() {
      return {
        async invoke() {
          return new AIMessage({
            content: "",
            tool_calls: [{
              name: "check_local_library",
              args: { title: "Example Movie", kind: "movie", season: null },
              id: `local-${checks}`,
              type: "tool_call",
            }],
          });
        },
      };
    },
  };
  const agent = createAiSearchAgent(config,
    async () => { throw new Error("Must not search"); },
    async () => {
      checks += 1;
      return { status: "no_matches", matchCount: 0, matches: [] };
    }, model);

  await assert.rejects(agent([{ role: "user", content: "Ho gia' Example Movie?" }]), /Limite di verifiche locali/);
  assert.equal(checks, 2);
});
