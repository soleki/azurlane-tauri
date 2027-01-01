import { invoke } from "@tauri-apps/api/core";
import { save, open, confirm as dialogConfirm } from "@tauri-apps/plugin-dialog";
import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import * as PIXI from "pixi.js";
import { Live2DModel } from "pixi-live2d-display/cubism4";
import "./styles.css";

Live2DModel.registerTicker(PIXI.Ticker);

const FERNANDO = "https://raw.githubusercontent.com/Fernando2603/AzurLane/main";
const RARITY_NAMES = { 2: "Common", 3: "Rare", 4: "Elite", 5: "Super Rare", 6: "Ultra Rare" };
const RARITY_COLORS = { 2: "#9e9e9e", 3: "#4da6ff", 4: "#d148ff", 5: "#ffbf00", 6: "#ff4d4d" };
const FACTIONS = {
  0: "Universal", 1: "Eagle Union", 2: "Royal Navy", 3: "Sakura Empire", 4: "Iron Blood",
  5: "Dragon Empery", 6: "Sardegna Empire", 7: "Northern Parliament", 8: "Iris Libre",
  9: "Vichya Dominion", 10: "Iris Orthodoxy", 96: "Tempesta", 97: "META", 98: "Universal",
  100: "Collab", 101: "Neptunia", 102: "Bilibili", 103: "Utawarerumono", 104: "Kizuna AI",
  105: "Hololive", 106: "Venus Vacation", 107: "The Idolmaster", 108: "SSSS",
  109: "Atelier Ryza", 110: "Senran Kagura",
};
const FACTION_OVERRIDES = {
  "Kasumi-301810": 3, "Fubuki-301010": 3, "Leberecht Maass": 4, "Karl Galster": 4,
  "Hermann Künne (Z19)": 4, "Karl Galster (Z20)": 4, "Wilhelm Heidkamp (Z21)": 4,
  "Dido µ": 2, "Dido μ": 2, "Ookami Mio": 105, "Neptune-299010": 3, "Enterprise": 1,
};

// ---------------- state ----------------
const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v === null ? fallback : JSON.parse(v);
    } catch { return fallback; }
  },
  set(key, value) { localStorage.setItem(key, JSON.stringify(value)); },
};

let ships = [];
let l2dMap = {};          // modelId -> { name, bg }
let l2dByDisplayName = new Map(); // display name -> modelId (first wins)
let l2dBySkinId = new Map(); // numeric skin id -> modelId (exact link)
let favorites = new Set(store.get("favorite_ship_ids", []));
let downloadedShips = new Set(store.get("downloaded_ship_ids", []));
let secretarySlots = store.get("secretary_slots", ["", "", "", "", "", ""]);
let volume = store.get("volume", 0.8);
let serverBase = null;

let searchQuery = "";
let selectedFaction = "All";
let selectedRarity = "All";
let favOnly = false;
let sortMode = 0; // 0 default(favs first), 1 az, 2 za
let filteredShips = [];
let visibleCount = 0;
const BATCH = 42;

let currentShip = null;
let selectedSkin = null;
let voiceTextsCache = new Map(); // shipId -> Map(key->text)
let voiceIndexPromise = null;

const $ = (id) => document.getElementById(id);
const audioEl = $("voice-audio");
audioEl.volume = volume;

function toast(msg, ms = 3500) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => t.classList.add("hidden"), ms);
}

function showView(name) {
  // Any page switch stops voice audio and clears subtitles.
  try { audioEl.pause(); } catch {}
  document.querySelectorAll(".subtitle").forEach((el) => el.classList.add("hidden"));
  for (const v of ["dock", "detail", "viewer", "secretary", "inspect"]) {
    $("" + v + "-view").classList.toggle("hidden", v !== name);
  }
}

async function ensureServer() {
  if (serverBase === null) {
    try { serverBase = await invoke("serve_appdata"); }
    catch { serverBase = ""; }
  }
  return serverBase;
}

function localUrl(rel) {
  return serverBase ? serverBase + rel : null;
}

function setImgWithFallback(img, localRel, remoteUrl) {
  // Clear first: a reused <img> otherwise keeps showing the PREVIOUS
  // ship's/skin's bitmap until the new (possibly remote) image loads,
  // which flashes the wrong ship during page/flight animations.
  img.removeAttribute("src");
  const local = localRel ? localUrl(localRel) : null;
  if (local) {
    img.onerror = () => { img.onerror = null; chainImage(img, remoteUrl); };
    img.src = local;
  } else {
    chainImage(img, remoteUrl);
  }
}

// Load an image trying each URL in order (e.g. GitHub mirror -> R2 mirror
// -> Fernando) so card art keeps working even if one host is down.
function chainImage(img, urls) {
  const list = (Array.isArray(urls) ? urls : [urls]).filter(Boolean);
  let i = 0;
  const tryNext = () => {
    if (i >= list.length) return;
    img.onerror = () => { img.onerror = null; i++; tryNext(); };
    img.src = list[i];
  };
  tryNext();
}

function hexA(hex, a) {
  const h = String(hex).replace("#", "");
  const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  const n = parseInt(full, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ---------------- data loading ----------------
async function fetchJsonBundledOrRemote(name, remoteUrl) {
  try {
    const r = await fetch(`./data/${name}`);
    if (r.ok) return await r.json();
  } catch { /* fall through to remote */ }
  const r2 = await fetch(remoteUrl);
  return await r2.json();
}

function buildMetadataMap(shipJson) {
  let data = [];
  if (Array.isArray(shipJson)) data = shipJson;
  else if (shipJson && typeof shipJson === "object") data = shipJson.data || shipJson.ships || shipJson.list || [];
  const map = new Map();
  for (const item of data) {
    if (item && item.name) {
      map.set(item.name, {
        nationality: parseInt(item.nationality ?? 0, 10) || 0,
        rarity: parseInt(item.rarity ?? 0, 10) || 0,
        type: String(item.type ?? "1"),
      });
    }
  }
  return map;
}

function skinUrl(skin, field, fallbackFile) {
  const v = skin[field];
  if (v && String(v).startsWith("http")) return String(v);
  return `${FERNANDO}/images/skin/${skin.id}/${fallbackFile}`;
}

// Cloudflare R2 public base URL for the card-image mirror (backup host
// if GitHub is ever down). Fill in after uploading with upload_r2.py.
const CARD_R2_BASE = "";

// Fernando's reconstruction for Bache's default skin lost the head/face
// layer (painting.png is cropped at the neck); use the full artwork.
const PAINTING_URL_OVERRIDES = {
  "101350": "https://als.mrlar.dev/full/beiqi.webp",
};

function parseShips(skinList, metaMap) {
  const result = [];
  for (const group of skinList) {
    const skinsRaw = group?.skins;
    if (!Array.isArray(skinsRaw) || skinsRaw.length === 0) continue;
    const defaultSkin = skinsRaw.find((s) => s.type === "Default") || skinsRaw[0];
    const skins = skinsRaw.filter(Boolean).map((s) => ({
      id: String(s.id ?? "0"),
      name: s.name ?? "Unknown",
      // Dock card images: our GitHub mirror first, then the Cloudflare
      // R2 mirror, then Fernando's originals (see chainImage).
      shipyardUrls: [
        `https://raw.githubusercontent.com/soleki/azurlane-card-images/main/images/skin/${s.id}/shipyard.png`,
        CARD_R2_BASE ? `${CARD_R2_BASE}/images/skin/${s.id}/shipyard.png` : null,
        `${FERNANDO}/images/skin/${s.id}/shipyard.png`,
      ].filter(Boolean),
      paintingUrl: PAINTING_URL_OVERRIDES[String(s.id)] || skinUrl(s, "painting", "painting.png"),
      iconUrl: `${FERNANDO}/images/skin/${s.id}/icon.png`,
    }));
    const meta = metaMap.get(defaultSkin.name) || { nationality: parseInt(group.nationality ?? 0, 10) || 0, rarity: 0, type: "1" };
    let nationalityId = meta.nationality;
    const exactKey = `${defaultSkin.name}-${defaultSkin.id}`;
    if (exactKey in FACTION_OVERRIDES) nationalityId = FACTION_OVERRIDES[exactKey];
    else if (defaultSkin.name in FACTION_OVERRIDES) nationalityId = FACTION_OVERRIDES[defaultSkin.name];

    const ship = {
      id: String(defaultSkin.id ?? "0"),
      name: defaultSkin.name ?? "Unknown",
      faction: FACTIONS[nationalityId] || "Unknown",
      nationalityId,
      rarityId: meta.rarity,
      rarity: RARITY_NAMES[meta.rarity] || "Unknown",
      type: meta.type,
      skins,
      equippedSkinId: String(defaultSkin.id ?? "0"),
    };
    const savedSkin = store.get(`skin_${ship.id}`, null);
    if (savedSkin && skins.some((s) => s.id === String(savedSkin))) ship.equippedSkinId = String(savedSkin);
    result.push(ship);
  }
  return result;
}

function equippedSkin(ship) {
  return ship.skins.find((s) => s.id === ship.equippedSkinId) || ship.skins[0];
}

function rarityBgAsset(ship) {
  const idx = Math.min(5, Math.max(1, (ship.rarityId || 1) - 1));
  return `assets/star_level_card_${idx}.png`;
}

function rarityBgById(rarityId) {
  // Like the Android app's _getBackgroundAsset(): star level 3=Rare(n),
  // 4=Elite(e), 5=Super Rare(s), 6=Ultra Rare(u), everything else Common(c).
  const letter = { 3: "n", 4: "e", 5: "s", 6: "u" }[rarityId] || "c";
  return `assets/backgrounds/${letter}.png`;
}

// Detail/inspect fallback uses the SAME artwork family as the dock cards
// (star_level_card tiles, by rarity) so the two pages match.
function detailBackgroundFor(ship) {
  return rarityBgAsset(ship);
}

function getModelId(skinName) {
  if (l2dByDisplayName.has(skinName)) return l2dByDisplayName.get(skinName);
  // Skin names from ship data are bare ("Forbidden Fruit"), map values are
  // "Ship - Skin" — fall back to suffix matching like the Flutter app did.
  for (const [display, mid] of l2dByDisplayName) {
    if (display.endsWith(` - ${skinName}`)) return mid;
  }
  return null;
}

function getModelIdForSkin(skin) {
  if (!skin) return null;
  // Primary: direct skin-id link (exact, no fragile name matching).
  const byId = l2dBySkinId.get(String(skin.id));
  if (byId) return byId;
  return getModelId(skin.name);
}

function applyCardMode() {
  const mode = store.get("dock_card_mode", "fixed");
  const w = Math.min(420, Math.max(90, parseInt(store.get("dock_card_w", 170), 10) || 170));
  const h = Math.min(560, Math.max(110, parseInt(store.get("dock_card_h", 212), 10) || 212));
  const grid = $("grid");
  if (grid) {
    grid.classList.toggle("fixed-cards", mode !== "responsive");
    grid.style.setProperty("--card-w", `${w}px`);
    grid.style.setProperty("--card-h", `${h}px`);
  }
  const sel = $("card-mode");
  if (sel) sel.value = mode;
  const wIn = $("card-w"), hIn = $("card-h");
  if (wIn) { wIn.value = w; wIn.disabled = mode !== "custom"; }
  if (hIn) { hIn.value = h; hIn.disabled = mode !== "custom"; }
  const hint = $("card-mode-hint");
  if (hint) {
    hint.textContent = mode === "responsive"
      ? "Cards stretch to fill the window width (7 per row)."
      : mode === "custom"
        ? `Cards fixed at ${w}×${h}px — wider windows fit more per row.`
        : `Cards fixed at ${w}×${h}px — same size at any window width, wider windows fit more per row.`;
  }
  fitCardColumns();
}

// In fixed/custom modes: column count comes from the target card size,
// then cards stretch to fill the row exactly (uniform 8px CSS gap, no
// right blank strip) with height following the target aspect. The small
// default window is sized so its fill width is exactly the target size;
// fullscreen fills edge-to-edge at a slightly larger card size.
function fitCardColumns() {
  const grid = $("grid");
  if (!grid) return;
  const mode = store.get("dock_card_mode", "fixed");
  grid.style.columnGap = "";
  grid.style.rowGap = "";
  if (mode === "responsive") return;
  const targetW = Math.min(420, Math.max(90, parseInt(store.get("dock_card_w", 170), 10) || 170));
  const targetH = Math.min(560, Math.max(110, parseInt(store.get("dock_card_h", 212), 10) || 212));
  const avail = grid.clientWidth - 16; // grid padding 8px each side
  if (avail <= 0) {
    grid.style.setProperty("--card-w", `${targetW}px`);
    grid.style.setProperty("--card-h", `${targetH}px`);
    return;
  }
  const gap = 8;
  const cols = Math.max(1, Math.floor((avail + gap) / (targetW + gap)));
  const actualW = Math.floor((avail - (cols - 1) * gap) / cols);
  const actualH = Math.round(actualW * (targetH / targetW));
  grid.style.setProperty("--card-w", `${actualW}px`);
  grid.style.setProperty("--card-h", `${actualH}px`);
}

// ---------------- dock ----------------
function applyFilters() {
  fitCardColumns();
  const q = searchQuery.toLowerCase();
  filteredShips = ships.filter((s) =>
    (!q || s.name.toLowerCase().includes(q)) &&
    (selectedFaction === "All" || s.faction === selectedFaction) &&
    (selectedRarity === "All" || s.rarity === selectedRarity) &&
    (!favOnly || favorites.has(s.id)),
  );
  const order = new Map(ships.map((s, i) => [s.id, i]));
  filteredShips.sort((a, b) => {
    if (sortMode === 1) return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    if (sortMode === 2) return b.name.toLowerCase().localeCompare(a.name.toLowerCase());
    const fa = favorites.has(a.id) ? 0 : 1;
    const fb = favorites.has(b.id) ? 0 : 1;
    if (fa !== fb) return fa - fb;
    return (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0);
  });
  visibleCount = 0;
  $("grid").innerHTML = "";
  appendBatch();
  ensureFillViewport();
  $("dock-status").textContent = `${filteredShips.length} ships · ${downloadedShips.size} downloaded`;
}

function appendBatch() {
  const grid = $("grid");
  const slice = filteredShips.slice(visibleCount, visibleCount + BATCH);
  visibleCount += slice.length;
  for (const ship of slice) grid.appendChild(buildCard(ship));
}

// When the first batches already fill (or underfill) a tall/wide viewport,
// no scroll event ever fires to load more — keep appending until the
// content actually overflows the grid by a margin.
function ensureFillViewport() {
  const grid = $("grid");
  if (!grid || grid.clientHeight === 0) return;
  let guard = 0;
  while (visibleCount < filteredShips.length &&
         grid.scrollHeight <= grid.clientHeight + 200 &&
         guard++ < 50) {
    appendBatch();
  }
}

function buildCard(ship) {
  const skin = equippedSkin(ship);
  const color = RARITY_COLORS[ship.rarityId] || "#666";
  const card = document.createElement("div");
  card.className = "card";
  card.dataset.shipId = ship.id;
  card.style.borderColor = hexA(ship.rarityId === 6 ? "#ff4d4d" : color, 0.5);
  const stripBg = ship.rarityId === 6
    ? "linear-gradient(90deg, red, orange, yellow, green, blue, purple)"
    : color;
  card.innerHTML = `
    <img class="rarity-bg" src="${rarityBgAsset(ship)}" alt="" loading="lazy">
    <img class="art" alt="" loading="lazy">
    <img class="type-icon" src="assets/type_${ship.type}.png" alt="" onerror="this.style.display='none'">
    <div class="rarity-strip top" style="background:${stripBg}"></div>
    <div class="rarity-strip bottom" style="background:${stripBg}"></div>
    ${ship.rarityId === 6 ? '<div class="shine"></div>' : ""}
    <div class="name-plate">${escapeHtml(ship.name)}</div>
    ${favorites.has(ship.id) ? '<div class="fav-heart">♥</div>' : ""}
  `;
  const art = card.querySelector(".art");
  if (downloadedShips.has(ship.id)) {
    setImgWithFallback(art, `ship_data/${skin.id}/shipyard.png`, [...skin.shipyardUrls, skin.iconUrl]);
  } else {
    chainImage(art, [...skin.shipyardUrls, skin.iconUrl]);
  }
  card.addEventListener("click", () => openDetail(ship, card.querySelector(".art")));
  const heart = card.querySelector(".fav-heart");
  if (heart) {
    heart.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleFavorite(ship.id);
    });
  }
  return card;
}

