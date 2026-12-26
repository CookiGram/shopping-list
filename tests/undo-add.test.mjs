/* #56: session-local explicitly tracked addition receipt, not a general undo stack. */
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  STORE_KEYS, configureStore, addItem, getItems, getItem, setQty,
  toggleItem, setChecked, removeItem, clearChecked, freezeEditable,
  toggleFavorite, getFavorites, canUndoCheck, undoLastCheck, emitStoreChange,
  trackAddOperation, getAddUndoState, undoLastAdd, invalidateAddUndo,
} from "../js/store.js";
import { attachBulkAddUI } from "../js/bulk-add.js";
import { makeMemoryStorage } from "./helpers.mjs";

let storage;
beforeEach(() => {
  storage = makeMemoryStorage();
  configureStore({ storage });
});
const empty = { removable: 0, protected: 0 };
const ok = (removed, held = 0) => ({ removed, protected: held, failed: false });
const add = (name, more = {}) => addItem({ name, ...more });
const explicit = (name, more = {}) => trackAddOperation(() => add(name, more));
const raw = () => storage.getItem(STORE_KEYS.items);
const byId = (id) => getItems().find((item) => item.id === id);

test("search add undo removes exact new ID; metadata and all other keys unchanged", () => {
  const old = add("Lait", { qty: "2 L", slug: "lait" });
  setChecked(old.id, true);
  toggleFavorite({ name: "Lait", slug: "lait" });
  const oldBytes = raw();
  const added = explicit("Tomates", { slug: "tomates", qty: "3", provenance: { source: "cookigram", recipes: [{ id: "r", name: "Soupe" }] } });
  assert.notEqual(added.id, old.id);
  assert.deepEqual(getAddUndoState(), { removable: 1, protected: 0 });
  const startingKeys = new Map(storage._map);
  assert.deepEqual(undoLastAdd(), ok(1));
  assert.equal(raw(), oldBytes);
  for (const [k,v] of startingKeys) if (k !== STORE_KEYS.items) assert.equal(storage.getItem(k), v);
  assert.equal(getFavorites()[0].slug, "lait");
  assert.equal(canUndoCheck(), true);
  assert.equal(undoLastCheck().id, old.id);
  assert.deepEqual(getAddUndoState(), empty);
  const after = raw();
  assert.deepEqual(undoLastAdd(), ok(0));
  assert.equal(raw(), after);
});

test("a merged duplicate is never recorded, even checked or re-added", () => {
  const old = add("Lait", { qty: "2 L" });
  setChecked(old.id, true);
  const other = explicit("Riz");
  const duplicate = explicit("  LAIT ", { qty: "2 L" });
  assert.equal(duplicate.id, old.id);
  assert.equal(getItem(old.id).checked, false); // existing addItem behavior unchanged
  assert.deepEqual(getAddUndoState(), empty);
  assert.deepEqual(undoLastAdd(), ok(0));
  assert.equal(getItem(other.id).name, "Riz");
});

test("one tracked lot records only created IDs, including partial success", () => {
  const old = add("Lait", { qty: "2 L" });
  setChecked(old.id, true);
  const oldBytes = raw();
  trackAddOperation(() => {
    add("Tomates");
    assert.throws(() => add("Échec", { provenance: { source: "nope" } }));
    add("Riz");
  });
  assert.deepEqual(getAddUndoState(), { removable: 2, protected: 0 });
  assert.deepEqual(undoLastAdd(), ok(2));
  assert.equal(raw(), oldBytes);
});

test("qty change and revert, check and revert protect IDs permanently", () => {
  const a = []; trackAddOperation(() => { for (const name of ["Lait", "Tomates", "Riz"]) a.push(add(name)); });
  setQty(a[0].id, "2"); setQty(a[0].id, "");
  toggleItem(a[1].id); toggleItem(a[1].id);
  assert.deepEqual(getAddUndoState(), { removable: 1, protected: 2 });
  assert.deepEqual(undoLastAdd(), ok(1,2));
  assert.deepEqual(getItems().map((i) => i.id), [a[0].id,a[1].id]);
});

