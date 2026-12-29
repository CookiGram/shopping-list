/* Shopping List v0 — app wiring (Lane H).
 * Wiring only: connects catalog/search/store/list/tags/history/ritual/
 * components lanes behind the index.html mount points. No ranking, no
 * storage, no styles of its own — behavior lives in the lane modules.
 *
 * Contracts: docs/cookigram-contract.md §9, docs/catalog-api.md,
 * docs/store-api.md. Provenance mapping: catalog kind "culinary" →
 * store source "cookigram", "household" → "dict", free text → "custom"
 * (store-api.md requires the explicit "dict" source for household).
 */

import {
  loadCatalog,
  allEntries,
  findEntry,
  catalogVersion,
} from "./catalog.js";
import {
  buildIngredientIndex,
  buildSuggestions,
  normalizeText,
} from "./search.js";
import {
  getItems,
  addItem,
  clearChecked,
  subscribe,
  getFavorites,
  topFrequent,
  getPrefs,
  getEssentials,
  isEssential,
  toggleEssential,
  essentialKey,
  canUndoCheck,
  undoLastCheck,
  freezeEditable,
  hasEditable,
} from "./store.js";
import * as addUndoStore from "./store.js";
import { mountList, groupItemsByAisle, DEFAULT_ICON_BASE, TAG_EVENT } from "./list.js";
import {
  initTagBar,
  getActiveTags,
  activateTagFromSuggestion,
  activateTagFromList,
} from "./tags.js";
import { aisleTerm, onAisleChange } from "./aisle-filter.js";
import { closeSession, recentItems } from "./history.js";
import { createRitual, userEssentialCandidates } from "./staples.js";
import { splitVoiceTranscript, buildVoiceVocabulary } from "./voice.js";
import { attachBulkAddUI } from "./bulk-add.js";
import { parseTransferHash, applyTransfer, undoTransfer } from "./transfer.js?v=transfer-integrity-1";
import { showTransferError } from "./transfer-ui.js";
import {
  essentialChip,
  essentialButton,
  suggestionRow,
  historyRow,
  showToast,
} from "./components.js";

/* Missing pack degrades gracefully: ingredientIcon() swaps broken <img>
 * for the empty-span fallback (components.js). assets/icons/ is vendored
 * by the UI lane; when it lands, icons resolve with no code change. */
const ICON_BASE = DEFAULT_ICON_BASE;
const MAX_SUGGESTION_ROWS = 8;

// Old and new cache-first assets may briefly mix after an update. A previous
// store module lacks this additive API; keep normal shopping usable then.
const addUndoSupported = ["trackAddOperation", "getAddUndoState", "undoLastAdd", "invalidateAddUndo"]
  .every((name) => typeof addUndoStore[name] === "function");
const trackAddOperation = addUndoSupported ? addUndoStore.trackAddOperation : (run) => run();
const getAddUndoState = addUndoSupported ? addUndoStore.getAddUndoState : () => ({ removable: 0, protected: 0 });
const undoLastAdd = addUndoSupported ? addUndoStore.undoLastAdd : () => ({ removed: 0, protected: 0, failed: true });
const invalidateAddUndo = addUndoSupported ? addUndoStore.invalidateAddUndo : () => {};

const $ = (selector) => document.querySelector(selector);

const els = {
  search: null,
  clear: null,
  suggestions: null,
  voice: null,
  voiceReview: null,
  voiceTranscript: null,
  voiceChips: null,
  voiceConfirm: null,
  voiceCancel: null,
  essentials: null,
  essentialsChips: null,
  list: null,
  history: null,
  historyList: null,
  catalogVersion: null,
};

let catalog = null;
let searchIndex = [];
let listHandle = null;
let ritual = createRitual([]);
let suggestionRows = [];
let highlight = -1;
let voiceCandidates = [];
let voiceRecognition = null;

const provenanceForKind = (kind) =>
  ({ culinary: "cookigram", household: "dict" })[kind] ?? "custom";

/* ------------------------------------------------------------------ */
/* Suggestions                                                         */
/* ------------------------------------------------------------------ */