function toggleFavorite(id) {
  if (favorites.has(id)) favorites.delete(id);
  else favorites.add(id);
  store.set("favorite_ship_ids", [...favorites]);
  applyFilters();
  const heart = document.querySelector(`.card[data-ship-id="${CSS.escape(id)}"] .fav-heart`);
  if (heart) {
    heart.classList.remove("fav-pop");
    void heart.offsetWidth;
    heart.classList.add("fav-pop");
  }
}

function buildFactionOptions() {
  const sel = $("faction-filter");
  const factions = [...new Set(ships.map((s) => s.faction).filter((f) => f && f !== "Unknown"))].sort();
  sel.innerHTML = `<option value="All">All factions</option>` + factions.map((f) => `<option>${escapeHtml(f)}</option>`).join("");
}

// ---------------- detail ----------------
// Shared-element (FLIP) flight: clone the source image at its rect and
// animate it to the target element's rect, hiding the target meanwhile.
// Hero-style flight (mirrors the Flutter app's Hero transition): the
// destination image rides a rect tween from source to target rect while
// crossfading into the real target element at the end.
let flightSeq = 0;

function flyImageFromRect(sourceRect, srcUrl, targetEl, fallbackSrc, retries = 0, durationMs = 350) {
  if (!targetEl) return;
  if (!sourceRect || !sourceRect.width) { targetEl.style.opacity = ""; targetEl.style.visibility = ""; return; }
  // Claim the flight slot first: invalidate any previous flight's timers
  // and remove its clone, so stale cleanups can never reveal the target
  // mid-flight or leave a ghost clone behind.
  const token = ++flightSeq;
  document.querySelectorAll(".flip-clone").forEach((c) => c.remove());
  const t = targetEl.getBoundingClientRect();
  if (!t.width) {
    // Hide with visibility (not just opacity): a leftover CSS animation on
    // the target (e.g. skin slide-in, replayed when its view is re-shown)
    // overrides inline opacity and would double-image under the clone.
    targetEl.classList.remove("slide-in-right", "slide-in-left", "painting-enter");
    targetEl.style.opacity = "0";
    targetEl.style.visibility = "hidden";
    setTimeout(() => { if (token === flightSeq) { targetEl.style.opacity = ""; targetEl.style.visibility = ""; } }, 2500);
    if (targetEl.tagName === "IMG") {
      if (targetEl.complete && targetEl.naturalWidth && retries < 5) {
        // Image already decoded but box not laid out yet: retry next frame.
        requestAnimationFrame(() => flyImageFromRect(sourceRect, srcUrl, targetEl, fallbackSrc, retries + 1, durationMs));
      } else {
        // Painting not loaded yet (zero-size box): retry the flight once it
        // loads — but only if this flight is still current AND the target
        // still wants this exact image. A skin/ship switch during the load
        // reuses the same <img>, whose next load event must not resurrect
        // the stale flight with the old ship's clone.
        targetEl.addEventListener("load", () => {
          if (token !== flightSeq) return;
          const cur = targetEl.currentSrc || targetEl.src || "";
          const idMatch = String(srcUrl || "").match(/\/(?:ship_data|skin)\/(\d+)\//);
          if (idMatch && !cur.includes(`/${idMatch[1]}/`)) return;
          flyImageFromRect(sourceRect, srcUrl, targetEl, fallbackSrc, 0, durationMs);
        }, { once: true });
      }
    }
    return;
  }
  const clone = document.createElement("img");
  clone.src = srcUrl;
  if (fallbackSrc && fallbackSrc !== srcUrl) {
    clone.onerror = () => { clone.onerror = null; clone.src = fallbackSrc; };
  }
  clone.className = "flip-clone";
  const fit = getComputedStyle(targetEl).objectFit;
  Object.assign(clone.style, {
    left: `${sourceRect.left}px`, top: `${sourceRect.top}px`,
    width: `${sourceRect.width}px`, height: `${sourceRect.height}px`,
    objectFit: fit === "contain" ? "contain" : "cover", objectPosition: "top center",
  });
  document.body.appendChild(clone);
  // Target stays fully hidden until the clone lands on it, then the real
  // element appears exactly as the clone is removed ("creates" the card).
  // Visibility + stripping animation classes: CSS animations override
  // inline opacity, and Chromium replays a finished slide-in when the
  // view is re-displayed — that was the double-image during flights.
  targetEl.classList.remove("slide-in-right", "slide-in-left", "painting-enter");
  targetEl.style.opacity = "0";
  targetEl.style.visibility = "hidden";
  requestAnimationFrame(() => {
    clone.style.transition = `left ${durationMs}ms cubic-bezier(.25,.46,.45,.94), top ${durationMs}ms cubic-bezier(.25,.46,.45,.94), width ${durationMs}ms cubic-bezier(.25,.46,.45,.94), height ${durationMs}ms cubic-bezier(.25,.46,.45,.94)`;
    clone.style.left = `${t.left}px`;
    clone.style.top = `${t.top}px`;
    clone.style.width = `${t.width}px`;
    clone.style.height = `${t.height}px`;
  });
  setTimeout(() => {
    if (token !== flightSeq) return;
    clone.remove();
    targetEl.style.transition = "";
    // Only reveal once the target's REAL image has loaded. If it is still
    // downloading (slow remote painting), stay hidden and reveal on load —
    // revealing on a timer would flash whatever bitmap was there before.
    if (targetEl.tagName === "IMG" && !(targetEl.complete && targetEl.naturalWidth)) {
      targetEl.addEventListener("load", () => { if (token === flightSeq) { targetEl.style.opacity = ""; targetEl.style.visibility = ""; } }, { once: true });
      setTimeout(() => { if (token === flightSeq) { targetEl.style.opacity = ""; targetEl.style.visibility = ""; } }, 2500);
    } else {
      targetEl.style.opacity = "";
      targetEl.style.visibility = "";
    }
  }, durationMs + 30);
}

let detailLeaving = false;

// Reverse flip-out of the skin cards (last-to-first) when leaving the
// detail page — deliberately fast/snappy; returns how long the exit
// should wait before switching.
function flipOutSkins() {
  const list = $("skin-list");
  if (!list) return 0;
  const items = [...list.querySelectorAll(".skin-item")];
  if (!items.length) return 0;
  list.classList.add("flip-out");
  items.forEach((el, i) => {
    el.style.animationDelay = `${Math.min((items.length - 1 - i) * 12, 180)}ms`;
  });
  return Math.min(Math.max(items.length - 1, 0) * 12, 180) + 240;
}

function flipInSkins() {
  const list = $("skin-list");
  if (!list) return;
  const items = [...list.querySelectorAll(".skin-item")];
  list.classList.add("flip-in");
  items.forEach((el, i) => { el.style.animationDelay = `${Math.min(i * 110, 1200)}ms`; });
  clearTimeout(list._flipTimer);
  list._flipTimer = setTimeout(() => {
    list.classList.remove("flip-in");
    items.forEach((el) => { el.style.animationDelay = ""; });
  }, Math.min(items.length * 110, 1200) + 850);
}

// Single-line skin labels: if a name is wider than its label, ticker-scroll
// it right-to-left (pausing at both ends) so the full text is revealed.
// Endless loop carousel: DOM order is [last2 clones, ...skins, first2
// clones] so selection can wrap without blank ends. `carouselState`
// tracks the virtual index; the real (non-clone) thumb is always the
// selected one, and clones let the strip wrap seamlessly.
let carouselSelIdx = 0;
const LEAD_CLONES = 3; // leading clones in the strip (see buildLoopClones)

function applyThumbTo(img, skin, ship, cache) {
  const cached = cache.get(skin.id);
  if (cached && cached.done) {
    img.src = cached.src; // already decoded — instant
  } else if (cached) {
    cached.subs.push((src) => { img.src = src; });
  } else if (downloadedShips.has(ship.id)) {
    setImgWithFallback(img, `ship_data/${skin.id}/shipyard.png`, [...skin.shipyardUrls, skin.iconUrl]);
  } else {
    chainImage(img, [...skin.shipyardUrls, skin.iconUrl]);
  }
}

function buildLoopClones() {
  const list = $("skin-list");
  if (!list) return;
  list.querySelectorAll(".skin-item.clone").forEach((c) => c.remove());
  const reals = [...list.querySelectorAll(".skin-item:not(.clone)")];
  // Fewer than 3 skins: no loop clones (the wrap/offset math needs 3 per
  // side). Short-list mode centers the real thumbs and shows one dot per skin.
  const shortList = reals.length < 3;
  list.classList.toggle("short-list", shortList);
  if (shortList) return;
  const ship = currentShip;
  const cache = ship ? shipThumbCache(ship) : null;
  const mkClone = (src) => {
    const c = src.cloneNode(true);
    c.classList.add("clone");
    c.classList.remove("selected");
    c.querySelectorAll("[id]").forEach((n) => n.removeAttribute("id"));
    // Re-bind the thumbnail through the cache: cloneNode was taken before
    // async loads finished (cold cache) so the copied <img> may have no src.
    if (ship && cache) {
      const nm = c.querySelector(".skin-name")?.textContent?.trim();
      const skin = ship.skins.find((s) => s.name === nm);
      const img = c.querySelector("img");
      if (skin && img) { img.removeAttribute("src"); applyThumbTo(img, skin, ship, cache); }
    }
    return c;
  };
  // 3 clones each side so a wrap slide (±1) always shows 5 full thumbs:
  // strip reads [n-3, n-2, n-1, 0, 1, ..., n-1, 0, 1, 2].
  const LEAD = LEAD_CLONES;
  for (let k = LEAD; k >= 1; k--) {
    list.insertBefore(mkClone(reals[reals.length - k]), reals[0]);
  }
  for (let k = 0; k < LEAD; k++) {
    list.appendChild(mkClone(reals[k % reals.length]));
  }
}

function markCarouselEdges() {
  const list = $("skin-list");
  if (!list) return;
  const items = [...list.querySelectorAll(".skin-item")];
  if (list.classList.contains("short-list")) {
    // 1–2 skins: everything visible, centered by CSS, no edge fading.
    items.forEach((el) => {
      el.classList.add("in-window");
      el.classList.remove("edge-slot", "edge-left", "edge-right", "near-edge");
    });
    buildDots();
    return;
  }
  // Window follows the VIRTUAL position (carouselSelIdx, +3 leading clones)
  // — during a wrap slide the center slot holds a clone, so using the real
  // index here would mark the actually visible thumbs as out-of-window
  // (dimmed 0.45) for the whole slide before snapping.
  const centerPos = carouselSelIdx + LEAD_CLONES;
  items.forEach((el, pos) => {
    const d = pos - centerPos;
    el.classList.toggle("in-window", Math.abs(d) <= 2);
    el.classList.toggle("edge-slot", Math.abs(d) === 2);
    el.classList.toggle("edge-left", d === -2);
    el.classList.toggle("edge-right", d === 2);
    el.classList.toggle("near-edge", Math.abs(d) > 2);
  });
  buildDots();
}

// 7-dot track in a 5-dot window: at rest translateX(-17) shows dots 1..5
// with dot 3 glowing in the center. Called after markCarouselEdges.
function buildDots() {
  const dots = $("skin-dots");
  if (!dots) return;
  const list = $("skin-list");
  if (list?.classList.contains("short-list")) {
    // One dot per skin (1–2), the selected one lit.
    const n = currentShip ? currentShip.skins.length : 1;
    const mode = `short:${n}`;
    if (dots.dataset.mode !== mode) {
      dots.dataset.mode = mode;
      dots.innerHTML = `<div class="dots-short">${'<span class="dot"></span>'.repeat(n)}</div>`;
    }
    const sel = currentShip ? currentShip.skins.indexOf(selectedSkin) : 0;
    [...dots.querySelectorAll(".dot")].forEach((d, i) => d.classList.toggle("on", i === sel));
    return;
  }
  if (dots.dataset.mode !== "loop") {
    dots.dataset.mode = "loop";
    dots.innerHTML = `<div class="dots-win"><div class="dots-track">${'<span class="dot"></span>'.repeat(7)}</div></div>`;
    dots.querySelector(".dots-track").children[3].classList.add("on");
  }
}

// Slide the dots one slot in the travel direction, same 0.65s easing as the
// thumbnails: dir>0 (next) -> track moves left, dot 4 arrives at center;
// dir<0 (prev) -> track moves right, dot 2 arrives. The arriving dot glows
// (delayed slightly so it lights up as it lands); then the track snaps back
// to the identical centered look.
function slideDots(dir) {
  const dots = $("skin-dots");
  if (!dots) return;
  buildDots();
  // Short list: no sliding track — just move the lit dot (see buildDots).
  if ($("skin-list")?.classList.contains("short-list")) return;
  const track = dots.querySelector(".dots-track");
  if (!track) return;
  const ds = [...track.children];
  // finish any in-flight slide instantly
  clearTimeout(slideDots._t);
  track.classList.add("no-anim");
  track.style.transform = "translateX(-17px)";
  ds.forEach((d, i) => d.classList.toggle("on", i === 3));
  void track.offsetWidth;
  track.classList.remove("no-anim");

  const center = dir > 0 ? 4 : 2;
  const to = dir > 0 ? -34 : 0;
  ds.forEach((d, i) => d.classList.toggle("on", i === center));
  requestAnimationFrame(() => { track.style.transform = `translateX(${to}px)`; });
  slideDots._t = setTimeout(() => {
    track.classList.add("no-anim");
    track.style.transform = "translateX(-17px)";
    ds.forEach((d, i) => d.classList.toggle("on", i === 3));
    void track.offsetWidth;
    track.classList.remove("no-anim");
  }, 700);
}

// Center by VIRTUAL position: vpos can travel past the ends (through the
// clones), so wraps slide one step instead of sweeping the whole strip.
// `carouselSelIdx` is the virtual index; real skin = ((v % n) + n) % n.
function applyCarouselOffset() {
  const list = $("skin-list");
  if (!list) return;
  if (list.classList.contains("short-list")) {
    // 1–2 skins: centered by CSS (justify-content: center), no offset math.
    list.style.setProperty("--skin-offset", "0px");
    return;
  }
  const firstReal = list.querySelector(".skin-item:not(.clone)");
  const step = (firstReal?.offsetWidth || 104) + 8;
  // Real skin i sits at strip position i + LEAD_CLONES; to put virtual
  // position v in the center slot (2): offset = (2 - (v + LEAD)) * step.
  list.style.setProperty("--skin-offset", `${-(carouselSelIdx + LEAD_CLONES - 2) * step}px`);
}

function centerSkinItem(el, smooth = true, wrap = true) {
  const list = $("skin-list");
  if (!list || !el) return;
  const items = [...list.querySelectorAll(".skin-item:not(.clone)")];
  const idx = items.indexOf(el);
  if (idx < 0) return;
  if (list.classList.contains("short-list")) {
    // Short list: thumbs stay centered by CSS; just track the selection.
    carouselSelIdx = idx;
    applyCarouselOffset();
    return;
  }
  const n = items.length;
  let target = wrap ? nearestVirtual(idx) : idx;
  // The loop strip only has LEAD_CLONES clones each side, so a virtual
  // index outside [-1, n] would slide past them and show blank slots
  // (happens when several wheel steps land before the normalize timer).
  // Silently snap the CURRENT position to its identical real position
  // (no transition), then recompute the one-step target from there.
  if (wrap && (target < -1 || target > n)) {
    const curNorm = ((carouselSelIdx % n) + n) % n;
    list.classList.add("jump");
    carouselSelIdx = curNorm;
    applyCarouselOffset();
    markCarouselEdges();
    void list.offsetWidth; // commit the snapped position with transitions off
    list.classList.remove("jump");
    target = nearestVirtual(idx);
  }
  const norm = ((target % n) + n) % n;
  // Slide smoothly to the (possibly virtual/clone) position — including
  // through the wrap — then, once settled, jump to the identical real
  // thumb (transition held off) so state stays bounded. Painting and
  // strip change in the same frame sequence, so they stay in sync.
  carouselSelIdx = target;
  applyCarouselOffset();
  if (target !== norm) {
    clearTimeout(list._normT);
    list._normT = setTimeout(() => {
      // Only normalize if still on this virtual position (no newer move).
      if (carouselSelIdx !== target) return;
      carouselSelIdx = norm;
      list.classList.add("jump");
      applyCarouselOffset();
      markCarouselEdges(); // re-mark window for the real (normalized) pos
      void list.offsetWidth;
      requestAnimationFrame(() => requestAnimationFrame(() => list.classList.remove("jump")));
    }, 700);
  }
}

// Nearest virtual position equivalent to real index `idx` (keeps motion
// one step in the direction of travel instead of sweeping the strip).
function nearestVirtual(idx) {
  const list = $("skin-list");
  const n = list ? list.querySelectorAll(".skin-item:not(.clone)").length : 0;
  if (!n) return idx;
  let v = idx;
  while (v - carouselSelIdx > n / 2) v -= n;
  while (carouselSelIdx - v > n / 2) v += n;
  return v;
}

// Snap the strip so the currently selected skin sits in the center slot.
function snapCarouselToSelected() {
  const list = $("skin-list");
  if (!list) return;
  const sel = list.querySelector(".skin-item.selected");
  if (sel) centerSkinItem(sel);
}

// Normalize virtual position back into [0, n) by jumping (no animation)
// the strip by whole loops — visually identical, keeps numbers bounded.
// MUST use the jump (transition:none) class: normalizing with the CSS
// transition active would animate the strip across the whole loop.
function normalizeCarouselVirtual() {
  const list = $("skin-list");
  if (!list) return;
  const n = list.querySelectorAll(".skin-item:not(.clone)").length;
  if (!n) return;
  const norm = ((carouselSelIdx % n) + n) % n;
  if (norm !== carouselSelIdx) {
    carouselSelIdx = norm;
    list.classList.add("jump");
    applyCarouselOffset();
    markCarouselEdges();
    void list.offsetWidth;
    requestAnimationFrame(() => requestAnimationFrame(() => list.classList.remove("jump")));
  }
}

function fitSkinNames() {
  document.querySelectorAll(".skin-name").forEach((nameEl) => {
    const span = nameEl.querySelector("span");
    if (!span) return;
    nameEl.classList.remove("marquee");
    span.style.animationDuration = "";
    const avail = nameEl.clientWidth - 12; // label padding 6px each side
    const textW = span.scrollWidth;
    if (avail > 40 && textW > avail) {
      const dx = -(textW - avail);
      nameEl.style.setProperty("--marquee-dx", `${dx}px`);
      span.style.animationDuration = `${Math.min(8, Math.max(3, 2.2 + (textW - avail) / 28)).toFixed(2)}s`;
      nameEl.classList.add("marquee");
    }
  });
}

// Animated page switch: current view slides/fades out, next slides/fades in.
// dir=1 = forward (exit left, enter from right); dir=-1 = back.
// Exit-only switch for reverse shared-element flights: fade/slide the
// current view out, swap instantly (no enter transform on the destination,
// so the flight's landing rect is final and pixel-exact), then callback.
function showViewExitOnly(name, dir = -1, onSwitched, exitMs = 200) {
  const current = document.querySelector(".view:not(.hidden)");
  const next = $(`${name}-view`);
  if (!current || current === next) { showView(name); onSwitched?.(); return; }
  const exitAnim = current.animate(
    [{ opacity: 1, transform: "translateX(0)" }, { opacity: 0, transform: `translateX(${-14 * dir}px)` }],
    { duration: exitMs, easing: "ease-in", fill: "forwards" },
  );
  setTimeout(() => {
    exitAnim.cancel();
    current.style.opacity = "";
    current.style.transform = "";
    showView(name);
    onSwitched?.();
  }, exitMs);
}

function showViewAnimated(name, dir = 1) {
  const current = document.querySelector(".view:not(.hidden)");
  const next = $(`${name}-view`);
  if (!current || current === next) { showView(name); return; }
  const exitAnim = current.animate(
    [{ opacity: 1, transform: "translateX(0)" }, { opacity: 0, transform: `translateX(${-14 * dir}px)` }],
    { duration: 200, easing: "ease-in", fill: "forwards" },
  );
  setTimeout(() => {
    exitAnim.cancel();
    showView(name);
    next.animate(
      [{ opacity: 0, transform: `translateX(${14 * dir}px)` }, { opacity: 1, transform: "translateX(0)" }],
      { duration: 320, easing: "cubic-bezier(.22,.61,.36,1)", fill: "forwards" },
    );
  }, 200);
}

async function setSkinBackground(ship, skin, imgEl) {
  if (!imgEl || !ship || !skin) return;
  imgEl.removeAttribute("src"); // never keep showing the previous skin's bg
  imgEl.classList.remove("skin-bg");
  const mid = getModelIdForSkin(skin);
  const base = serverBase || (await ensureServer());
  imgEl.style.display = "block";
  // Fallback matches the Android app: rarity-letter background by ship rarity.
  imgEl.onerror = () => { imgEl.onerror = null; imgEl.src = detailBackgroundFor(ship); };
  imgEl.src = base && mid ? `${base}live2d/${mid}/background.png` : detailBackgroundFor(ship);
  if (base && mid) imgEl.classList.add("skin-bg");
}

function openDetail(ship, sourceImg) {
  detailLeaving = false;
  const sourceRect = sourceImg ? sourceImg.getBoundingClientRect() : null;
  const sourceSrc = sourceImg ? (sourceImg.currentSrc || sourceImg.src) : null;
  currentShip = ship;
  selectedSkin = equippedSkin(ship);
  // Hide the painting BEFORE switching views so it never flashes at its
  // final position before the flight clone arrives.
  $("detail-painting").classList.remove("slide-in-right", "slide-in-left", "painting-enter");
  $("detail-painting").style.opacity = "0";
  $("detail-painting").style.visibility = "hidden";
  showView("detail");
  $("stage-actions-panel")?.classList.add("hidden");
  $("voice-collapse")?.classList.remove("open");
  // Reset strip position first (previous ship's offset must not persist),
  // then build + center the equipped skin instantly.
  const skinListEl0 = $("skin-list");
  carouselSelIdx = ship.skins.indexOf(selectedSkin);
  if (skinListEl0) skinListEl0.style.setProperty("--skin-offset", "0px");
  renderDetail();
  flipInSkins();
  // Start with the equipped (selected) skin centered below the painting.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const list = $("skin-list");
    if (list) list.classList.add("jump");
    snapCarouselToSelected();
    markCarouselEdges();
    setTimeout(() => {
      snapCarouselToSelected();
      markCarouselEdges();
      if (list) requestAnimationFrame(() => list.classList.remove("jump"));
    }, 300);
  }));
  if (sourceRect && sourceRect.width) {
    const skin = selectedSkin;
    const paintingSrc = downloadedShips.has(ship.id) && serverBase
      ? `${serverBase}ship_data/${skin.id}/painting.png`
      : skin.paintingUrl;
    requestAnimationFrame(() => flyImageFromRect(sourceRect, paintingSrc, $("detail-painting"), sourceSrc));
  }
}