test("remove, freeze, clear-purchased and external mutations protect/context-invalidate", () => {
  const old = add("Old"); setChecked(old.id,true);
  let a,b; trackAddOperation(() => { a=add("A");b=add("B"); });
  removeItem(a.id);
  assert.deepEqual(getAddUndoState(), { removable: 1, protected: 1 });
  assert.deepEqual(undoLastAdd(), ok(1,1));
  explicit("C"); freezeEditable();
  assert.deepEqual(getAddUndoState(), { removable: 0, protected: 1 });
  assert.deepEqual(undoLastAdd(), ok(0,1));
  explicit("D"); clearChecked(); assert.deepEqual(getAddUndoState(), empty);
  explicit("E"); emitStoreChange("external", {key: STORE_KEYS.items});
  assert.deepEqual(getAddUndoState(), empty);
  assert.ok(getItems().some((i) => i.name === "E"));
  explicit("F"); invalidateAddUndo(); assert.deepEqual(getAddUndoState(), empty);
});

test("new failed or non-tracked addition, reload/configure invalidates old receipt", () => {
  const a=explicit("A");
  assert.throws(() => explicit(" "));
  assert.deepEqual(getAddUndoState(), empty);
  explicit("B"); add("C"); assert.deepEqual(getAddUndoState(), empty);
  explicit("D"); configureStore({storage}); assert.deepEqual(getAddUndoState(), empty);
  assert.equal(getItem(a.id).name,"A");
});

test("unknown direct raw edits: exact snapshot comparison protects one, no change to unrelated rows", () => {
  const old = add("Old", { qty: "abc" });
  let a,b; trackAddOperation(() => { a=add("A"); b=add("B"); });
  const rows = JSON.parse(raw()); rows.find((i) => i.id===a.id).qty="edited";
  rows.find((i)=>i.id===old.id).qty="old edited";
  storage.setItem(STORE_KEYS.items,JSON.stringify(rows));
  assert.deepEqual(getAddUndoState(),{removable:1,protected:1});
  assert.deepEqual(undoLastAdd(),ok(1,1));
  assert.equal(getItem(a.id).qty,"edited"); assert.equal(getItem(old.id).qty,"old edited");
  assert.equal(getItem(b.id),null);
});

test("observed external mismatch or uncertain storage read permanently protects receipt", () => {
  const a=explicit("A");const before=raw();const rows=JSON.parse(before);rows[0].qty="changed";
  storage.setItem(STORE_KEYS.items,JSON.stringify(rows));
  assert.deepEqual(getAddUndoState(),{removable:0,protected:1});
  storage.setItem(STORE_KEYS.items,before);
  assert.deepEqual(getAddUndoState(),{removable:0,protected:1});
  assert.deepEqual(undoLastAdd(),ok(0,1));assert.equal(getItem(a.id).name,"A");
  explicit("B");const valid=raw();storage.setItem(STORE_KEYS.items,"broken");
  assert.deepEqual(getAddUndoState(),{removable:0,protected:1});
  storage.setItem(STORE_KEYS.items,valid);
  assert.deepEqual(getAddUndoState(),{removable:0,protected:1});
  assert.deepEqual(undoLastAdd(),ok(0,1));assert.equal(raw(),valid);
});

test("changed raw at final conditional read fails closed without removing any row", () => {
  const old=add("Old");const a=explicit("A");const realGet=storage.getItem;let count=0;
  storage.getItem=(k)=>{
    if(k===STORE_KEYS.items && ++count===2){
      const rows=JSON.parse(realGet(k));rows[0].qty="concurrent";
      storage.setItem(k,JSON.stringify(rows));
    }
    return realGet(k);
  };
  assert.deepEqual(undoLastAdd(),{removed:0,protected:1,failed:true});
  assert.equal(getItem(old.id).qty,"concurrent");assert.equal(getItem(a.id).name,"A");
});