const rowLabel = (suggestion) => {
  if (suggestion.kind === "tag") return `#${suggestion.tag}`;
  return suggestion.label;
};

const rowSub = (suggestion) => {
  if (suggestion.kind === "tag") return "Filtrer par étiquette";
  if (suggestion.kind === "free-add") return "Ajouter à la liste";
  return suggestion.aisle || suggestion.category || "";
};

const rowIcon = (suggestion) => {
  const file = suggestion.kind === "item" ? suggestion.entry?.icon : "";
  return file ? `${ICON_BASE}${file}` : "";
};

const rowKey = (suggestion, position) => {
  if (suggestion.kind === "free-add") return "free-add";
  if (suggestion.kind === "tag") return `tag-${normalizeText(suggestion.tag)}`;
  return suggestion.variantId
    ? `${suggestion.slug}-${suggestion.variantId}`
    : suggestion.slug || `row-${position}`;
};

function renderSuggestions() {
  const box = els.suggestions;
  if (!box) return;
  const query = els.search?.value ?? "";
  let rows = [];
  try {
    // Suggestions narrow by active tags AND active aisle (issue #30);
    // free text still applies on top. Essentials, recents, favorites
    // and the list itself are untouched by the aisle filter.
    const term = aisleTerm();
    rows = buildSuggestions(searchIndex, query, {
      structuredTerms: [
        ...getActiveTags().map((label) => ({ label, type: "tag" })),
        ...(term ? [term] : []),
      ],
      favorites: getFavorites(),
      staples: getEssentials(),
      history: topFrequent(30),
      onList: getItems(),
      maxItems: MAX_SUGGESTION_ROWS,
    });
  } catch {
    rows = [];
  }
  suggestionRows = rows;
  highlight = -1;
  box.replaceChildren();
  rows.forEach((suggestion, position) => {
    const li = suggestionRow(rowKey(suggestion, position), rowLabel(suggestion), rowSub(suggestion), rowIcon(suggestion));
    li.firstElementChild?.addEventListener("click", () => activateSuggestion(suggestion));
    // Pin toggle on catalog rows (stable slug) and free-add rows
    // (stable name: key). Tag rows are filters, not products: no pin.
    const markable = (suggestion.kind === "item" && suggestion.slug) || suggestion.kind === "free-add";
    if (markable) {
      try {
        const ref = {
          slug: suggestion.kind === "item" ? suggestion.slug : null,
          name: rowLabel(suggestion),
        };
        const pin = essentialButton(essentialKey(ref), isEssential(ref));
        pin.addEventListener("click", () => {
          try {
            const { essential } = toggleEssential(ref);
            showToast(essential
              ? `« ${ref.name} » proposé à chaque liste`
              : `« ${ref.name} » retiré des essentiels`);
          } catch {
            showToast("Action impossible");
          }
          renderSuggestions();
        });
        li.appendChild(pin);
      } catch {
        /* Pin is best-effort; the suggestion row still works. */
      }
    }
    box.appendChild(li);
  });
  const open = rows.length > 0;
  box.hidden = !open;
  els.search?.setAttribute("aria-expanded", open ? "true" : "false");
  if (!open) els.search?.removeAttribute("aria-activedescendant");
  updateClearButton();
}

function paintHighlight() {
  const items = els.suggestions?.querySelectorAll(":scope > li") ?? [];
  items.forEach((li, position) => {
    const selected = position === highlight;
    li.setAttribute("aria-selected", selected ? "true" : "false");
    // components.js marks the <li>; the stylesheet highlights
    // .suggestion[aria-selected], so mirror the state on the button.
    li.firstElementChild?.setAttribute("aria-selected", selected ? "true" : "false");
    if (selected) els.search?.setAttribute("aria-activedescendant", li.id);
  });
  if (highlight === -1) els.search?.removeAttribute("aria-activedescendant");
}