// ---- Skin thumbnail cache ----------------------------------------------
// renderDetail() rebuilds the carousel on every skin change; without a
// cache each rebuild re-created <img loading="lazy"> nodes and had to
// re-fetch/decode the thumbnails (slow when scrolling fast). Preload all
// of a ship's thumbs once into decoded Image objects and reuse the URL.
const thumbCacheByShip = new Map(); // shipId -> Map(skinId -> {done, src, subs})

function shipThumbCache(ship) {
  let cache = thumbCacheByShip.get(ship.id);
  if (!cache) { cache = new Map(); thumbCacheByShip.set(ship.id, cache); }
  return cache;
}

function ensureShipThumbs(ship) {
  const cache = shipThumbCache(ship);
  for (const skin of ship.skins) {
    if (cache.has(skin.id)) continue;
    const entry = { done: false, src: null, subs: [] };
    cache.set(skin.id, entry);
    const urls = downloadedShips.has(ship.id)
      ? [localUrl(`ship_data/${skin.id}/shipyard.png`), ...skin.shipyardUrls, skin.iconUrl].filter(Boolean)
      : [...skin.shipyardUrls, skin.iconUrl];
    let i = 0;
    const tryNext = () => {
      if (i >= urls.length) return;
      const url = urls[i++];
      const im = new Image();
      im.onload = () => {
        entry.src = url; entry.done = true;
        for (const fn of entry.subs) { try { fn(url); } catch {} }
        entry.subs = [];
      };
      im.onerror = tryNext;
      im.src = url;
    };
    tryNext();
  }
  // keep only the ~12 most recently viewed ships in memory
  while (thumbCacheByShip.size > 12) {
    const oldest = thumbCacheByShip.keys().next().value;
    thumbCacheByShip.delete(oldest);
  }
  return cache;
}