test("duplicate ID/corrupt raw/failed write are never rewritten as success", () => {
  const a=explicit("A"); const rows=JSON.parse(raw());
  storage.setItem(STORE_KEYS.items,JSON.stringify([...rows, {...rows[0], name:"other"}]));
  const dup=raw(); assert.deepEqual(undoLastAdd(),ok(0,1)); assert.equal(raw(),dup);
  storage.setItem(STORE_KEYS.items,JSON.stringify([rows[0]]));
  explicit("B"); storage.setItem(STORE_KEYS.items,"broken");
  assert.deepEqual(undoLastAdd(),{removed:0,protected:1,failed:true}); assert.equal(raw(),"broken");
  storage.setItem(STORE_KEYS.items,JSON.stringify([rows[0]]));
  explicit("C"); const before=raw(); const real=storage.setItem;
  storage.setItem=(k,v)=>{if(k===STORE_KEYS.items)throw Error("quota");real(k,v);};
  assert.deepEqual(undoLastAdd(),{removed:0,protected:1,failed:true}); assert.equal(raw(),before);
  assert.deepEqual(getAddUndoState(),empty);
});

test("failed add storage write does not create an undo receipt", () => {
  const first=add("Old"); const before=raw();const real=storage.setItem;
  storage.setItem=(k,v)=>{if(k===STORE_KEYS.items)throw Error("quota");real(k,v);};
  explicit("Not persisted");
  assert.deepEqual(getAddUndoState(),empty);
  assert.equal(raw(),before);assert.equal(getItem(first.id).name,"Old");
});

function control(){return {hidden:true,disabled:false,value:"",textContent:"",handlers:{},addEventListener(t,cb){this.handlers[t]=cb;},setAttribute(){},focus(){}, fire(t){this.handlers[t]?.({preventDefault(){}});}};}

test("confirmed multiline UI is one operation; preview/cancel not writes and partial remains exact", () => {
  const old=add("Lait",{qty:"2 L"});setChecked(old.id,true);const before=raw();
  const nodes=Object.fromEntries(["trigger","panel","input","status","preview","confirm","cancel"].map(k=>[k,control()]));
  const notices=[];
  attachBulkAddUI({...nodes,getItems,addItem:(item)=>{if(item.name==="Bad")throw Error("synthetic");return addItem(item);},resolve:(name)=>({name}),trackOperation:trackAddOperation,notify:(m)=>notices.push(m)});
  nodes.trigger.fire("click");nodes.input.value="LAIT\nTomates\nBad\nRiz";nodes.input.fire("input");
  assert.equal(raw(),before);nodes.cancel.fire("click");assert.equal(raw(),before);
  nodes.trigger.fire("click");nodes.input.value="LAIT\nTomates\nBad\nRiz";nodes.input.fire("input");nodes.confirm.fire("click");
  assert.equal(notices.at(-1),"2 articles ajoutés ; 1 échec(s)");assert.equal(nodes.panel.hidden,false);
  assert.deepEqual(getAddUndoState(),{removable:2,protected:0});
  assert.deepEqual(undoLastAdd(),ok(2));assert.equal(raw(),before);
});

test("UI wiring distinct control and pagehide, existing undo and transfer retained", () => {
  const root=join(dirname(fileURLToPath(import.meta.url)),"..");
  const html=readFileSync(join(root,"index.html"),"utf8"), app=readFileSync(join(root,"js/app.js"),"utf8");
  assert.match(html,/data-undo-add disabled hidden>Annuler le dernier ajout/);
  assert.match(html,/data-undo-check/);assert.match(html,/id="transfer-undo"/);
  assert.match(app,/trackOperation: trackAddOperation/);assert.match(app,/pagehide", invalidateAddUndo/);
});