function moveHighlight(delta) {
  if (!suggestionRows.length) return;
  highlight = (highlight + delta + suggestionRows.length) % suggestionRows.length;
  paintHighlight();
  els.suggestions?.querySelectorAll(":scope > li")[highlight]
    ?.scrollIntoView({ block: "nearest" });
}

function defaultSuggestion() {
  return (
    suggestionRows.find((row) => row.kind === "item") ??
    suggestionRows.find((row) => row.kind === "free-add") ??
    suggestionRows[0] ??
    null
  );
}

function activateSuggestion(suggestion) {
  if (!suggestion) return;
  if (suggestion.kind === "tag") {
    activateTagFromSuggestion(suggestion.tag);
    renderSuggestions();
    return;
  }
  try {
    trackAddOperation(() => {
      if (suggestion.kind === "free-add") {
        addItem({ name: suggestion.label, provenance: { source: "custom" } });
      } else {
        addItem({
          name: suggestion.entry?.name ?? suggestion.label,
          slug: suggestion.slug,
          variantId: suggestion.variantId,
          provenance: { source: provenanceForKind(suggestion.entryKind) },
        });
      }
    });
    showToast(`« ${suggestion.label} » ajouté`);
  } catch {
    showToast("Ajout impossible");
  }
  if (els.search) els.search.value = "";
  renderSuggestions();
  els.search?.focus();
}

function updateClearButton() {
  if (!els.clear) return;
  els.clear.hidden = !(els.search?.value ?? "").trim();
}

/* ------------------------------------------------------------------ */
/* Voice-add prototype                                                 */
/* ------------------------------------------------------------------ */

const speechRecognitionCtor = () =>
  globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition ?? null;

function resolveVoiceCandidate(label) {
  const found = catalog ? findEntry(catalog, label) : undefined;
  if (!found) {
    return {
      label: String(label ?? "").trim(),
      name: String(label ?? "").trim(),
      slug: null,
      provenance: { source: "custom" },
    };
  }
  return {
    label: found.entry.name,
    name: found.entry.name,
    slug: found.entry.slug ?? null,
    provenance: { source: provenanceForKind(found.kind) },
  };
}

function renderVoiceReview(transcript = "") {
  if (!els.voiceReview || !els.voiceChips || !els.voiceConfirm) return;
  els.voiceReview.hidden = voiceCandidates.length === 0;
  els.voiceConfirm.disabled = voiceCandidates.length === 0;
  if (els.voiceTranscript) els.voiceTranscript.textContent = transcript ? `« ${transcript} »` : "";
  els.voiceChips.replaceChildren();

  voiceCandidates.forEach((candidate, index) => {
    const chip = document.createElement("span");
    chip.className = "voice-chip";
    const label = document.createElement("span");
    label.textContent = candidate.label;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "voice-chip-remove";
    remove.setAttribute("aria-label", `Retirer ${candidate.label}`);
    remove.textContent = "×";
    remove.addEventListener("click", () => {
      voiceCandidates.splice(index, 1);
      renderVoiceReview(transcript);
    });
    chip.append(label, remove);
    els.voiceChips.appendChild(chip);
  });
}

function resetVoiceReview() {
  voiceCandidates = [];
  if (els.voiceReview) els.voiceReview.hidden = true;
  if (els.voiceTranscript) els.voiceTranscript.textContent = "";
  els.voiceChips?.replaceChildren();
}

function stopListeningState() {
  els.voice?.classList.remove("is-listening");
  els.voice?.setAttribute("aria-pressed", "false");
}