function renderDetail() {
  const ship = currentShip;
  $("detail-title").textContent = ship.name;
  $("detail-fav").textContent = favorites.has(ship.id) ? "♥" : "♡";
  $("detail-fav").classList.toggle("active", favorites.has(ship.id));

  const painting = $("detail-painting");
  // NOTE: do not strip slide classes here — selectSkinByIndex adds them
  // right after renderDetail() on the same element, and stripping here
  // (on later renders) cancels the in-flight slide.
  setImgWithFallback(painting, `ship_data/${selectedSkin.id}/painting.png`, selectedSkin.paintingUrl);
  setSkinBackground(ship, selectedSkin, $("detail-bg"));

  // Meta chips removed in the redesign (rarity/faction/level not shown).

  const skinList = $("skin-list");
  skinList.classList.remove("flip-in", "flip-out");
  skinList.innerHTML = "";
  const thumbCache = ensureShipThumbs(ship);
  for (const skin of ship.skins) {
    const el = document.createElement("div");
    el.className = "skin-item" +
      (skin.id === selectedSkin.id ? " selected" : "") +
      (skin.id === ship.equippedSkinId ? " equipped" : "");
    // L2D badge: quick way to see which skins have a Live2D model.
    const hasL2d = !!getModelIdForSkin(skin);
    el.innerHTML = `<img alt="">${hasL2d ? '<span class="l2d-badge">L2D</span>' : ""}<div class="skin-name"><span>${escapeHtml(skin.name)}</span></div>`;
    el.title = hasL2d ? `${skin.name} · Live2D` : skin.name;
    const img = el.querySelector("img");
    applyThumbTo(img, skin, ship, thumbCache);
    // Click (delegated below, incl. clones) selects this skin.
    el.addEventListener("dblclick", () => equipSkin(skin));
    skinList.appendChild(el);
  }
  document.querySelector(".equip-hint")?.remove();
  const equipHint = document.createElement("div");
  equipHint.className = "equip-hint";
  equipHint.style.cssText = "font-size:11px;color:var(--dim);margin-top:6px";
  equipHint.textContent = "Click a skin to preview · EQUIP button or double-click to equip";
  skinList.after(equipHint);

  const isDownloaded = downloadedShips.has(ship.id);
  $("download-btn").textContent = isDownloaded ? "DATA DOWNLOADED ✓" : "DOWNLOAD SHIP DATA";
  $("download-btn").disabled = isDownloaded;
  $("delete-btn").classList.toggle("hidden", !isDownloaded);

  const modelId = getModelIdForSkin(selectedSkin);
  $("inspect-l2d-btn").classList.toggle("hidden", !modelId);

  const equipBtn = $("equip-btn");
  const isEq = selectedSkin.id === ship.equippedSkinId;
  equipBtn.textContent = isEq ? "✓ EQUIPPED" : "EQUIP SKIN";
  equipBtn.classList.toggle("equipped", isEq);
  $("inspect-l2d-btn").textContent = modelId ? `▶ LIVE2D (${modelId})` : "▶ LIVE2D";

  renderVoicelines();
  buildLoopClones();
  requestAnimationFrame(() => { fitSkinNames(); markCarouselEdges(); });
}

