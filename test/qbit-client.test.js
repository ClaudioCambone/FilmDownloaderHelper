import assert from "node:assert/strict";
import test from "node:test";
import { createQbitClient } from "../src/qbit-client.js";

function client() {
  return createQbitClient({ config: { qbitUrl: "http://localhost:8080" }, log: () => {} });
}

test("rejects qBittorrent HTTP 200 Fails responses instead of reporting success", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("Fails.", { status: 200 }));
  await assert.rejects(client().addTorrent({ source: "https://example.org/file.torrent", category: "Film", savePath: "movies" }),
    /did not confirm/);
});

test("accepts qBittorrent explicit successful addition", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("Ok.", { status: 200 }));
  assert.deepEqual(await client().addTorrent({ source: "https://example.org/file.torrent", category: "Film", savePath: "movies" }),
    { alreadyPresent: false });
});

test("rejects malformed torrent lists needed for duplicate detection", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ error: "invalid" }), { status: 200 }));
  await assert.rejects(client().listTorrents(), /invalid torrent list/);
});