function wireVoice() {
  const Recognition = speechRecognitionCtor();
  if (!Recognition || !els.voice) return;

  els.voice.hidden = false;
  els.voice.setAttribute("aria-pressed", "false");

  els.voice.addEventListener("click", () => {
    resetVoiceReview();
    try {
      voiceRecognition?.abort?.();
    } catch {
      /* stale recognition: start a fresh one below */
    }

    const recognition = new Recognition();
    voiceRecognition = recognition;
    recognition.lang = "fr-FR";
    recognition.continuous = false;
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      if (voiceRecognition !== recognition) return;
      els.voice?.classList.add("is-listening");
      els.voice?.setAttribute("aria-pressed", "true");
      showToast("Je vous écoute…");
    };

    recognition.onresult = (event) => {
      if (voiceRecognition !== recognition) return;
      const transcript = event?.results?.[0]?.[0]?.transcript?.trim?.() ?? "";
      const vocabulary = buildVoiceVocabulary(searchIndex);
      const parts = splitVoiceTranscript(transcript, vocabulary);
      voiceCandidates = parts.map(resolveVoiceCandidate).filter((item) => item.name);
      renderVoiceReview(transcript);
      if (!voiceCandidates.length) showToast("Je n'ai rien compris");
    };

    recognition.onerror = (event) => {
      if (voiceRecognition !== recognition) return;
      if (event?.error === "not-allowed" || event?.error === "service-not-allowed") {
        showToast("Autorisez le micro pour dicter");
      } else if (event?.error !== "aborted") {
        showToast("Dictée indisponible");
      }
      stopListeningState();
    };

    recognition.onend = () => {
      if (voiceRecognition !== recognition) return;
      stopListeningState();
      voiceRecognition = null;
    };

    try {
      recognition.start();
    } catch {
      stopListeningState();
      showToast("Dictée indisponible");
    }
  });

  els.voiceCancel?.addEventListener("click", () => {
    resetVoiceReview();
    els.search?.focus();
  });

  els.voiceConfirm?.addEventListener("click", () => {
    if (!voiceCandidates.length) return;
    let added = 0;
    for (const candidate of voiceCandidates) {
      try {
        addItem({
          name: candidate.name,
          slug: candidate.slug,
          provenance: candidate.provenance,
        });
        added += 1;
      } catch {
        /* Keep adding the other recognized candidates. */
      }
    }
    resetVoiceReview();
    showToast(
      added
        ? `${added} article${added > 1 ? "s" : ""} ajouté${added > 1 ? "s" : ""}`
        : "Ajout impossible",
    );
  });
}

/* ------------------------------------------------------------------ */
/* Essentials (ritual proposal chips)                                */
/* ------------------------------------------------------------------ */

function essentialCandidates() {
  let essentials = [];
  try {
    essentials = getEssentials();
  } catch {
    essentials = [];
  }
  return userEssentialCandidates(essentials, {
    onListKeys: getItems().map((item) => item.slug ?? essentialKey({ name: item.name })),
    decidedKeys: [...tripDecided],
  });
}

let essentialsDismissed = false;
/* Stable keys validated/rejected during the current trip (memory only:
 * the ritual is trip-scoped, so every kept essential is proposed again
 * on the next trip). Cleared together with essentialsDismissed. */
const tripDecided = new Set();

function renderEssentials() {
  const section = els.essentials;
  const chips = els.essentialsChips;
  if (!section || !chips) return;
  section.querySelector("[data-ignore-rest]")?.remove();
  let enabled = true;
  let essentialCount = 0;
  try {
    enabled = getPrefs().essentialsEnabled !== false;
    essentialCount = getEssentials().length;
  } catch {
    enabled = true;
  }
  chips.replaceChildren();
  if (essentialCount === 0) {
    // Binary essential state: no explanatory hint — the pin color on
    // each row carries the state. The section stays hidden until a
    // candidate chip is worth proposing (no artificial empty space).
    section.hidden = true;
    return;
  }
  ritual = createRitual(essentialCandidates());
  const pending = essentialsDismissed ? [] : ritual.pending();
  section.hidden = !enabled || pending.length === 0;
  if (!enabled || pending.length === 0) return;
  for (const candidate of pending) {
    const li = essentialChip(candidate.key, candidate.name, false);
    li.firstElementChild?.addEventListener("click", () => {
      const validated = ritual.validate(candidate.key);
      if (!validated) return;
      tripDecided.add(validated.key);
      try {
        const found = validated.slug && catalog ? findEntry(catalog, validated.slug) : undefined;
        addItem({
          name: validated.name,
          slug: validated.slug ?? null,
          provenance: found ? { source: provenanceForKind(found.kind) } : undefined,
        });
        showToast(`« ${validated.name} » ajouté`);
      } catch {
        showToast("Ajout impossible");
      }
      renderEssentials();
    });
    const dismiss = document.createElement("button");
    dismiss.type = "button";
    dismiss.className = "chip-dismiss";
    dismiss.setAttribute("aria-label", `Pas cette fois : ${candidate.name}`);
    dismiss.title = "Pas cette fois";
    dismiss.textContent = "✕";
    dismiss.addEventListener("click", () => {
      if (!ritual.reject(candidate.key)) return;
      tripDecided.add(candidate.key);
      renderEssentials();
    });
    li.appendChild(dismiss);
    chips.appendChild(li);
  }
  const ignoreRest = document.createElement("button");
  ignoreRest.type = "button";
  ignoreRest.className = "ignore-rest";
  ignoreRest.setAttribute("data-ignore-rest", "");
  ignoreRest.textContent = "Ignorer le reste";
  ignoreRest.addEventListener("click", () => {
    ritual.ignoreRest();
    essentialsDismissed = true;
    renderEssentials();
  });
  section.appendChild(ignoreRest);
}