function equipSkin(skin) {
  currentShip.equippedSkinId = skin.id;
  store.set(`skin_${currentShip.id}`, skin.id);
  renderDetail();
  applyFilters();
  toast(`${skin.name} equipped`);
}

async function fetchVoicelineIndex() {
  if (!voiceIndexPromise) {
    voiceIndexPromise = fetch(`${FERNANDO}/voiceline.json`).then((r) => r.json()).catch(() => ({}));
  }
  return voiceIndexPromise;
}

async function getVoiceTexts(ship) {
  if (voiceTextsCache.has(ship.id)) return voiceTextsCache.get(ship.id);
  let texts = new Map();
  const base = await ensureServer();
  if (base && downloadedShips.has(ship.id)) {
    try {
      const r = await fetch(`${base}ship_data/${ship.id}/voicelines.json`);
      if (r.ok) texts = new Map(Object.entries(await r.json()));
    } catch { /* fall through */ }
  }
  if (texts.size === 0) {
    try {
      const data = await fetchVoicelineIndex();
      const entry = data?.[ship.id];
      if (entry && typeof entry === "object") {
        for (const [k, v] of Object.entries(entry)) {
          if (v && typeof v === "object") texts.set(k, String(v.Line ?? v.line ?? v.TEXT ?? v.text ?? ""));
        }
      }
    } catch { /* offline */ }
  }
  voiceTextsCache.set(ship.id, texts);
  return texts;
}

