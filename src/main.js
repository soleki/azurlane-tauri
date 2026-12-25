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
  const local = localRel ? localUrl(localRel) : null;
  if (local) {
    img.onerror = () => { img.onerror = null; img.src = remoteUrl; };
    img.src = local;
  } else {
    img.src = remoteUrl;
  }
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

function parseShips(skinList, metaMap) {
  const result = [];
  for (const group of skinList) {
    const skinsRaw = group?.skins;
    if (!Array.isArray(skinsRaw) || skinsRaw.length === 0) continue;
    const defaultSkin = skinsRaw.find((s) => s.type === "Default") || skinsRaw[0];
    const skins = skinsRaw.filter(Boolean).map((s) => ({
      id: String(s.id ?? "0"),
      name: s.name ?? "Unknown",
      shipyardUrl: skinUrl(s, "shipyard", "shipyard.png"),
      paintingUrl: skinUrl(s, "painting", "painting.png"),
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
  const letter = { 3: "n", 4: "e", 5: "s", 6: "u" }[rarityId] || "c";
  return `assets/backgrounds/${letter}.png`;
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
        : "Cards fixed at 170×212px — wider windows fit more per row.";
  }
  fitCardColumns();
}

// In fixed/custom modes, adjust the card width slightly so each row fills
// the grid width exactly — no blank strip on the right at any window size,
// while wider windows simply fit more columns of (near-)target-size cards.
function fitCardColumns() {
  const grid = $("grid");
  if (!grid) return;
  const mode = store.get("dock_card_mode", "fixed");
  if (mode === "responsive") return;
  const targetW = Math.min(420, Math.max(90, parseInt(store.get("dock_card_w", 170), 10) || 170));
  const targetH = Math.min(560, Math.max(110, parseInt(store.get("dock_card_h", 212), 10) || 212));
  const avail = grid.clientWidth - 16; // grid padding 8px each side
  if (avail <= 0) return;
  const gap = 5;
  const cols = Math.max(1, Math.floor((avail + gap) / (targetW + gap)));
  // Floor to whole pixels so the row never overflows by a sub-pixel and wraps early.
  const actualW = Math.floor((avail - (cols - 1) * gap) / cols);
  const actualH = actualW * (targetH / targetW);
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
  $("dock-status").textContent = `${filteredShips.length} ships · ${downloadedShips.size} downloaded`;
}

function appendBatch() {
  const grid = $("grid");
  const slice = filteredShips.slice(visibleCount, visibleCount + BATCH);
  visibleCount += slice.length;
  for (const ship of slice) grid.appendChild(buildCard(ship));
}

function buildCard(ship) {
  const skin = equippedSkin(ship);
  const color = RARITY_COLORS[ship.rarityId] || "#666";
  const card = document.createElement("div");
  card.className = "card";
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
    setImgWithFallback(art, `ship_data/${skin.id}/shipyard.png`, skin.shipyardUrl);
  } else {
    art.src = skin.shipyardUrl;
    art.onerror = () => { art.onerror = null; art.src = skin.iconUrl; };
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
}

function buildFactionOptions() {
  const sel = $("faction-filter");
  const factions = [...new Set(ships.map((s) => s.faction).filter((f) => f && f !== "Unknown"))].sort();
  sel.innerHTML = `<option value="All">All factions</option>` + factions.map((f) => `<option>${escapeHtml(f)}</option>`).join("");
}

// ---------------- detail ----------------
// Shared-element (FLIP) flight: clone the source image at its rect and
// animate it to the target element's rect, hiding the target meanwhile.
function flyImageFromRect(sourceRect, srcUrl, targetEl) {
  if (!sourceRect || !sourceRect.width || !targetEl) return;
  const t = targetEl.getBoundingClientRect();
  if (!t.width) return;
  const clone = document.createElement("img");
  clone.src = srcUrl;
  clone.className = "flip-clone";
  const fit = getComputedStyle(targetEl).objectFit;
  Object.assign(clone.style, {
    left: `${sourceRect.left}px`, top: `${sourceRect.top}px`,
    width: `${sourceRect.width}px`, height: `${sourceRect.height}px`,
    objectFit: fit === "contain" ? "contain" : "cover", objectPosition: "top center",
  });
  document.body.appendChild(clone);
  targetEl.style.visibility = "hidden";
  requestAnimationFrame(() => {
    clone.style.transition = "left .45s cubic-bezier(.22,.61,.36,1), top .45s cubic-bezier(.22,.61,.36,1), width .45s cubic-bezier(.22,.61,.36,1), height .45s cubic-bezier(.22,.61,.36,1)";
    clone.style.left = `${t.left}px`;
    clone.style.top = `${t.top}px`;
    clone.style.width = `${t.width}px`;
    clone.style.height = `${t.height}px`;
  });
  setTimeout(() => {
    targetEl.style.visibility = "";
    clone.remove();
  }, 480);
}

// Animated page switch: current view slides/fades out, next slides/fades in.
// dir=1 = forward (exit left, enter from right); dir=-1 = back.
function showViewAnimated(name, dir = 1) {
  const current = document.querySelector(".view:not(.hidden)");
  const next = $(`${name}-view`);
  if (!current || current === next) { showView(name); return; }
  const exitAnim = current.animate(
    [{ opacity: 1, transform: "translateX(0)" }, { opacity: 0, transform: `translateX(${-28 * dir}px)` }],
    { duration: 200, easing: "ease-in", fill: "forwards" },
  );
  setTimeout(() => {
    exitAnim.cancel();
    showView(name);
    next.animate(
      [{ opacity: 0, transform: `translateX(${28 * dir}px)` }, { opacity: 1, transform: "translateX(0)" }],
      { duration: 320, easing: "cubic-bezier(.22,.61,.36,1)", fill: "forwards" },
    );
  }, 200);
}

async function setSkinBackground(ship, skin, imgEl) {
  if (!imgEl || !ship || !skin) return;
  const mid = getModelIdForSkin(skin);
  const base = serverBase || (await ensureServer());
  imgEl.style.display = "block";
  imgEl.onerror = () => { imgEl.onerror = null; imgEl.src = rarityBgById(ship.rarityId); };
  imgEl.src = base && mid ? `${base}live2d/${mid}/background.png` : rarityBgById(ship.rarityId);
}

function openDetail(ship, sourceImg) {
  const sourceRect = sourceImg ? sourceImg.getBoundingClientRect() : null;
  const sourceSrc = sourceImg ? (sourceImg.currentSrc || sourceImg.src) : null;
  currentShip = ship;
  selectedSkin = equippedSkin(ship);
  showView("detail");
  renderDetail();
  if (sourceRect && sourceRect.width) {
    requestAnimationFrame(() => flyImageFromRect(sourceRect, sourceSrc, $("detail-painting")));
  }
}

function renderDetail() {
  const ship = currentShip;
  $("detail-title").textContent = ship.name;
  $("detail-fav").textContent = favorites.has(ship.id) ? "♥" : "♡";
  $("detail-fav").classList.toggle("active", favorites.has(ship.id));

  const painting = $("detail-painting");
  setImgWithFallback(painting, `ship_data/${selectedSkin.id}/painting.png`, selectedSkin.paintingUrl);
  setSkinBackground(ship, selectedSkin, $("detail-bg"));

  const rarityColor = RARITY_COLORS[ship.rarityId] || "#999";
  $("detail-meta").innerHTML = `
    <span class="meta-chip" style="color:${rarityColor};border-color:${rarityColor}">${escapeHtml(ship.rarity.toUpperCase())}</span>
    <span class="meta-chip">${escapeHtml(ship.faction)}</span>
    <span class="meta-chip">Lv.100</span>
  `;

  const skinList = $("skin-list");
  skinList.innerHTML = "";
  for (const skin of ship.skins) {
    const el = document.createElement("div");
    el.className = "skin-item" +
      (skin.id === selectedSkin.id ? " selected" : "") +
      (skin.id === ship.equippedSkinId ? " equipped" : "");
    el.innerHTML = `<img alt="" loading="lazy"><div class="skin-name">${escapeHtml(skin.name)}</div>`;
    const img = el.querySelector("img");
    if (downloadedShips.has(ship.id)) {
      setImgWithFallback(img, `ship_data/${skin.id}/shipyard.png`, skin.shipyardUrl);
    } else {
      img.src = skin.shipyardUrl;
      img.onerror = () => { img.onerror = null; img.src = skin.iconUrl; };
    }
    el.addEventListener("click", () => {
      const prevIdx = ship.skins.indexOf(selectedSkin);
      const idx = ship.skins.indexOf(skin);
      selectedSkin = skin;
      renderDetail();
      if (idx !== prevIdx) {
        const painting = $("detail-painting");
        painting.classList.remove("slide-in-right", "slide-in-left");
        void painting.offsetWidth;
        painting.classList.add(idx > prevIdx ? "slide-in-right" : "slide-in-left");
      }
    });
    el.addEventListener("dblclick", () => equipSkin(skin));
    skinList.appendChild(el);
  }
  document.querySelector(".equip-hint")?.remove();
  const equipHint = document.createElement("div");
  equipHint.className = "equip-hint";
  equipHint.style.cssText = "font-size:11px;color:var(--dim);margin-top:6px";
  equipHint.textContent = "Click a skin to preview · double-click to equip";
  skinList.after(equipHint);

  const isDownloaded = downloadedShips.has(ship.id);
  $("download-btn").textContent = isDownloaded ? "DATA DOWNLOADED ✓" : "DOWNLOAD SHIP DATA";
  $("download-btn").disabled = isDownloaded;
  $("delete-btn").classList.toggle("hidden", !isDownloaded);

  const modelId = getModelIdForSkin(selectedSkin);
  $("inspect-l2d-btn").classList.toggle("hidden", !modelId);
  $("inspect-l2d-btn").textContent = modelId ? `▶ LIVE2D (${modelId})` : "▶ LIVE2D";

  renderVoicelines();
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
  showView("inspect");
  $("inspect-title").textContent = `${currentShip.name} — ${selectedSkin.name}`;
  const img = $("inspect-img");
  setImgWithFallback(img, `ship_data/${selectedSkin.id}/painting.png`, selectedSkin.paintingUrl);
  setSkinBackground(currentShip, selectedSkin, $("inspect-bg"));
  $("inspect-view-l2d-btn").classList.toggle("hidden", !getModelIdForSkin(selectedSkin));
  let flown = false;
  const doFly = () => {
    if (flown) return;
    flown = true;
    flyImageFromRect(sourceRect, sourceSrc, img);
  };
  if (img.complete && img.naturalWidth) requestAnimationFrame(doFly);
  else {
    img.addEventListener("load", () => requestAnimationFrame(doFly), { once: true });
    setTimeout(() => { if (img.getBoundingClientRect().width) doFly(); }, 700);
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
    img.src = skin.iconUrl;
    img.onerror = () => { img.onerror = null; img.src = skin.shipyardUrl; };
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

  $("detail-back").addEventListener("click", () => { showViewAnimated("dock", -1); applyFilters(); });
  $("detail-fav").addEventListener("click", () => { toggleFavorite(currentShip.id); renderDetail(); });
  $("download-btn").addEventListener("click", downloadShipData);
  $("delete-btn").addEventListener("click", deleteShipData);
  $("inspect-view-l2d-btn").addEventListener("click", () => {
    if (currentShip && selectedSkin) openLive2D(currentShip, selectedSkin);
  });
  $("detail-painting").addEventListener("click", openInspect);
  $("inspect-btn").addEventListener("click", openInspect);
  $("inspect-back").addEventListener("click", () => {
    resetInspectTransform();
    if (currentShip) renderDetail();
    showViewAnimated("detail", -1);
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
  window.addEventListener("resize", () => fitCardColumns());
}

// Background update check (Tauri updater, GitHub Releases latest.json).
// On failure (offline, browser dev mode, no release yet) it stays silent.
async function checkForUpdates() {
  try {
    const update = await check({ timeout: 20000 });
    if (!update) return;
    const ok = await dialogConfirm(
      `Version ${update.version} is available.\nDownload and install now?`,
      { title: "Update available", kind: "info" },
    );
    if (!ok) return;
    let downloaded = 0;
    let total = 0;
    await update.downloadAndInstall((event) => {
      if (event.event === "Started") {
        total = event.data.contentLength || 0;
        toast("Downloading update…");
      } else if (event.event === "Progress") {
        downloaded += event.data.chunkLength;
        if (total > 0) toast(`Downloading update… ${Math.round((downloaded / total) * 100)}%`, 1000);
      } else if (event.event === "Finished") {
        toast("Installing update…");
      }
    });
    await relaunch();
  } catch (e) {
    console.warn("update check failed", e);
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