/* ------------------------------------------------------------------ */
/* History ("Récents" quick re-add)                                    */
/* ------------------------------------------------------------------ */

const historyLookup = new Map();

function renderHistory() {
  const section = els.history;
  const list = els.historyList;
  if (!section || !list) return;
  let recents = [];
  try {
    recents = recentItems(20);
  } catch {
    recents = [];
  }
  historyLookup.clear();
  list.replaceChildren();
  section.hidden = recents.length === 0;
  for (const recent of recents) {
    const id = recent.slug ?? `name:${normalizeText(recent.name)}`;
    historyLookup.set(id, recent);
    const li = historyRow(id, recent.name);
    li.querySelector("[data-history-readd]")?.addEventListener("click", () => {
      const target = historyLookup.get(id);
      if (!target) return;
      try {
        const found = catalog ? findEntry(catalog, target.slug || target.name) : undefined;
        addItem({
          name: target.name,
          slug: target.slug ?? null,
          provenance: found ? { source: provenanceForKind(found.kind) } : undefined,
        });
        showToast(`« ${target.name} » ajouté`);
      } catch {
        showToast("Ajout impossible");
      }
    });
    list.appendChild(li);
  }
}

/* ------------------------------------------------------------------ */
/* Export text (contract §9.4 + §5.5)                                  */
/* ------------------------------------------------------------------ */

const toBuyItems = () => getItems().filter((item) => !item.checked);

const keepLine = (item) => {
  const qty = String(item.qty ?? "").trim();
  return qty ? `${item.name} : ${qty}` : item.name;
};

/** keep shape: one bare line per unchecked item (copy/share). */
function buildKeepText() {
  return toBuyItems().map(keepLine).join("\n");
}