function humanizeKey(key) {
  return key.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

async function renderVoicelines() {
  const list = $("voiceline-list");
  list.innerHTML = "";
  if (!currentShip) return;
  const texts = await getVoiceTexts(currentShip);
  if (currentShip !== ships.find((s) => s.id === currentShip.id)) return;
  if (texts.size === 0) {
    list.innerHTML = `<div style="color:var(--dim);font-size:12px">No voicelines found (needs internet once).</div>`;
    return;
  }
  for (const [key, line] of texts) {
    const row = document.createElement("button");
    row.className = "voice-row";
    row.innerHTML = `<span class="voice-key">${escapeHtml(humanizeKey(key))}</span><span class="voice-text">${escapeHtml(line)}</span>`;
    row.addEventListener("click", () => playVoice(currentShip, key, row));
    list.appendChild(row);
  }
}

const VOICE_ALIASES = {
  touch_1: ["touch_head", "headtouch"],
  touch_head: ["headtouch", "touch_1"],
  headtouch: ["touch_head"],
  touch_2: ["touch_body", "touch"],
  touch_body: ["touch", "touch_2"],
  touch: ["touch_body", "touch_2"],
  touch_special: ["touch2"],
  touch2: ["touch_special"],
};

async function playVoice(ship, key, rowEl = null, subtitleEl = null) {
  const texts = await getVoiceTexts(ship);
  let actualKey = key;
  if (!texts.has(actualKey)) {
    const alias = (VOICE_ALIASES[key] || []).find((k) => texts.has(k));
    if (alias) actualKey = alias;
    else return false;
  }
  const base = await ensureServer();
  const useLocal = base && downloadedShips.has(ship.id);
  audioEl.src = useLocal
    ? `${base}ship_data/${ship.id}/audio/${actualKey}.ogg`
    : `${FERNANDO}/audio/voiceline/${ship.id}/${actualKey}.ogg`;
  audioEl.volume = volume;
  if (rowEl) rowEl.classList.add("playing");
  if (subtitleEl) {
    subtitleEl.textContent = texts.get(actualKey) || "";
    subtitleEl.classList.remove("hidden");
  }
  audioEl.onended = () => {
    if (rowEl) rowEl.classList.remove("playing");
    if (subtitleEl) subtitleEl.classList.add("hidden");
  };
  try {
    await audioEl.play();
    return true;
  } catch {
    if (rowEl) rowEl.classList.remove("playing");
    if (subtitleEl) subtitleEl.classList.add("hidden");
    return false;
  }
}

async function downloadShipData() {
  const ship = currentShip;
  if (!ship || downloadedShips.has(ship.id)) return;
  const status = $("download-status");
  $("download-btn").disabled = true;
  status.textContent = "Downloading ship data… (images, Live2D, voices)";
  const items = [];
  for (const skin of ship.skins) {
    items.push({ url: `${FERNANDO}/images/skin/${skin.id}/painting.png`, rel: `ship_data/${skin.id}/painting.png` });
    items.push({ url: `${FERNANDO}/images/skin/${skin.id}/shipyard.png`, rel: `ship_data/${skin.id}/shipyard.png` });
  }
  try {
    const data = await fetchVoicelineIndex();
    const entry = data?.[ship.id];
    const texts = {};
    if (entry && typeof entry === "object") {
      for (const [k, v] of Object.entries(entry)) {
        items.push({ url: `${FERNANDO}/audio/voiceline/${ship.id}/${k}.ogg`, rel: `ship_data/${ship.id}/audio/${k}.ogg` });
        if (v && typeof v === "object") texts[k] = String(v.Line ?? v.line ?? v.TEXT ?? v.text ?? "");
      }
    }
    const failed = await invoke("download_files", { items });
    if (Object.keys(texts).length) {
      await invoke("write_text_file", { rel: `ship_data/${ship.id}/voicelines.json`, content: JSON.stringify(texts) });
      voiceTextsCache.set(ship.id, new Map(Object.entries(texts)));
    }
    if (Array.isArray(failed) && failed.length) {
      status.textContent = `Downloaded with ${failed.length} failed file(s) — tap again later for missing ones.`;
    }
  } catch (e) {
    status.textContent = `Download error: ${e}`;
  }
  // Live2D models for every skin that has one
  const modelIds = [...new Set(ship.skins.map((s) => getModelIdForSkin(s)).filter(Boolean))];
  for (const mid of modelIds) {
    try {
      await invoke("download_l2d", { modelId: mid });
      const bg = l2dMap[mid]?.bg;
      if (bg) {
        await invoke("download_files", {
          items: [{ url: `${FERNANDO}/images/background/${bg}.png`, rel: `live2d/${mid}/background.png` }],
        });
      }
    } catch (e) {
      console.warn("L2D download failed", mid, e);
    }
  }
  downloadedShips.add(ship.id);
  thumbCacheByShip.delete(ship.id); // local files now take priority
  store.set("downloaded_ship_ids", [...downloadedShips]);
  status.textContent = "Ship data downloaded successfully!";
  toast("Ship data downloaded");
  renderDetail();
  applyFilters();
}

async function deleteShipData() {
  const ship = currentShip;
  if (!ship) return;
  const rels = [];
  for (const skin of ship.skins) {
    rels.push(`ship_data/${skin.id}`);
    const mid = getModelIdForSkin(skin);
    if (mid) rels.push(`live2d/${mid}`);
  }
  rels.push(`ship_data/${ship.id}`);
  await invoke("delete_paths", { rels });
  downloadedShips.delete(ship.id);
  thumbCacheByShip.delete(ship.id); // remote thumbs again
  store.set("downloaded_ship_ids", [...downloadedShips]);
  voiceTextsCache.delete(ship.id);
  $("download-status").textContent = "Data deleted.";
  renderDetail();
  applyFilters();
}

// ---------------- Live2D viewer ----------------
let pixiApp = null;
let currentModel = null;
let viewerShip = null;

function playMotion(name) {
  if (!currentModel) return;
  try {
    const r = currentModel.motion(name, 0, 3); // index 0, force priority
    if (r && r.catch) r.catch(() => {});
  } catch (e) {
    console.warn("motion failed", name, e);
  }
}

function fitModel() {
  if (!currentModel || !pixiApp) return;
  const container = $("pixi-container");
  if (container && (pixiApp.screen.width !== container.clientWidth || pixiApp.screen.height !== container.clientHeight)) {
    pixiApp.renderer.resize(container.clientWidth, container.clientHeight);
  }
  const intrinsicW = currentModel.width / (currentModel.scale.x || 1);
  const intrinsicH = currentModel.height / (currentModel.scale.y || 1);
  const s = Math.min(pixiApp.screen.width / intrinsicW, pixiApp.screen.height / intrinsicH) * 0.85;
  currentModel.scale.set(s);
  currentModel.x = pixiApp.screen.width / 2;
  currentModel.y = pixiApp.screen.height * 0.45;
}

function destroyModel() {
  if (pixiApp) {
    // Remove every model on stage (guards against duplicate-load races).
    for (const child of [...pixiApp.stage.children]) {
      pixiApp.stage.removeChild(child);
      child.destroy({ children: true });
    }
  }
  currentModel = null;
}

let l2dLoadToken = 0;

let inspectScale = 1, inspectTx = 0, inspectTy = 0, inspectDrag = null;

function applyInspectTransform() {
  $("inspect-img").style.transform =
    `translate(calc(-50% + ${inspectTx}px), calc(-50% + ${inspectTy}px)) scale(${inspectScale})`;
}

function resetInspectTransform() {
  inspectScale = 1;
  inspectTx = 0;
  inspectTy = 0;
  inspectDrag = null;
  const img = $("inspect-img");
  img.classList.remove("dragging");
  applyInspectTransform();
}

function openInspect() {
  if (!currentShip || !selectedSkin) return;
  const sourceEl = $("detail-painting");
  const sourceRect = sourceEl.getBoundingClientRect();
  const sourceSrc = sourceEl.currentSrc || sourceEl.src;
  resetInspectTransform();
  $("inspect-img").style.opacity = "0";
  $("inspect-img").style.visibility = "hidden";
  showView("inspect");
  $("inspect-title").textContent = `${currentShip.name} — ${selectedSkin.name}`;
  const img = $("inspect-img");
  img.removeAttribute("src"); // clear previous ship's picture before loading the new one
  setImgWithFallback(img, `ship_data/${selectedSkin.id}/painting.png`, selectedSkin.paintingUrl);
  setSkinBackground(currentShip, selectedSkin, $("inspect-bg"));
  $("inspect-view-l2d-btn").classList.toggle("hidden", !getModelIdForSkin(selectedSkin));
  let flown = false;
  const doFly = () => {
    if (flown) return;
    flown = true;
    // Navigated away before the painting loaded: don't fly into a hidden view.
    if ($("inspect-view").classList.contains("hidden")) { img.style.opacity = ""; img.style.visibility = ""; return; }
    flyImageFromRect(sourceRect, sourceSrc, img);
  };
  if (img.complete && img.naturalWidth) requestAnimationFrame(doFly);
  else {
    img.addEventListener("load", () => requestAnimationFrame(doFly), { once: true });
    setTimeout(() => {
      if (img.getBoundingClientRect().width) doFly();
      else if (img.complete && img.naturalWidth) { img.style.opacity = ""; img.style.visibility = ""; }
    }, 700);
  }
}

function handleHitAreas(areas) {
  if (!areas || !areas.length || !viewerShip) return;
  const area = String(areas[0]).toLowerCase();
  if (area.includes("head")) {
    playMotion("touch_head");
    playVoice(viewerShip, "touch_head", null, $("viewer-subtitle"));
  } else if (area.includes("special")) {
    playMotion("touch_special");
    playVoice(viewerShip, "touch_special", null, $("viewer-subtitle"));
  } else if (area.includes("body")) {
    playMotion("touch_body");
    playVoice(viewerShip, "touch_body", null, $("viewer-subtitle"));
  }
}

function onViewerTap(clientX, clientY) {
  if (!currentModel || !pixiApp || !viewerShip) return;
  const rect = pixiApp.view.getBoundingClientRect();
  const x = clientX - rect.left;
  const y = clientY - rect.top;
  let areas = [];
  try { areas = currentModel.hitTest(x, y) || []; } catch { areas = []; }
  if (!areas.length) {
    // Fallback zones from the model screen bounds: the real touch drawables
    // can be small, and tapping anywhere on the character should respond.
    const b = currentModel.getBounds();
    if (x < b.x || x > b.x + b.width || y < b.y || y > b.y + b.height) return;
    const relY = (y - b.y) / Math.max(1, b.height);
    areas = [relY < 0.32 ? "TouchHead" : relY < 0.82 ? "TouchBody" : "TouchSpecial"];
  }
  handleHitAreas(areas);
}

async function openLive2D(ship, skin) {
  const modelId = getModelIdForSkin(skin);
  if (!modelId) {
    toast("No Live2D for this skin");
    return;
  }
  const token = ++l2dLoadToken;
  viewerShip = ship;
  showView("viewer");
  $("viewer-title").textContent = `L2D: ${skin.name}`;
  $("viewer-loading").classList.remove("hidden");
  $("viewer-loading").textContent = `Downloading Live2D (${modelId})…`;
  $("motion-panel").innerHTML = "";
  $("viewer-subtitle").classList.add("hidden");

  try {
    await invoke("download_l2d", { modelId });
    const bg = l2dMap[modelId]?.bg;
    if (bg) {
      await invoke("download_files", {
        items: [{ url: `${FERNANDO}/images/background/${bg}.png`, rel: `live2d/${modelId}/background.png` }],
      });
    }
  } catch (e) {
    $("viewer-loading").textContent = `Failed to download Live2D data: ${e}`;
    return;
  }

  const base = await ensureServer();
  if (!base) {
    $("viewer-loading").textContent = "Local file server failed to start.";
    return;
  }

  // Background image behind the model (per-skin secretary bg, fallback rarity bg)
  const bgEl = $("viewer-bg");
  bgEl.style.display = "block";
  bgEl.onerror = () => { bgEl.onerror = null; bgEl.style.display = "none"; };
  bgEl.src = `${base}live2d/${modelId}/background.png`;

  try {
    const container = $("pixi-container");
    if (!pixiApp) {
      pixiApp = new PIXI.Application({ backgroundAlpha: 0, antialias: true, resizeTo: container });
      container.appendChild(pixiApp.view);
      pixiApp.view.addEventListener("pointerdown", (e) => onViewerTap(e.clientX, e.clientY));
    }
    destroyModel();
    const modelUrl = `${base}live2d/${modelId}/${modelId}.model3.json`;
    const loaded = await Live2DModel.from(modelUrl);
    if (token !== l2dLoadToken) {
      loaded.destroy({ children: true });
      return;
    }
    currentModel = loaded;
    currentModel.anchor.set(0.5, 0.5);
    pixiApp.stage.addChild(currentModel);
    fitModel();
    playMotion("idle");
    // Tap handling is done by the canvas pointerdown listener (see onViewerTap).

    // Motion chips from the model file
    try {
      const mj = await (await fetch(modelUrl)).json();
      const names = Object.keys(mj?.FileReferences?.Motions || {});
      const panel = $("motion-panel");
      panel.innerHTML = "";
      panel.classList.add("hidden");
      $("motion-toggle").classList.add("hidden");
      $("motion-toggle").classList.remove("open");
      for (const name of names) {
        const chip = document.createElement("button");
        chip.className = "motion-chip";
        chip.textContent = name;
        chip.addEventListener("click", () => {
          document.querySelectorAll(".motion-chip.active").forEach((c) => c.classList.remove("active"));
          chip.classList.add("active");
          try { currentModel?.internalModel?.motionManager?.stopAllMotions(); } catch {}
          playMotion(name);
        });
        panel.appendChild(chip);
      }
      if (names.length) $("motion-toggle").classList.remove("hidden");
    } catch { /* chips optional */ }

    $("viewer-loading").classList.add("hidden");
  } catch (e) {
    console.error(e);
    $("viewer-loading").textContent = `Failed to load Live2D model: ${e?.message || e}`;
  }
}

// ---------------- Secretary ----------------
let secretaryIndex = 0;
let editingSlot = 0;

function equippedShips() {
  return secretarySlots
    .map((id) => ships.find((s) => s.id === id))
    .filter(Boolean);
}

function renderSecretary() {
  const list = equippedShips();
  if (list.length === 0) {
    $("secretary-painting").removeAttribute("src");
    $("secretary-name").textContent = "No secretary set — tap ✎ to pick ships";
    $("secretary-dots").innerHTML = "";
    return;
  }
  secretaryIndex = Math.min(secretaryIndex, list.length - 1);
  const ship = list[secretaryIndex];
  const skin = equippedSkin(ship);
  $("secretary-name").textContent = ship.name;
  const bg = $("secretary-bg");
  bg.onerror = () => { bg.onerror = null; bg.src = rarityBgById(ship.rarityId); };
  bg.src = rarityBgById(ship.rarityId);
  const painting = $("secretary-painting");
  setImgWithFallback(painting, `ship_data/${skin.id}/painting.png`, skin.paintingUrl);
  $("secretary-dots").innerHTML = list.map((_, i) => `<span class="${i === secretaryIndex ? "on" : ""}"></span>`).join("");
}

function renderSlotGrid(query = "") {
  const grid = $("slot-grid");
  grid.innerHTML = "";
  const q = query.toLowerCase();
  for (const ship of ships) {
    if (q && !ship.name.toLowerCase().includes(q)) continue;
    const skin = equippedSkin(ship);
    const el = document.createElement("div");
    el.className = "slot-item";
    el.innerHTML = `<img alt="" loading="lazy"><div>${escapeHtml(ship.name)}</div>`;
    const img = el.querySelector("img");
    chainImage(img, [skin.iconUrl, ...skin.shipyardUrls]);
    el.addEventListener("click", () => {
      secretarySlots[editingSlot] = ship.id;
      store.set("secretary_slots", secretarySlots);
      $("slot-picker").classList.add("hidden");
      renderSecretary();
    });
    grid.appendChild(el);
  }
}

// ---------------- Backup ----------------
function dumpLocalStorage() {
  const obj = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    obj[k] = localStorage.getItem(k);
  }
  return JSON.stringify(obj);
}

async function exportBackup() {
  const status = $("backup-status");
  try {
    const dest = await save({
      defaultPath: "azur_lane_backup.zip",
      filters: [{ name: "Zip", extensions: ["zip"] }],
    });
    if (!dest) return;
    status.textContent = "Exporting…";
    await invoke("export_backup", { dest, prefsJson: dumpLocalStorage() });
    status.textContent = "Backup saved successfully!";
  } catch (e) {
    status.textContent = `Export failed: ${e}`;
  }
}

async function importBackup() {
  const status = $("backup-status");
  try {
    const src = await open({ filters: [{ name: "Zip", extensions: ["zip"] }], multiple: false });
    if (!src) return;
    status.textContent = "Importing…";
    const prefsJson = await invoke("import_backup", { src: String(src) });
    if (prefsJson) {
      const obj = JSON.parse(prefsJson);
      for (const [k, v] of Object.entries(obj)) localStorage.setItem(k, v);
    }
    status.textContent = "Data imported! Reloading…";
    setTimeout(() => location.reload(), 800);
  } catch (e) {
    status.textContent = `Import failed: ${e}`;
  }
}

