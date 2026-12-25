import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const FILES = ["avocat.svg", "mayonnaise.svg", "nori.svg", "patate-douce.svg", "pate-a-pizza.svg"];
const VARIANTS = ["eggs-6.svg", "eggs-12.svg", "cola-zero-bottle.svg", "iced-tea-bottle.svg", "greek-yogurt-4pack.svg", "greek-yogurt-1kg.svg"];
const BASE = "https://fixture.invalid/cookilist/";
const route = (file) => `./assets/icons/${file}`;
const key = (request) => new URL(typeof request === "string" ? request : request.url, BASE).href;
const reply = (body, status = 200) => ({ body, status, clone() { return reply(body, status); } });

// Deterministic service-worker test double, exercising the real worker JS.
// This is not a browser lifecycle test; the Python Playwright fixture remains
// responsible for that. No network or localStorage is used.
test("asset-only worker update precaches the 5 approved files with the same catalog token", async () => {
  const source = await readFile(join(ROOT, "sw.js"), "utf8");
  const snapshot = await readFile(join(ROOT, "data/cookigram-catalog.json"));
  const token = JSON.parse(snapshot).meta.source.ref.slice(0, 7);
  assert.match(source, new RegExp(`const CATALOG_REF7 = "${token}";`));
  let oldSource = source;
  for (const file of FILES) {
    const line = `  "${route(file)}",\n`;
    assert.equal(oldSource.split(line).length, 2);
    oldSource = oldSource.replace(line, "");
  }
  assert.notEqual(oldSource, source);
  assert.match(oldSource, new RegExp(`const CATALOG_REF7 = "${token}";`));

  let online = true;
  let newAssetsAvailable = false;
  let listeners = new Map();
  const buckets = new Map();
  const warnings = [];
  const prefix = new URL(BASE).pathname;
  const fetcher = async (request) => {
    if (!online) throw new Error("offline fixture");
    const path = new URL(key(request)).pathname;
    assert.ok(path.startsWith(prefix), "unexpected network URL");
    const relative = path.slice(prefix.length) || "index.html";
    if (!newAssetsAvailable && FILES.some((file) => relative === `assets/icons/${file}`)) {
      return reply(Buffer.from("not found"), 404);
    }
    const local = join(ROOT, relative);
    const info = await stat(local);
    assert.ok(info.isFile());
    return reply(await readFile(local));
  };
  const makeCache = () => {
    const values = new Map();
    return {
      async add(request) {
        const response = await fetcher(request);
        if (response.status !== 200) throw new Error("not 200");
        values.set(key(request), response);
      },
      async put(request, response) { values.set(key(request), response); },
      async match(request) { return values.get(key(request)); },
    };
  };
  const caches = {
    async open(name) {
      if (!buckets.has(name)) buckets.set(name, makeCache());
      return buckets.get(name);
    },
    async keys() { return [...buckets.keys()]; },
    async delete(name) { return buckets.delete(name); },
    async match(request) {
      for (const bucket of buckets.values()) {
        const hit = await bucket.match(request);
        if (hit) return hit;
      }
      return undefined;
    },
  };
  const loadWorker = (js) => {
    listeners = new Map();
    vm.runInNewContext(js, {
      URL, Promise, caches, fetch: fetcher,
      console: { warn: (...args) => warnings.push(args) },
      self: {
        addEventListener: (name, callback) => listeners.set(name, callback),
        skipWaiting: () => {},
        clients: { claim: () => {} },
        location: { origin: new URL(BASE).origin },
      },
    });
  };
  const lifecycle = async (name) => {
    let waited;
    listeners.get(name)({ waitUntil: (promise) => { waited = promise; } });
    assert.ok(waited);
    await waited;
  };
  const request = async (relative) => {
    let responded;
    listeners.get("fetch")({
      request: { url: key(relative), method: "GET", mode: "same-origin" },
      respondWith: (promise) => { responded = promise; },
    });
    assert.ok(responded);
    return responded;
  };

  await caches.open("cookigram-unrelated");
  loadWorker(oldSource);
  await lifecycle("install");
  await lifecycle("activate");
  const name = `shopping-list-${token}`;
  const prior = buckets.get(name);
  assert.ok(prior);
  for (const file of FILES) {
    assert.equal((await request(route(file))).status, 404);
    assert.equal(await prior.match(route(file)), undefined);
  }

  newAssetsAvailable = true;
  loadWorker(source);
  await lifecycle("install");
  await lifecycle("activate");
  assert.equal(buckets.get(name), prior, "asset-only update uses the same catalog cache token");
  assert.ok(buckets.has("cookigram-unrelated"));
  assert.equal(warnings.length, 0, "all app-shell and icon precache routes are locally available");

  online = false;
  for (const file of [...FILES, ...VARIANTS]) {
    const bytes = await readFile(join(ROOT, "assets", "icons", file));
    assert.deepEqual((await request(route(file))).body, bytes, `${file} available offline`);
  }
  assert.deepEqual((await request("./data/cookigram-catalog.json")).body, snapshot);
  assert.ok((await request("./index.html")).body.length > 0);
});