/** standard shape: grouped with 📍 Rayon headers (.txt export). */
function buildStandardText() {
  const { groups } = groupItemsByAisle(toBuyItems(), catalog);
  const lines = ["🛒 CookiList"];
  for (const [aisle, rows] of groups) {
    lines.push("", `📍 Rayon ${aisle} :`);
    for (const { item } of rows) lines.push(`☐ ${keepLine(item)}`);
  }
  return lines.join("\n");
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

/* ------------------------------------------------------------------ */
/* Actions bar                                                         */
/* ------------------------------------------------------------------ */

function refreshUndoButton() {
  const btn = document.querySelector("[data-undo-check]");
  if (!btn) return;
  let enabled = false;
  try {
    enabled = canUndoCheck();
  } catch {
    enabled = false;
  }
  if (enabled) btn.removeAttribute("disabled");
  else btn.setAttribute("disabled", "");
}

function refreshAddUndoButton() {
  const panel = document.querySelector("[data-undo-add-panel]");
  const btn = document.querySelector("[data-undo-add]");
  const note = document.querySelector("[data-undo-add-note]");
  if (!panel || !btn || !note) return;
  const { removable, protected: held } = getAddUndoState();
  panel.hidden = !removable && !held;
  btn.hidden = !removable;
  btn.disabled = !removable;
  note.textContent = held
    ? `${held} article${held > 1 ? "s" : ""} modifié${held > 1 ? "s" : ""} ou indisponible${held > 1 ? "s" : ""} : exclu${held > 1 ? "s" : ""} de l’annulation`
    : "";
  note.hidden = !held;
}

/* #9 global validate: the ✓ freezes every editable item at once.
 * Visible only while something remains editable; frozen rows keep
 * check/uncheck and hide their edit controls (see list.js). */
function refreshValidateButton() {
  const btn = document.querySelector("[data-validate-list]");
  if (!btn) return;
  let editable = false;
  try {
    editable = hasEditable(getItems());
  } catch {
    editable = false;
  }
  btn.hidden = !editable;
}

function wireActions() {
  refreshUndoButton();
  refreshValidateButton();
  document.querySelector("[data-validate-list]")?.addEventListener("click", () => {
    let frozen = 0;
    try {
      frozen = freezeEditable();
    } catch {
      frozen = 0;
    }
    refreshValidateButton();
    showToast(frozen ? "Liste validée" : "Rien à valider");
  });
  document.querySelector("[data-undo-add]")?.addEventListener("click", () => {
    const result = undoLastAdd();
    if (result.failed) showToast("Annulation non confirmée. Vérifiez la liste.");
    else {
      const removed = `${result.removed} article${result.removed > 1 ? "s" : ""} retiré${result.removed > 1 ? "s" : ""}`;
      const held = result.protected
        ? ` ; ${result.protected} article${result.protected > 1 ? "s" : ""} non annulé${result.protected > 1 ? "s" : ""}` : "";
      showToast(result.removed || result.protected ? removed + held : "Rien à annuler");
    }
    refreshAddUndoButton();
    els.search?.focus();
  });
  window.addEventListener("pagehide", invalidateAddUndo);
  document.querySelector("[data-undo-check]")?.addEventListener("click", () => {
    let restored = null;
    try {
      restored = undoLastCheck();
    } catch {
      restored = null;
    }
    showToast(restored ? `« ${restored.name} » restauré` : "Rien à annuler");
    refreshUndoButton();
  });
  document.querySelector("[data-clear-checked]")?.addEventListener("click", () => {
    let removed = [];
    try {
      removed = clearChecked();
    } catch {
      removed = [];
    }
    if (removed.length) {
      try {
        closeSession(removed);
      } catch {
        /* History is best-effort; the clear already succeeded. */
      }
      // A closed session ends the trip: essentials are proposed again next time.
      essentialsDismissed = false;
      tripDecided.clear();
      renderEssentials();
      showToast(`${removed.length} article${removed.length > 1 ? "s" : ""} retiré${removed.length > 1 ? "s" : ""}`);
    } else {
      showToast("Aucun article coché");
    }
    renderHistory();
  });

  document.querySelector("[data-copy-shopping]")?.addEventListener("click", async () => {
    const text = buildKeepText();
    if (!text) {
      showToast("La liste est vide");
      return;
    }
    showToast((await copyText(text)) ? "Liste copiée" : "Copie impossible");
  });

  document.querySelector("[data-share-shopping]")?.addEventListener("click", async () => {
    const text = buildKeepText();
    if (!text) {
      showToast("La liste est vide");
      return;
    }
    if (typeof navigator.share === "function") {
      try {
        await navigator.share({ title: "CookiList", text });
        return;
      } catch {
        /* Dismissed or failed: fall back to copy. */
      }
    }
    showToast((await copyText(text)) ? "Liste copiée" : "Partage impossible");
  });

  document.querySelector("[data-export-shopping]")?.addEventListener("click", () => {
    const text = buildStandardText();
    if (toBuyItems().length === 0) {
      showToast("La liste est vide");
      return;
    }
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "cookilist.txt";
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    showToast("Liste exportée");
  });
}

/* ------------------------------------------------------------------ */
/* Search box                                                          */
/* ------------------------------------------------------------------ */

function wireSearch() {
  els.search?.addEventListener("input", () => {
    renderSuggestions();
  });
  els.search?.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveHighlight(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveHighlight(-1);
    } else if (event.key === "Enter") {
      if (!suggestionRows.length) return;
      event.preventDefault();
      activateSuggestion(suggestionRows[highlight] ?? defaultSuggestion());
    } else if (event.key === "Escape") {
      suggestionRows = [];
      highlight = -1;
      if (els.suggestions) els.suggestions.hidden = true;
      els.search?.setAttribute("aria-expanded", "false");
    }
  });
  // Close the listbox on outside tap; row buttons handle their own clicks.
  document.addEventListener("click", (event) => {
    if (event.target?.closest?.(".search-section")) return;
    if (els.suggestions) els.suggestions.hidden = true;
    els.search?.setAttribute("aria-expanded", "false");
  });
  els.clear?.addEventListener("click", () => {
    if (els.search) els.search.value = "";
    renderSuggestions();
    els.search?.focus();
  });
}

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