// ---------------- init ----------------
function wireEvents() {
  $("dock-title").addEventListener("click", () => {
    if (ships.length) { renderSecretary(); showViewAnimated("secretary", 1); }
  });
  $("search").addEventListener("input", (e) => { searchQuery = e.target.value; applyFilters(); });
  $("faction-filter").addEventListener("change", (e) => { selectedFaction = e.target.value; applyFilters(); });
  $("rarity-filter").addEventListener("change", (e) => { selectedRarity = e.target.value; applyFilters(); });
  $("fav-btn").addEventListener("click", (e) => {
    favOnly = !favOnly;
    e.currentTarget.classList.toggle("active", favOnly);
    e.currentTarget.textContent = favOnly ? "♥" : "♡";
    applyFilters();
  });
  $("sort-btn").addEventListener("click", () => {
    sortMode = (sortMode + 1) % 3;
    toast(["Sort: default (favorites first)", "Sort: A–Z", "Sort: Z–A"][sortMode], 1500);
    applyFilters();
  });
  $("settings-btn").addEventListener("click", async () => {
    const gear = $("settings-btn");
    gear.classList.remove("spinning");
    void gear.offsetWidth;
    gear.classList.add("spinning");
    $("settings-modal").classList.remove("hidden");
    applyCardMode();
    try { $("storage-path").value = await invoke("get_storage_dir"); } catch { /* browser dev mode */ }
  });
  $("storage-browse").addEventListener("click", async () => {
    try {
      const picked = await open({ directory: true, multiple: false });
      if (picked) $("storage-path").value = String(picked);
    } catch (e) { $("storage-status").textContent = `Folder picker failed: ${e}`; }
  });
  $("storage-apply").addEventListener("click", async () => {
    const path = $("storage-path").value.trim();
    if (!path) return;
    const move = $("storage-move").checked;
    try {
      $("storage-status").textContent = move ? "Moving data to the new folder…" : "Switching folder…";
      const actual = await invoke("set_storage_dir", { path, moveData: move });
      store.set("custom_storage_dir", actual);
      const scanned = await invoke("scan_downloaded_ships");
      downloadedShips = new Set(scanned);
      store.set("downloaded_ship_ids", [...downloadedShips]);
      $("storage-status").textContent = `Using: ${actual} (${scanned.length} downloaded ships found)`;
      applyFilters();
      if (currentShip) renderDetail();
    } catch (e) {
      $("storage-status").textContent = `Failed: ${e}`;
    }
  });
  $("settings-close").addEventListener("click", () => $("settings-modal").classList.add("hidden"));
  $("update-btn")?.addEventListener("click", () => checkForUpdates(true));
  const vol = $("volume");
  vol.value = volume;
  vol.addEventListener("input", (e) => {
    volume = parseFloat(e.target.value);
    audioEl.volume = volume;
    store.set("volume", volume);
  });
  $("export-btn").addEventListener("click", exportBackup);
  $("import-btn").addEventListener("click", importBackup);

  $("card-mode").addEventListener("change", (e) => {
    store.set("dock_card_mode", e.target.value);
    applyCardMode();
  });
  for (const id of ["card-w", "card-h"]) {
    $(id).addEventListener("change", (e) => {
      const v = parseInt(e.target.value, 10);
      if (!Number.isNaN(v)) {
        store.set(id === "card-w" ? "dock_card_w" : "dock_card_h", v);
        applyCardMode();
      }
    });
  }

  const inspectImg = $("inspect-img");
  inspectImg.addEventListener("wheel", (e) => {
    e.preventDefault();
    const f = Math.exp(-e.deltaY * 0.0015);
    inspectScale = Math.min(6, Math.max(1, inspectScale * f));
    if (inspectScale <= 1) { inspectScale = 1; inspectTx = 0; inspectTy = 0; }
    applyInspectTransform();
  }, { passive: false });
  inspectImg.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    inspectDrag = { x: e.clientX - inspectTx, y: e.clientY - inspectTy };
    try { inspectImg.setPointerCapture(e.pointerId); } catch {}
    inspectImg.classList.add("dragging");
  });
  inspectImg.addEventListener("pointermove", (e) => {
    if (!inspectDrag) return;
    inspectTx = e.clientX - inspectDrag.x;
    inspectTy = e.clientY - inspectDrag.y;
    applyInspectTransform();
  });
  const endInspectDrag = () => { inspectDrag = null; inspectImg.classList.remove("dragging"); };
  inspectImg.addEventListener("pointerup", endInspectDrag);
  inspectImg.addEventListener("pointercancel", endInspectDrag);
  inspectImg.addEventListener("dblclick", resetInspectTransform);

  $("detail-back").addEventListener("click", () => {
    if (detailLeaving) return;
    detailLeaving = true;
    // Reverse shared-element flight: hide the dock card art up front, exit
    // the detail page, then fly the painting back into the card icon —
    // the card art only appears when the clone lands on it.
    // Voicelines collapse upward in reverse as we leave, and the skin
    // cards reverse-flip out (last-to-first) before the page switches.
    $("voice-collapse")?.classList.remove("open");
    const painting = $("detail-painting");
    const sourceRect = painting.getBoundingClientRect();
    const sourceSrc = painting.currentSrc || painting.src;
    const sid = currentShip?.id;
    const flipWaitMs = flipOutSkins();
    setTimeout(() => {
    applyFilters();
    const preArt = sid ? document.querySelector(`.card[data-ship-id="${CSS.escape(sid)}"] .art`) : null;
    if (preArt) { preArt.style.opacity = "0"; preArt.style.visibility = "hidden"; }
    showViewExitOnly("dock", -1, () => {
      // Deep-list ships aren't in the first rendered batch: append batches
      // until this ship's card exists, scroll it into view, then fly to it.
      let card = sid ? document.querySelector(`.card[data-ship-id="${CSS.escape(sid)}"]`) : null;
      let guard = 0;
      while (!card && visibleCount < filteredShips.length && guard++ < 100) {
        appendBatch();
        card = sid ? document.querySelector(`.card[data-ship-id="${CSS.escape(sid)}"]`) : null;
      }
      const art = card?.querySelector(".art");
      if (art && sourceRect.width) {
        art.style.opacity = "0";
        art.style.visibility = "hidden";
        // The grid was rebuilt while the dock was display:none, so its
        // column fitting (ResizeObserver) hasn't run yet — force it now
        // and measure the target next frame, or the flight lands on the
        // stale hidden-layout rect and the card jumps away underneath.
        fitCardColumns();
        card.scrollIntoView({ block: "center" });
        requestAnimationFrame(() => flyImageFromRect(sourceRect, sourceSrc, art, undefined, 0, 260));
      } else if (preArt) { preArt.style.opacity = ""; preArt.style.visibility = ""; }
    }, 140);
    }, flipWaitMs);
  });
  $("detail-fav").addEventListener("click", () => {
    toggleFavorite(currentShip.id);
    renderDetail();
    const btn = $("detail-fav");
    btn.classList.remove("fav-pop");
    void btn.offsetWidth;
    btn.classList.add("fav-pop");
  });
  // Skin carousel input: wheel steps the selection one skin at a time;
  // drag previews the shift, then steps by whole items on release.
  const skinListEl = $("skin-list");
  if (skinListEl) {
    const curShift = () => {
      const v = parseFloat(getComputedStyle(skinListEl).getPropertyValue("--skin-offset"));
      return Number.isFinite(v) ? v : 0;
    };
    const clampShift = (v) => {
      const items = skinListEl.querySelectorAll(".skin-item:not(.clone)").length;
      const step = 112; // 104 item + 8 gap
      // With 3 leading clones the offset spans from +1 step (wrap-left)
      // to -(n+1) steps (wrap-right).
      const min = -(Math.max(items, 1) + 1) * step;
      return Math.max(min, Math.min(step, v));
    };
    // Single selection path: update selectedSkin, then position the strip.
    // Single-step moves (±1) slide smoothly with the painting. Multi-slot
    // jumps snap the strip instantly (no sweeping through every thumb);
    // only the painting slides.
    const selectSkinByIndex = (targetIdx, dirHint) => {
      if (!currentShip) return;
      const n = currentShip.skins.length;
      const prevIdx = currentShip.skins.indexOf(selectedSkin);
      const next = ((targetIdx % n) + n) % n;
      if (next === prevIdx) return;
      let dir = dirHint;
      if (!dir) {
        const fwd = (next - prevIdx + n) % n;
        const back = n - fwd;
        dir = fwd <= back ? 1 : -1;
      }
      const dist = Math.min((next - prevIdx + n) % n, (prevIdx - next + n) % n);
      const multi = dist > 1;
      selectedSkin = currentShip.skins[next];
      renderDetail();
      // ONE path for every move (uniform): strip + painting start together
      // in the same frame. Adjacent/wrap (±1) slides smoothly; farther
      // jumps land the strip instantly (painting still slides/syncs).
      requestAnimationFrame(() => {
        const fresh = skinListEl.querySelectorAll(".skin-item:not(.clone)")[next];
        if (multi) {
          skinListEl.classList.add("jump");
          centerSkinItem(fresh, true, false); // snap straight to the real slot
          markCarouselEdges();
          void skinListEl.offsetWidth;
          clearTimeout(skinListEl._jumpT);
          skinListEl._jumpT = setTimeout(() => skinListEl.classList.remove("jump"), 600);
        } else {
          centerSkinItem(fresh);
          markCarouselEdges();
        }
        slideDots(dir);
        const painting = $("detail-painting");
        // Cancel any in-flight slide first so rapid steps can't stack
        // animations (which left the painting stuck at opacity 0).
        for (const a of painting.getAnimations()) {
          if (a.animationName?.includes("slide-in")) a.cancel();
        }
        painting.classList.remove("slide-in-right", "slide-in-left");
        painting.style.opacity = "";
        painting.style.visibility = "";
        void painting.offsetWidth;
        painting.classList.add(dir > 0 ? "slide-in-right" : "slide-in-left");
        painting.addEventListener("animationend", () => {
          painting.classList.remove("slide-in-right", "slide-in-left");
        }, { once: true });
      });
    };
    const stepSelection = (dir) => {
      if (!currentShip) return;
      const idx = currentShip.skins.indexOf(selectedSkin);
      selectSkinByIndex(idx + dir, dir);
    };
    // Wheel/drag steps advance one skin from the CURRENT selection so
    // rapid ticks (faster than a rAF) each move exactly one step.
    const stepVirtual = (dir) => {
      if (!currentShip) return;
      const n = currentShip.skins.length;
      const cur = currentShip.skins.indexOf(selectedSkin);
      const nextReal = ((cur + dir) % n + n) % n;
      selectSkinByIndex(nextReal, dir);
    };
    let drag = null;
    skinListEl.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      drag = { x: e.clientX, shift: curShift(), moved: false, item: e.target.closest?.(".skin-item") || null };
      skinListEl._downItem = drag.item;
      skinListEl._downXY = { x: e.clientX, y: e.clientY };
      skinListEl.classList.add("dragging", "drag-shift");
      try { skinListEl.setPointerCapture(e.pointerId); } catch {}
    });
    skinListEl.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x;
      if (Math.abs(dx) > 4) drag.moved = true;
      const v = clampShift(drag.shift + dx);
      skinListEl.style.setProperty("--skin-offset", `${v}px`);
    });
    const endDrag = () => {
      if (drag?.moved) {
        skinListEl._justDragged = true;
        setTimeout(() => { skinListEl._justDragged = false; }, 120);
        skinListEl.classList.remove("drag-shift");
        const steps = Math.round((drag.shift - curShift()) / 112);
        if (steps !== 0) stepVirtual(steps > 0 ? 1 : -1);
        else snapCarouselToSelected();
        // (centerSkinItem schedules the virtual→real normalize itself.)
      }
      drag = null;
      skinListEl.classList.remove("dragging", "drag-shift");
    };
    skinListEl.addEventListener("pointerup", endDrag);
    skinListEl.addEventListener("pointercancel", endDrag);
    skinListEl.addEventListener("click", (e) => {
      if (skinListEl._justDragged) { e.stopPropagation(); e.preventDefault(); skinListEl._justDragged = false; return; }
      let item = e.target?.closest?.(".skin-item") || null;
      if (!item) {
        // Pointer capture retargets clicks to the list; resolve by the
        // press coordinates recorded on pointerdown.
        const d = skinListEl._downItem;
        if (d && d.isConnected) item = d;
        else if (skinListEl._downXY) {
          const hit = document.elementFromPoint(skinListEl._downXY.x, skinListEl._downXY.y);
          item = hit?.closest?.(".skin-item") || null;
        }
      }
      skinListEl._downItem = null;
      skinListEl._downXY = null;
      if (!item || !currentShip) return;
      const reals = [...skinListEl.querySelectorAll(".skin-item:not(.clone)")];
      let idx = reals.indexOf(item);
      if (idx < 0) {
        // Clone click: identify the real skin by the thumb's name text
        // (robust regardless of clone insertion order).
        const nm = item.querySelector(".skin-name")?.textContent?.trim();
        idx = currentShip.skins.findIndex((s) => s.name === nm);
        if (idx < 0) return;
      }
      selectSkinByIndex(idx);
    }, true);
    let wheelAcc = 0;
    const onDetailWheel = (e) => {
      // Voiceline list keeps its own vertical scroll.
      if (e.target.closest("#voiceline-list")) return;
      e.preventDefault();
      e.stopPropagation();
      const d = Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      wheelAcc += d;
      if (Math.abs(wheelAcc) >= 40) {
        stepVirtual(wheelAcc > 0 ? 1 : -1);
        wheelAcc = 0;
        // (centerSkinItem schedules the virtual→real normalize itself.)
      }
      clearTimeout(skinListEl._wheelT);
      skinListEl._wheelT = setTimeout(() => { wheelAcc = 0; }, 180);
    };
    // Wheel ANYWHERE on the detail page steps the skin carousel.
    // Capture phase + dedupe: a wheel over the strip bubbles through both
    // listeners, which must only step once.
    const detailBodyEl = document.querySelector(".detail-body");
    if (detailBodyEl && !detailBodyEl._wheelWired) {
      detailBodyEl._wheelWired = true;
      detailBodyEl.addEventListener("wheel", onDetailWheel, { passive: false, capture: true });
    }
  }
  $("stage-actions-toggle")?.addEventListener("click", () => $("stage-actions-panel")?.classList.toggle("hidden"));
  $("voice-toggle")?.addEventListener("click", () => $("voice-collapse")?.classList.toggle("open"));
  $("download-btn").addEventListener("click", downloadShipData);
  $("delete-btn").addEventListener("click", deleteShipData);
  $("inspect-view-l2d-btn").addEventListener("click", () => {
    if (currentShip && selectedSkin) openLive2D(currentShip, selectedSkin);
  });
  $("detail-painting").addEventListener("click", openInspect);
  $("inspect-btn").addEventListener("click", openInspect);
  $("equip-btn").addEventListener("click", () => {
    if (currentShip && selectedSkin && selectedSkin.id !== currentShip.equippedSkinId) {
      equipSkin(selectedSkin);
    }
  });
  $("inspect-back").addEventListener("click", () => {
    const img = $("inspect-img");
    const sourceRect = img.getBoundingClientRect();
    const sourceSrc = img.currentSrc || img.src;
    if (currentShip) {
      // Only re-render if the detail painting isn't already this skin —
      // re-setting its src here would restart the load and race the flight.
      const curPainting = $("detail-painting");
      const curSrc = curPainting.currentSrc || curPainting.src || "";
      if (selectedSkin && !curSrc.includes(String(selectedSkin.id))) renderDetail();
      $("detail-painting").classList.remove("slide-in-right", "slide-in-left", "painting-enter");
  $("detail-painting").style.opacity = "0";
  $("detail-painting").style.visibility = "hidden";
    }
    // Seamless handoff: hide the inspect picture and switch views in the
    // same frame; the flight clone takes over at the exact same rect, so
    // there's no fading old picture and no blank gap.
    img.style.opacity = "0";
    img.style.visibility = "hidden";
    resetInspectTransform();
    img.removeAttribute("src");
    showView("detail");
    flyImageFromRect(sourceRect, sourceSrc, $("detail-painting"));
  });
  $("inspect-l2d-btn").addEventListener("click", () => {
    if (currentShip && selectedSkin) openLive2D(currentShip, selectedSkin);
  });

  $("motion-toggle").addEventListener("click", () => {
    const panel = $("motion-panel");
    const nowHidden = panel.classList.toggle("hidden");
    $("motion-toggle").classList.toggle("open", !nowHidden);
  });

  $("viewer-back").addEventListener("click", () => {
    destroyModel();
    audioEl.pause();
    if (viewerShip) { currentShip = viewerShip; selectedSkin = equippedSkin(viewerShip); renderDetail(); showViewAnimated("detail", -1); }
    else showViewAnimated("dock", -1);
  });

  $("secretary-back").addEventListener("click", () => showViewAnimated("dock", -1));
  $("secretary-prev").addEventListener("click", () => {
    const n = equippedShips().length;
    if (n > 1) { secretaryIndex = (secretaryIndex - 1 + n) % n; renderSecretary(); }
  });
  $("secretary-next").addEventListener("click", () => {
    const n = equippedShips().length;
    if (n > 1) { secretaryIndex = (secretaryIndex + 1) % n; renderSecretary(); }
  });
  $("secretary-painting").addEventListener("click", () => {
    const ship = equippedShips()[secretaryIndex];
    if (!ship) return;
    (async () => {
      const texts = await getVoiceTexts(ship);
      for (const key of ["touch_1", "touch_head", "touch_2", "login", "home"]) {
        if (texts.has(key) && await playVoice(ship, key, null, $("secretary-subtitle"))) break;
      }
    })();
  });
  $("secretary-edit").addEventListener("click", () => {
    editingSlot = Math.min(secretaryIndex, 5);
    $("slot-picker").classList.remove("hidden");
    renderSlotGrid($("slot-search").value);
  });
  $("slot-search").addEventListener("input", (e) => renderSlotGrid(e.target.value));

  // Infinite scroll via the grid's own scroll position. (The old sentinel
  // sat outside the scroll container, so it only ever fired once.)
  const gridEl = $("grid");
  gridEl.addEventListener("scroll", () => {
    if (visibleCount < filteredShips.length &&
        gridEl.scrollTop + gridEl.clientHeight >= gridEl.scrollHeight - 200) {
      appendBatch();
    }
  });

  window.addEventListener("resize", () => { fitModel(); requestAnimationFrame(() => fitModel()); });
  window.addEventListener("resize", () => { fitCardColumns(); fitSkinNames(); });
}

