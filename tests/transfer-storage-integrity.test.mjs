import test from "node:test";
import assert from "node:assert/strict";
import { applyTransfer, undoTransfer, TRANSFER_LEDGER_KEY } from "../js/transfer.js";
import { STORE_KEYS, configureStore } from "../js/store.js";

const payload = (overrides = {}) => ({
  type: "cookigram.shopping-transfer", version: 1,
  transferId: "123e4567-e89b-42d3-a456-426614174000",
  createdAt: "2026-10-31T12:00:00Z",
  items: [{ name: "Ail", qty: "3 gousses", slug: "ail" }],
  ...overrides,
});
const row = { id: "existing", name: "Lait", qty: "1 l", slug: null,
  checked: false, addedAt: 1, provenance: { source: "custom" }, extension: { opaque: true } };
const opaque = { future: { data: true } };
const items = JSON.stringify([row]);
const priorId = "123e4567-e89b-42d3-a456-426614174001";
const prior = { [priorId]: { added: [], completedAt: 1, extension: { opaque: true } } };
const frequency = { ail: { name: "Ail", slug: "ail", count: 4, lastUsedAt: 10, extension: { opaque: true } } };
const memory = (seed = {}) => {
  const values = new Map(Object.entries(seed));
  const writes = [];
  return {
    values, writes,
    getItem: (key) => values.get(key) ?? null,
    setItem(key, value) { writes.push(key); values.set(key, String(value)); },
    removeItem(key) { writes.push(key); values.delete(key); },
  };
};
const unchangedRefusal = (db, run) => {
  const before = [...db.values];
  db.writes.length = 0;
  assert.throws(run, { code: "COOKILIST_UNCERTAIN_TRANSFER_STORAGE" });
  assert.deepEqual([...db.values], before);
  assert.deepEqual(db.writes, []);
};
const invalid = [
  ["malformed list", STORE_KEYS.items, '{"old": "keep", invalid'],
  ["unknown list shape", STORE_KEYS.items, '{"schema":2,"items":[]}'],
  ["mixed list", STORE_KEYS.items, JSON.stringify([row, opaque])],
  ["duplicate identities", STORE_KEYS.items, JSON.stringify([row, { ...row, name: "Other" }])],
  ["malformed ledger", TRANSFER_LEDGER_KEY, '{"old":true, invalid'],
  ["unknown ledger shape", TRANSFER_LEDGER_KEY, 'null'],
  ["invalid ledger record", TRANSFER_LEDGER_KEY, JSON.stringify({ [priorId]: { added: [{}], completedAt: 1 } })],
  ["malformed frequency", STORE_KEYS.frequency, '{"ail": {"count":3}, invalid'],
  ["unknown frequency shape", STORE_KEYS.frequency, '{"schema":2,"items":{}}'],
  ["invalid frequency record", STORE_KEYS.frequency, '{"ail":{"count":"4"}}'],
];
for (const [label, key, raw] of invalid) {
  test("confirm refuses " + label + " before any write", () => {
    const db = memory({ [STORE_KEYS.items]: items, [TRANSFER_LEDGER_KEY]: JSON.stringify(prior),
      [STORE_KEYS.frequency]: JSON.stringify(frequency), [key]: raw });
    configureStore({ storage: db });
    unchangedRefusal(db, () => applyTransfer(payload(), { storage: db }));
  });
}
for (const [label, key, raw] of invalid.filter(([, key]) => key !== STORE_KEYS.frequency)) {
  test("undo refuses " + label + " before any write", () => {
    const db = memory({ [STORE_KEYS.items]: items, [TRANSFER_LEDGER_KEY]: JSON.stringify(prior),
      [STORE_KEYS.frequency]: JSON.stringify(frequency) });
    configureStore({ storage: db });
    applyTransfer(payload(), { storage: db });
    const corruptRaw = label === "mixed list"
      ? JSON.stringify([...JSON.parse(db.getItem(STORE_KEYS.items)), opaque])
      : raw;
    db.setItem(key, corruptRaw);
    unchangedRefusal(db, () => undoTransfer(payload().transferId, { storage: db }));
  });
}
test("valid snapshots preserve extensions and old markers, replay noop, edited items survive undo", () => {
  const db = memory({ [STORE_KEYS.items]: items, [TRANSFER_LEDGER_KEY]: JSON.stringify(prior),
    [STORE_KEYS.frequency]: JSON.stringify(frequency), [STORE_KEYS.favorites]: "[]",
    "shopping-list:items:v2": '{"opaque":true}' });
  configureStore({ storage: db });
  // Original name+quantity duplicate policy; no change to M62.
  const transfer = payload({ items: [{ name: "Lait", qty: "1 l" },
    { name: "Ail", qty: "3 gousses", slug: "ail" },
    { name: "Farine", qty: "500 g" }] });
  const result = applyTransfer(transfer, { storage: db });
  assert.equal(result.added.length, 2);
  assert.equal(result.skipped, 1);
  const list = JSON.parse(db.getItem(STORE_KEYS.items));
  assert.deepEqual(list[0], row);
  assert.deepEqual(JSON.parse(db.getItem(TRANSFER_LEDGER_KEY))[priorId], prior[priorId]);
  assert.deepEqual(JSON.parse(db.getItem(STORE_KEYS.frequency)).ail.extension, frequency.ail.extension);
  assert.equal(JSON.parse(db.getItem(STORE_KEYS.frequency)).ail.count, 5);
  db.writes.length = 0;
  assert.equal(applyTransfer(transfer, { storage: db }).alreadyApplied, true);
  assert.deepEqual(db.writes, []);
  list[1].qty = "4 gousses";
  db.setItem(STORE_KEYS.items, JSON.stringify(list));
  const frequencyBeforeUndo = db.getItem(STORE_KEYS.frequency);
  assert.equal(undoTransfer(transfer.transferId, { storage: db }), 1);
  assert.deepEqual(JSON.parse(db.getItem(STORE_KEYS.items)), list.slice(0, 2));
  assert.deepEqual(JSON.parse(db.getItem(TRANSFER_LEDGER_KEY)), prior);
  assert.equal(db.getItem(STORE_KEYS.frequency), frequencyBeforeUndo);
  assert.equal(db.getItem(STORE_KEYS.favorites), "[]");
  assert.equal(db.getItem("shopping-list:items:v2"), '{"opaque":true}');
});
test("duplicate-only confirm and undo do not read/write unknown frequency", () => {
  const db = memory({ [STORE_KEYS.items]: items, [STORE_KEYS.frequency]: '{"unknown":true}' });
  configureStore({ storage: db });
  const transfer = payload({ items: [{ name: "Lait", qty: "1 l" }] });
  assert.equal(applyTransfer(transfer, { storage: db }).skipped, 1);
  assert.equal(undoTransfer(transfer.transferId, { storage: db }), 0);
  assert.equal(db.getItem(STORE_KEYS.frequency), '{"unknown":true}');
  assert.equal(db.getItem(STORE_KEYS.items), items);
  assert.ok(!db.writes.includes(STORE_KEYS.frequency));
  assert.ok(!db.writes.includes(STORE_KEYS.items));
});
test("valid legacy rows are persisted without forgiving getter adding defaults", () => {
  const olderRow = { id: "old", name: "Ancien", qty: "1", extra: true };
  const db = memory({ [STORE_KEYS.items]: JSON.stringify([olderRow]) });
  configureStore({ storage: db });
  applyTransfer(payload(), { storage: db });
  assert.deepEqual(JSON.parse(db.getItem(STORE_KEYS.items))[0], olderRow);
});