const tagFilter = () => {
  const active = getActiveTags().map(normalizeText).filter(Boolean);
  if (!active.length) return null;
  return (item, meta) => {
    const tags = (meta?.tags ?? []).map(normalizeText);
    return active.every((tag) => tags.includes(tag));
  };
};

function renderCatalogVersion(counts) {
  const node = els.catalogVersion;
  if (!node) return;
  if (!catalog) {
    node.textContent = "Catalogue indisponible (hors ligne ?)";
    return;
  }
  try {
    const { ref } = catalogVersion(catalog);
    node.textContent = `Catalogue CookiGram ${String(ref).slice(0, 7)} · ${counts} ingrédients`;
  } catch {
    node.textContent = `Catalogue · ${counts} ingrédients`;
  }
}

function initTransferReceiver() {
  const panel = $("#transfer-review");
  const status = $("#transfer-status");
  if (!panel) return;
  let transfer = null;
  try { transfer = parseTransferHash(location.hash); }
  catch (error) {
    if (location.hash.startsWith("#cookigram-transfer=")) {
      showTransferError({
        panel,
        status,
        confirm: $("#transfer-confirm"),
        cancel: $("#transfer-cancel"),
        undo: $("#transfer-undo"),
        message: error.message,
      });
    }
    history.replaceState(null, "", `${location.pathname}${location.search}`);
    return;
  }
  if (!transfer) return;
  history.replaceState(null, "", `${location.pathname}${location.search}`);
  panel.hidden = false;
  const storageRefusal = "Données locales illisibles : action bloquée. Données conservées.";
  let done = false;
  try {
    const ledger = JSON.parse(localStorage.getItem("shopping-list:cookigram-transfers:v1") ?? "{}");
    if (!ledger || typeof ledger !== "object" || Array.isArray(ledger)) throw new Error("ledger");
    // This is only an indication for the preview. The mutation path validates
    // the complete ledger again before any write.
    if (Object.hasOwn(ledger, transfer.transferId)) {
      if (!Array.isArray(ledger[transfer.transferId]?.added)) throw new Error("ledger record");
      done = true;
    }
  } catch {
    status.textContent = "Registre local illisible. Vérifiez vos données avant de continuer.";
  }
  $("#transfer-summary").textContent = `${transfer.items.length} article${transfer.items.length === 1 ? "" : "s"} proposé${transfer.items.length === 1 ? "" : "s"}. Votre liste actuelle sera conservée.`;
  const list = $("#transfer-items");
  for (const item of transfer.items) {
    const row = document.createElement("li");
    row.textContent = `${item.name}${item.qty ? ` · ${item.qty}` : ""}${item.recipe ? ` — ${item.recipe.name}` : ""}`;
    list.appendChild(row);
  }
  const confirm = $("#transfer-confirm");
  const cancel = $("#transfer-cancel");
  const undo = $("#transfer-undo");
  if (done) {
    status.textContent = "Ce transfert a déjà été ajouté.";
    confirm.hidden = true;
    undo.hidden = false;
  }
  confirm?.addEventListener("click", () => {
    try {
      invalidateAddUndo();
      const result = applyTransfer(transfer);
      status.textContent = result.alreadyApplied ? "Ce transfert a déjà été ajouté."
        : `${result.added.length} ajouté${result.added.length === 1 ? "" : "s"}, ${result.skipped} doublon${result.skipped === 1 ? " ignoré" : "s ignorés"}.`;
      confirm.hidden = true;
      undo.hidden = result.alreadyApplied;
    } catch (error) {
      status.textContent = error?.code === "COOKILIST_UNCERTAIN_TRANSFER_STORAGE"
        ? storageRefusal : "Import impossible. Votre liste n’a pas été remplacée.";
    }
  });
  cancel?.addEventListener("click", () => { panel.hidden = true; });
  undo?.addEventListener("click", () => {
    try {
      invalidateAddUndo();
      const count = undoTransfer(transfer.transferId);
      status.textContent = `${count} article${count === 1 ? " retiré" : "s retirés"} de cet import.`;
      undo.hidden = true;
      confirm.hidden = false;
    } catch (error) {
      status.textContent = error?.code === "COOKILIST_UNCERTAIN_TRANSFER_STORAGE"
        ? storageRefusal : "Annulation impossible.";
    }
  });
}