// Background update check (Tauri updater, GitHub Releases latest.json).
// On failure (offline, browser dev mode, no release yet) it stays silent.
// manual=true adds user-visible status (Settings > Check for Updates).
const UPDATE_ENDPOINTS = [
  "https://raw.githubusercontent.com/soleki/azurlane-card-images/main/latest.json",
  "https://github.com/soleki/azurlane-tauri/releases/latest/download/latest.json",
];

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)),
  ]);
}

async function checkForUpdates(manual = false) {
  const statusEl = $("update-status");
  const setStatus = (msg) => { if (manual && statusEl) statusEl.textContent = msg; };
  try {
    setStatus("Checking for updates…");
    let update = null;
    let lastErr = null;
    for (const ep of UPDATE_ENDPOINTS) {
      try {
        update = await withTimeout(check({ endpoints: [ep], timeout: 12000 }), 14000);
        if (update) break;
      } catch (e) { lastErr = e; }
    }
    if (!update && lastErr) throw lastErr;
    if (!update) {
      if (manual) { setStatus("You're on the latest version."); toast("App is up to date."); }
      return;
    }
    const ok = await dialogConfirm(
      `Version ${update.version} is available.\nDownload and install now?`,
      { title: "Update available", kind: "info" },
    );
    if (!ok) { setStatus(`Version ${update.version} available — press again to install.`); return; }
    let downloaded = 0;
    let total = 0;
    await update.downloadAndInstall((event) => {
      if (event.event === "Started") {
        total = event.data.contentLength || 0;
        setStatus("Downloading update…"); toast("Downloading update…");
      } else if (event.event === "Progress") {
        downloaded += event.data.chunkLength;
        if (total > 0) { const p = `${Math.round((downloaded / total) * 100)}%`; setStatus(`Downloading update… ${p}`); toast(`Downloading update… ${p}`, 1000); }
      } else if (event.event === "Finished") {
        setStatus("Installing update…"); toast("Installing update…");
      }
    });
    await relaunch();
  } catch (e) {
    console.warn("update check failed", e);
    if (manual) setStatus(`Update check failed: ${e?.message || e}`);
  }
}

async function init() {
  wireEvents();
  applyCardMode();
  // Refit card sizes when the grid width settles/changes (window creation
  // animation and resizes can otherwise leave a stale fit locked in).
  let lastGridW = 0;
  new ResizeObserver((entries) => {
    const w = entries[0].contentRect.width;
    if (Math.abs(w - lastGridW) < 1) return;
    lastGridW = w;
    fitCardColumns();
    ensureFillViewport();
  }).observe($("grid"));
  const savedStorage = store.get("custom_storage_dir", null);
  if (savedStorage) {
    try { await invoke("set_storage_dir", { path: savedStorage, moveData: false }); } catch { /* browser dev mode */ }
  }
  await ensureServer();
  try {
    l2dMap = await (await fetch("./data/l2d_map.json")).json();
  } catch { l2dMap = {}; }
  for (const [mid, info] of Object.entries(l2dMap)) {
    if (!l2dByDisplayName.has(info.name)) l2dByDisplayName.set(info.name, mid);
    if (info.skinId && !l2dBySkinId.has(String(info.skinId))) l2dBySkinId.set(String(info.skinId), mid);
  }
  try {
    const [skinList, shipJson] = await Promise.all([
      fetchJsonBundledOrRemote("ship_skin_list.json", `${FERNANDO}/ship_skin_list.json`),
      fetchJsonBundledOrRemote("ship.json", `${FERNANDO}/ship.json`),
    ]);
    const meta = buildMetadataMap(shipJson);
    ships = parseShips(skinList, meta);
  } catch (e) {
    $("dock-loading").textContent = `Failed to load ship data: ${e}`;
    return;
  }
  $("dock-loading").classList.add("hidden");
  buildFactionOptions();
  if (secretarySlots.every((s) => !s) && ships.length) {
    secretarySlots[0] = ships[0].id;
    store.set("secretary_slots", secretarySlots);
  }
  applyFilters();
  checkForUpdates();
}

init();