async function boot() {
  els.search = $("#shopping-search");
  els.clear = $("#shopping-clear");
  els.suggestions = $("#shopping-suggestions");
  els.voice = $("#shopping-voice");
  els.voiceReview = $("#voice-review");
  els.voiceTranscript = $("#voice-transcript");
  els.voiceChips = $("#voice-chips");
  els.voiceConfirm = $("#voice-confirm");
  els.voiceCancel = $("#voice-cancel");
  els.essentials = $("#essentials");
  els.essentialsChips = $("#essentials-chips");
  els.list = $("#list");
  els.history = $("#history");
  els.historyList = $("#history-list");
  els.catalogVersion = document.querySelector("[data-catalog-version]");

  try {
    catalog = await loadCatalog();
    searchIndex = buildIngredientIndex(allEntries(catalog));
  } catch {
    catalog = null;
    searchIndex = [];
  }
  renderCatalogVersion(searchIndex.length);

  if (els.list) {
    listHandle = mountList(els.list, {
      catalog,
      iconBase: ICON_BASE,
      filter: tagFilter(),
    });
    await listHandle.ready.catch(() => {});
  }

  initTagBar({
    onChange: () => {
      listHandle?.setFilter(tagFilter());
      renderSuggestions();
    },
  });

  // Aisle filter (issue #30 R3): aisle headers in the list are the controls.
  // When an aisle is active, search suggestions narrow by aisleTerm() as well.
  onAisleChange(() => {
    renderSuggestions();
  });

  // List-row tag taps (list.js dispatches, cancelable) share the single
  // activation path with suggestion taps; the row keeps its local toggle.
  document.addEventListener(TAG_EVENT, (event) => {
    if (event?.detail?.tag) activateTagFromList(event.detail.tag);
  });

  wireSearch();
  wireVoice();
  wireActions();
  attachBulkAddUI({
    trigger: document.querySelector("[data-bulk-add-open]"),
    panel: $("#bulk-add-panel"),
    input: $("#bulk-add-text"),
    status: $("#bulk-add-status"),
    preview: $("#bulk-add-preview"),
    confirm: $("#bulk-add-confirm"),
    cancel: $("#bulk-add-cancel"),
    getItems,
    addItem,
    trackOperation: trackAddOperation,
    resolve: resolveVoiceCandidate,
    notify: showToast,
  });
  renderEssentials();
  renderHistory();
  renderSuggestions();
  initTransferReceiver();

  subscribe(() => {
    renderEssentials();
    renderHistory();
    renderSuggestions();
    refreshUndoButton();
    refreshAddUndoButton();
    refreshValidateButton();
  });
  refreshAddUndoButton();
}

boot();
