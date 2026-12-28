const UI_VERSION = new URL(document.currentScript.src).searchParams.get("v");
const MIN_DB = -90;
const VOLUME_SEND_INTERVAL_MS = 250;
const RECONNECT_DELAY_MS = 3000;
const STALE_AFTER_MS = 8000; // the server sends a snapshot at least once a second
const REQUEST_TIMEOUT_MS = 30000;

let snap = null;
let reconnecting = false;
let unreachable = false;
let dismissedError = null;
let localError = null; // { key, message }
let drawerOpen = false;
let drawerInputs = null;
let playStopPending = false;
let autoOnPending = false;
let refreshPending = false;
const switching = new Map(); // speaker id -> on/off state asked for, while the request runs

const speakerNodes = new Map();
const missingNodes = new Map();
const dragging = new Map();

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (v === true) node.setAttribute(k, "");
    else if (v !== false && v != null) node.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c) node.append(c);
  return node;
}

function positionAfter(parent, node, afterNode) {
  if (afterNode.nextSibling === node) return;
  if (afterNode.nextSibling) parent.insertBefore(node, afterNode.nextSibling);
  else parent.append(node);
}

function sortSpeakers(speakers) {
  return speakers
    .slice()
    .sort((a, b) => {
      if (a.is_default !== b.is_default) return a.is_default ? -1 : 1;
      return a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id);
    });
}

function statusText(s) {
  if (!s.owntone_up) return "Speakers not ready";
  if (!s.input_available) return "Turntable not connected";
  if (s.state === "playing") return s.countdown_s !== null ? `Stopping in ${formatCountdown(s.countdown_s)}` : "Playing";
  if (s.state === "held") return "Held until this record ends";
  if (s.state === "off") return "Auto-on off";
  return "Waiting for a record";
}

function formatCountdown(seconds) {
  const m = Math.floor(seconds / 60);
  const s = String(seconds % 60).padStart(2, "0");
  return `${m}:${s}`;
}

function pct(db) {
  return Math.max(0, Math.min(100, (db - MIN_DB) / -MIN_DB * 100));
}

function names(ids) {
  const list = ids.map(id => (snap.speakers.find(sp => sp.id === id) || {}).name).filter(Boolean);
  if (list.length === 0) return "";
  if (list.length <= 2) return list.join(" and ");
  return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
}

function describe(s) {
  if (!s.owntone_up) {
    return { lamp: "bad", eyebrow: "One moment", body: "The speaker service (OwnTone) isn’t answering. Tonearm keeps trying, and a playing record starts by itself once it’s back." };
  }
  if (!s.input_available) {
    return { lamp: "bad", eyebrow: "Turntable", body: "Check the USB cable and that the turntable is switched on." };
  }
  if (s.state === "playing" && s.countdown_s !== null) {
    return { lamp: "on", eyebrow: "Tonearm up", body: "Flip the record or drop the needle to keep playing." };
  }
  if (s.state === "playing") {
    const playingTo = s.speakers.filter(x => x.selected).map(x => x.id);
    const to = names(playingTo);
    return { lamp: "on", eyebrow: "Now spinning", body: to ? `On ${to}.` : "" };
  }
  if (s.state === "held") {
    return { lamp: "", eyebrow: "Stopped by you", body: "Auto-on comes back after the tonearm lifts. Press Play to resume now." };
  }
  if (s.state === "off") {
    return { lamp: "", eyebrow: "Auto-on off", body: "Dropping the needle does nothing. Press Play to start by hand." };
  }
  const defaults = s.default_speakers.filter(id => !s.missing_default_speakers.includes(id));
  const to = names(defaults);
  return {
    lamp: "", eyebrow: "Armed",
    body: to ? `Drop the needle to play on ${to}.` : "No default speakers — star a speaker to play it when the needle drops.",
  };
}

const PLAY_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 1.5v13l11-6.5z"/></svg>';
const STOP_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="11" rx="1.5"/></svg>';
const STAR_ICON = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 2.2l2.4 5 5.4.6-4 3.7 1.1 5.3L10 14.1l-4.9 2.7 1.1-5.3-4-3.7 5.4-.6z"/></svg>';
const REFRESH_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4V1L8 5l4 4V6c3.31 0 6 2.69 6 6 0 1.01-.25 1.97-.7 2.8l1.46 1.46A7.93 7.93 0 0 0 20 12c0-4.42-3.58-8-8-8zm0 14c-3.31 0-6-2.69-6-6 0-1.01.25-1.97.7-2.8L5.24 7.74A7.93 7.93 0 0 0 4 12c0 4.42 3.58 8 8 8v3l4-4-4-4v3z"/></svg>';
const GEAR_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19.14 12.94a7.07 7.07 0 0 0 .06-.94 7.07 7.07 0 0 0-.06-.94l2.03-1.58a.49.49 0 0 0 .12-.62l-1.92-3.32a.49.49 0 0 0-.59-.22l-2.39.96a7 7 0 0 0-1.62-.94l-.36-2.54a.48.48 0 0 0-.48-.4h-3.84a.48.48 0 0 0-.48.4l-.36 2.54a7 7 0 0 0-1.62.94l-2.39-.96a.49.49 0 0 0-.59.22L2.71 8.86a.48.48 0 0 0 .12.62l2.03 1.58a7.3 7.3 0 0 0 0 1.88l-2.03 1.58a.49.49 0 0 0-.12.62l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.04.7 1.62.94l.36 2.54c.05.23.24.4.48.4h3.84c.24 0 .44-.17.48-.4l.36-2.54a7 7 0 0 0 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32a.49.49 0 0 0-.12-.62zM12 15.6A3.6 3.6 0 1 1 12 8.4a3.6 3.6 0 0 1 0 7.2z"/></svg>';

async function apiCall(path, method, body) {
  const key = `${method} ${path}`;
  try {
    const opts = { method, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) };
    if (body !== undefined) {
      opts.headers = { "Content-Type": "application/json" };
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(path, opts);
    if (!res.ok) {
      let message = `${method} ${path} failed`;
      try {
        const data = await res.json();
        if (data && data.error) message = data.error;
      } catch {}
      localError = { key, message };
      updateBanner();
    } else if (localError && localError.key === key) {
      localError = null;
      updateBanner();
    }
    return res;
  } catch (e) {
    localError = { key, message: "Tonearm didn’t answer. Try again in a moment." };
    updateBanner();
    return null;
  }
}

function putSpeaker(id, fields) {
  return apiCall(`/api/speakers/${encodeURIComponent(id)}`, "PUT", fields);
}

async function applySnapshot(res) {
  if (!res || !res.ok) return;
  try { snap = await res.json(); } catch {}
}

async function switchSpeaker(id, on) {
  if (switching.has(id)) return;
  switching.set(id, on);
  update();
  try {
    await applySnapshot(await putSpeaker(id, { selected: on }));
  } finally {
    switching.delete(id);
    update();
  }
}

async function onRefresh() {
  if (refreshPending) return;
  refreshPending = true;
  localError = null;
  update();
  try {
    await applySnapshot(await apiCall("/api/refresh", "POST"));
  } finally {
    refreshPending = false;
    update();
  }
}

function friendlyError(message) {
  return /^(GET|PUT|POST) \/api\//.test(message)
    ? "The speakers didn’t respond. If a record is playing, Tonearm keeps trying."
    : message;
}

function speakerNote(sp) {
  if (sp.available === false) return "Not on the network right now";
  if (switching.has(sp.id)) return switching.get(sp.id) ? "Connecting…" : "Turning off…";
  if (sp.connect_failed) return sp.retrying ? "Couldn’t connect · trying again" : "Couldn’t connect";
  return sp.type + (sp.is_default ? " · default" : "");
}

const togglingDefault = new Set();

function toggleDefault(id) {
  if (togglingDefault.has(id)) return;
  togglingDefault.add(id);
  const list = snap.default_speakers.slice();
  const idx = list.indexOf(id);
  const adding = idx < 0;
  if (idx >= 0) list.splice(idx, 1);
  else list.push(id);
  const sp = snap.speakers.find(x => x.id === id);
  const shouldTurnOn = adding && sp && sp.available && !sp.selected && !sp.needs_pin;
  return apiCall("/api/default-speakers", "PUT", { ids: list }).then(res => {
    if (shouldTurnOn && res && res.ok) return switchSpeaker(id, true);
    return res;
  }).finally(() => togglingDefault.delete(id));
}

async function onPlayStop() {
  if (playStopPending || !snap) return;
  playStopPending = true;
  playBtnEl.disabled = true;
  try {
    if (snap.state === "playing") {
      await apiCall("/api/stop", "POST");
    } else {
      const ids = snap.speakers.filter(sp => sp.selected).map(sp => sp.id);
      await apiCall("/api/play", "POST", ids.length ? { speakers: ids } : undefined);
    }
  } finally {
    playStopPending = false;
    playBtnEl.disabled = false;
  }
}

async function onAutoOnChange() {
  if (autoOnPending) return;
  const desired = autoOnEl.checked;
  autoOnPending = true;
  autoOnEl.disabled = true;
  try {
    await apiCall("/api/auto-on", "PUT", { enabled: desired });
  } finally {
    autoOnPending = false;
    autoOnEl.disabled = false;
  }
}

function createSpeakerCard(id) {
  const toggle = el("input", { type: "checkbox", role: "switch" });
  toggle.addEventListener("change", () => switchSpeaker(id, toggle.checked));

  const star = el("button", { class: "star", type: "button" });
  star.innerHTML = STAR_ICON;
  star.addEventListener("click", () => toggleDefault(id));

  const vol = el("input", { type: "range", min: "0", max: "100" });
  const out = el("output");
  let lastSentAt = -Infinity;
  let lastSentValue = null;
  let dragTimer = null;
  let dragEndPending = false;

  const sendVolumeThrottled = () => {
    lastSentAt = Date.now();
    lastSentValue = Number(vol.value);
    putSpeaker(id, { volume: lastSentValue });
  };
  const onVolInput = () => {
    dragging.set(id, Number(vol.value));
    out.textContent = vol.value;
    const wait = VOLUME_SEND_INTERVAL_MS - (Date.now() - lastSentAt);
    if (wait <= 0) sendVolumeThrottled();
    else if (!dragTimer) dragTimer = setTimeout(() => { dragTimer = null; sendVolumeThrottled(); }, wait);
  };
  const endDrag = () => {
    if (dragTimer) { clearTimeout(dragTimer); dragTimer = null; }
    const value = Number(vol.value);
    if (value === lastSentValue) {
      if (!dragEndPending) dragging.delete(id);
      return;
    }
    lastSentAt = Date.now();
    lastSentValue = value;
    dragEndPending = true;
    putSpeaker(id, { volume: value }).finally(() => {
      dragEndPending = false;
      dragging.delete(id);
    });
  };
  vol.addEventListener("input", onVolInput);
  vol.addEventListener("change", endDrag);
  vol.addEventListener("pointerup", endDrag);
  vol.addEventListener("pointercancel", endDrag);
  vol.addEventListener("blur", endDrag);

  const rank = el("span", { class: "rank", "aria-hidden": "true" });
  const nameB = el("b");
  const nameSmall = el("small");
  const pinContainer = el("div");

  const card = el("article", { class: "spk" },
    el("div", { class: "spk-top" },
      rank,
      el("div", { class: "spk-name" }, nameB, nameSmall),
      star,
      el("span", { class: "switch" }, toggle, el("span"))),
    el("div", { class: "vol" }, vol, out),
    pinContainer);

  const nodes = { card, toggle, star, vol, out, rank, nameB, nameSmall, pinContainer, pinForm: null };
  speakerNodes.set(id, nodes);
  return nodes;
}

function updateSpeakerCard(sp) {
  const nodes = speakerNodes.get(sp.id) || createSpeakerCard(sp.id);
  const unavailable = sp.available === false;

  nodes.card.className = `spk ${sp.selected ? "on" : "off"}${unavailable ? " missing" : ""}`;
  nodes.nameB.textContent = sp.name;
  nodes.nameSmall.textContent = speakerNote(sp);
  nodes.nameSmall.className = sp.connect_failed && !switching.has(sp.id) ? "failed" : "";

  nodes.toggle.checked = switching.has(sp.id) ? switching.get(sp.id) : sp.selected;
  nodes.toggle.id = `on-${sp.id}`;
  nodes.toggle.setAttribute("aria-label", `Play on ${sp.name}`);
  nodes.toggle.disabled = unavailable || switching.has(sp.id);

  nodes.star.setAttribute("aria-pressed", String(sp.is_default));
  nodes.star.setAttribute("aria-label", `${sp.name} is a default speaker`);
  nodes.star.disabled = unavailable;

  nodes.vol.id = `vol-${sp.id}`;
  nodes.vol.setAttribute("aria-label", `${sp.name} volume`);
  nodes.out.setAttribute("for", `vol-${sp.id}`);
  nodes.vol.disabled = unavailable;
  if (!dragging.has(sp.id)) {
    nodes.vol.value = String(sp.volume);
    nodes.out.textContent = String(sp.volume);
  }

  if (sp.needs_pin) {
    if (!nodes.pinForm) {
      const input = el("input", {
        inputmode: "numeric", pattern: "[0-9]{4}", maxlength: "4", placeholder: "0000",
        required: true, autocomplete: "one-time-code",
        "aria-label": `PIN for ${sp.name}`,
      });
      const form = el("form", {
        onsubmit: (e) => { e.preventDefault(); putSpeaker(sp.id, { pin: input.value }); },
      }, input, el("button", { type: "submit", text: "Pair" }));
      nodes.pinContainer.className = "pin";
      nodes.pinContainer.append(
        el("p", { text: "Enter the PIN shown on the device" }),
        form);
      nodes.pinForm = form;
    }
  } else if (nodes.pinForm) {
    nodes.pinContainer.className = "";
    nodes.pinContainer.replaceChildren();
    nodes.pinForm = null;
  }

  return nodes.card;
}

function updateMissingCard(id, name) {
  let node = missingNodes.get(id);
  if (!node) {
    const star = el("button", {
      class: "star", type: "button", "aria-pressed": "true",
      "aria-label": "Remove from default speakers",
    });
    star.innerHTML = STAR_ICON;
    star.addEventListener("click", () => toggleDefault(id));
    node = el("article", { class: "spk missing" },
      el("div", { class: "spk-top" },
        el("div", { class: "spk-name" }, el("b", { text: name || "A default speaker" }), el("small", { text: "Not on the network right now · default" })),
        star));
    missingNodes.set(id, node);
  }
  return node;
}

let speakersSection, speakersHeadEl, speakersCountEl, speakersNoticeEl, refreshBtn;

function buildSpeakersSkeleton() {
  speakersCountEl = el("span");
  refreshBtn = el("button", { class: "icon-btn refresh", type: "button", onclick: onRefresh, "aria-label": "Refresh speakers", title: "Refresh speakers" });
  refreshBtn.innerHTML = REFRESH_ICON;
  speakersHeadEl = el("div", { class: "speakers-head" }, el("h2", { text: "The Line-up" }), speakersCountEl, refreshBtn);
  speakersSection = el("section", { class: "speakers", "aria-label": "Speakers" }, speakersHeadEl);
  return speakersSection;
}

function updateSpeakers(s) {
  const hasSpeakers = s.owntone_up && s.speakers.length > 0;
  const availableSpeakers = s.speakers.filter(x => x.available !== false);
  speakersCountEl.textContent = hasSpeakers
    ? `${availableSpeakers.filter(x => x.selected).length} of ${availableSpeakers.length} on · ★ plays on needle drop`
    : "";

  const noticeText = !s.owntone_up
    ? "Speakers appear here once the speaker service is back."
    : (s.speakers.length === 0 && s.missing_default_speakers.length === 0 ? "No speakers found on the network." : null);

  if (noticeText) {
    if (!speakersNoticeEl) {
      speakersNoticeEl = el("div", { class: "notice" });
      speakersSection.append(speakersNoticeEl);
    }
    speakersNoticeEl.textContent = noticeText;
  } else if (speakersNoticeEl) {
    speakersNoticeEl.remove();
    speakersNoticeEl = null;
  }

  if (!s.owntone_up) {
    for (const [id, nodes] of speakerNodes) { nodes.card.remove(); speakerNodes.delete(id); dragging.delete(id); }
    for (const [id, node] of missingNodes) { node.remove(); missingNodes.delete(id); }
    return;
  }

  const idSet = new Set(s.speakers.map(sp => sp.id));
  for (const [id, nodes] of speakerNodes) {
    if (!idSet.has(id)) { nodes.card.remove(); speakerNodes.delete(id); dragging.delete(id); }
  }

  let prevNode = speakersHeadEl;
  const place = (cardEl) => {
    positionAfter(speakersSection, cardEl, prevNode);
    prevNode = cardEl;
  };
  const placeMissing = () => {
    for (const id of s.missing_default_speakers) place(updateMissingCard(id, s.missing_default_names[id]));
  };
  const sorted = sortSpeakers(s.speakers);
  const defaultCount = sorted.filter(sp => sp.is_default).length;
  sorted.forEach((sp, i) => {
    if (i === defaultCount) placeMissing();
    place(updateSpeakerCard(sp));
    const rankEl = speakerNodes.get(sp.id).rank;
    const rankText = `#${i + 1}`;
    if (rankEl.textContent !== rankText) rankEl.textContent = rankText;
  });
  if (defaultCount === sorted.length) placeMissing();

  const missingSet = new Set(s.missing_default_speakers);
  for (const [id, node] of missingNodes) {
    if (!missingSet.has(id)) { node.remove(); missingNodes.delete(id); }
  }
}

let lampEl, eyebrowTextNode, h1El, bodyEl, meterFillEl, meterReadoutEl, meterTrackEl, playBtnEl, autoOnEl, retryBtn;
let lastPlayBtnPlaying = null;

function buildDeckSkeleton() {
  lampEl = el("span", { class: "lamp" });
  eyebrowTextNode = document.createTextNode("");
  const eyebrow = el("div", { class: "eyebrow" }, lampEl, eyebrowTextNode);
  h1El = el("h1");
  bodyEl = el("p");
  const status = el("div", { class: "status", "aria-live": "polite" }, eyebrow, h1El, bodyEl);
  retryBtn = el("button", { class: "icon-btn", type: "button", onclick: reconnectNow, text: "Try again", hidden: true });

  meterFillEl = el("div", { class: "meter-fill" });
  meterReadoutEl = el("span", { class: "readout" });
  meterTrackEl = el("div", {
    class: "meter-track", role: "meter", "aria-label": "Input level",
    "aria-valuemin": MIN_DB, "aria-valuemax": 0,
  }, meterFillEl);
  const meterHead = el("div", { class: "meter-head" }, el("span", { class: "eyebrow", text: "Input level" }), meterReadoutEl);
  const scale = el("div", { class: "meter-scale", "aria-hidden": "true" },
    el("span", { class: "edge-l", style: "left:0", text: "−90" }),
    el("span", { style: `left:${pct(-40)}%`, text: "−40" }),
    el("span", { style: `left:${pct(-20)}%`, text: "−20" }),
    el("span", { class: "edge-r", style: "left:100%", text: "0 dBFS" }));
  const meterEl = el("div", { class: "meter" }, meterHead, meterTrackEl, scale);

  playBtnEl = el("button", { class: "play", type: "button", onclick: onPlayStop });
  playBtnEl.innerHTML = PLAY_ICON + "Play";

  autoOnEl = el("input", { type: "checkbox", id: "autoOn", role: "switch" });
  autoOnEl.addEventListener("change", onAutoOnChange);

  const transport = el("div", { class: "transport" },
    playBtnEl,
    el("div", { class: "row" },
      el("label", { for: "autoOn" }, "Auto-on", el("span", { class: "hint", text: "Play when the needle drops" })),
      el("span", { class: "switch" }, autoOnEl, el("span"))));

  return el("section", { class: "deck", "aria-label": "Turntable" }, status, retryBtn, meterEl, transport);
}

function updateDeck(s) {
  const d = describe(s);
  lampEl.className = `lamp ${d.lamp}`;
  eyebrowTextNode.textContent = d.eyebrow;
  h1El.textContent = reconnecting ? "Reconnecting…" : statusText(s);
  bodyEl.textContent = d.body;

  const level = s.input_available ? `${s.level_db.toFixed(1)} dBFS` : "no signal";
  meterReadoutEl.textContent = level;
  meterFillEl.style.width = `${s.input_available ? pct(s.level_db) : 0}%`;
  meterTrackEl.setAttribute("aria-valuenow", String(Math.max(MIN_DB, Math.min(0, s.level_db))));

  const playing = s.state === "playing";
  if (playing !== lastPlayBtnPlaying) {
    playBtnEl.className = playing ? "play stop" : "play";
    playBtnEl.innerHTML = playing ? STOP_ICON + "Stop" : PLAY_ICON + "Play";
    lastPlayBtnPlaying = playing;
  }
  playBtnEl.disabled = playStopPending;

  if (!autoOnPending) autoOnEl.checked = s.auto_on;
  autoOnEl.disabled = autoOnPending;
}

let appEl, deckEl, bannerEl, bannerTextEl, bannerShownText = null;

function onDismissBanner() {
  if (localError) localError = null;
  else if (snap) dismissedError = snap.error;
  updateBanner();
}

function updateBanner() {
  const text = !snap ? null : (localError ? friendlyError(localError.message) : (snap.error && snap.error !== dismissedError ? friendlyError(snap.error) : null));
  if (text == null) {
    if (bannerEl) { bannerEl.remove(); bannerEl = null; bannerShownText = null; }
    return;
  }
  if (!bannerEl) {
    bannerTextEl = el("span");
    bannerEl = el("div", { class: "banner", role: "alert" },
      el("div", {}, el("b", { text: "Problem. " }), bannerTextEl),
      el("button", { type: "button", "aria-label": "Dismiss", text: "✕", onclick: onDismissBanner }));
    appEl.insertBefore(bannerEl, deckEl);
  }
  if (text !== bannerShownText) {
    bannerTextEl.textContent = text;
    bannerShownText = text;
  }
}

let gearBtn, drawerScrimEl, selectEl, closeBtn, drawerRoot;

function buildDrawerSkeleton() {
  selectEl = el("select", { id: "inputSelect" });
  selectEl.addEventListener("change", () => apiCall("/api/input", "PUT", { id: selectEl.value }));
  closeBtn = el("button", { class: "icon-btn", type: "button", onclick: closeDrawer, text: "Close" });
  drawerScrimEl = el("div", {
    class: "drawer-scrim",
    onclick: (e) => { if (e.target === e.currentTarget) closeDrawer(); },
  },
    el("aside", { class: "drawer", role: "dialog", "aria-modal": "true", "aria-label": "Settings", tabindex: "-1" },
      el("div", { class: "row" }, el("h2", { text: "Settings" }), closeBtn),
      el("div", { class: "field" },
        el("label", { for: "inputSelect", text: "Turntable input" }),
        selectEl,
        el("p", { text: "The USB audio device the turntable is plugged into." })),
      el("div", { class: "field" },
        el("a", { href: `${location.protocol}//${location.hostname}:3689/`, target: "_blank", rel: "noopener", text: "OwnTone web interface ↗" }),
        el("p", { text: "Opens in a new tab. Pair speakers and see OwnTone's own view." }))));
}

function onDrawerKeydown(e) {
  if (e.key === "Escape") { e.preventDefault(); closeDrawer(); }
}

function populateDrawerOptions(inputs) {
  drawerInputs = inputs;
  const currentInput = snap ? snap.input : null;
  selectEl.replaceChildren();
  const currentKnown = inputs.some(i => i.id === currentInput);
  if (!currentKnown) {
    selectEl.append(el("option", { value: "", text: "Choose input…", disabled: true, selected: true }));
  }
  for (const input of inputs) {
    const shared = inputs.filter(i => i.name === input.name).length > 1;
    const text = shared ? `${input.name} (${input.id})` : input.name;
    selectEl.append(el("option", { value: input.id, text, selected: input.id === currentInput }));
  }
}

function updateDrawerSelection() {
  if (!drawerOpen || !drawerInputs) return;
  const currentInput = snap ? snap.input : null;
  for (const opt of selectEl.options) {
    opt.selected = opt.value === currentInput && opt.value !== "";
  }
}

async function loadDrawerInputs() {
  const res = await apiCall("/api/inputs", "GET");
  let inputs = [];
  if (res && res.ok) {
    const data = await res.json();
    inputs = data.inputs || [];
  }
  populateDrawerOptions(inputs);
  if (drawerOpen && document.activeElement === closeBtn && inputs.length) {
    selectEl.focus();
  }
}

function openDrawer() {
  if (drawerOpen) return;
  drawerOpen = true;
  appEl.setAttribute("inert", "");
  drawerRoot.append(drawerScrimEl);
  document.addEventListener("keydown", onDrawerKeydown);
  (selectEl.options.length ? selectEl : closeBtn).focus();
  loadDrawerInputs();
}

function closeDrawer() {
  if (!drawerOpen) return;
  drawerOpen = false;
  drawerScrimEl.remove();
  appEl.removeAttribute("inert");
  document.removeEventListener("keydown", onDrawerKeydown);
  gearBtn.focus();
}

function buildSkeleton() {
  appEl = document.getElementById("app");
  drawerRoot = document.getElementById("drawerRoot");

  gearBtn = el("button", {
    class: "icon-btn gear", type: "button", onclick: openDrawer,
    "aria-label": "Settings", title: "Settings",
  });
  gearBtn.innerHTML = GEAR_ICON;
  const header = el("header", { class: "brand" },
    el("div", { class: "wordmark" },
      el("span", { class: "name", text: "Tonearm" }),
      el("span", { class: "tagline", text: "★ Top of the pops, every room ★" })),
    gearBtn);

  deckEl = buildDeckSkeleton();
  const speakers = buildSpeakersSkeleton();

  appEl.append(header, deckEl, speakers);
  buildDrawerSkeleton();
}

function updateUnreachable() {
  lampEl.className = "lamp bad";
  eyebrowTextNode.textContent = "No connection";
  h1El.textContent = "Can’t reach Tonearm";
  bodyEl.textContent = "Still trying. Check that this device is on the home Wi-Fi and that the Tonearm box has power.";
  meterReadoutEl.textContent = "";
  meterFillEl.style.width = "0%";
  playBtnEl.disabled = true;
  autoOnEl.disabled = true;
}

function update() {
  retryBtn.hidden = !unreachable;
  speakersSection.inert = unreachable || !snap;
  refreshBtn.disabled = refreshPending;
  refreshBtn.classList.toggle("busy", refreshPending);
  if (unreachable) {
    updateUnreachable();
    return;
  }
  if (!snap) {
    h1El.textContent = reconnecting ? "Reconnecting…" : "Connecting…";
    playBtnEl.disabled = true;
    autoOnEl.disabled = true;
    return;
  }
  updateDeck(snap);
  updateBanner();
  updateSpeakers(snap);
  if (drawerOpen) updateDrawerSelection();
}

let es = null;
let reconnectTimer = null;
let lastMessageAt = Date.now();
let lastConnectAt = Date.now();

function connect() {
  if (es) es.close();
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  lastConnectAt = Date.now();
  es = new EventSource("/api/events");
  es.onmessage = (ev) => {
    reconnecting = false;
    unreachable = false;
    lastMessageAt = Date.now();
    snap = JSON.parse(ev.data);
    if (snap.ui_version !== UI_VERSION) reloadOnce(snap.ui_version);
    if (localError && snap.speakers.some(sp => sp.selected && localError.key === `PUT /api/speakers/${sp.id}`)) localError = null;
    update();
  };
  es.onerror = () => {
    reconnecting = true;
    update();
    if (es.readyState === EventSource.CLOSED) {
      if (!reconnectTimer) reconnectTimer = setTimeout(connect, RECONNECT_DELAY_MS);
    }
  };
}

// Remembering the version stops a reload loop if the browser serves an old copy again.
function reloadOnce(version) {
  if (sessionStorage.getItem("reloadedFor") === version) return;
  sessionStorage.setItem("reloadedFor", version);
  location.reload();
}

function reconnectNow() {
  h1El.textContent = "Connecting…";
  connect();
}

// A dropped network leaves the EventSource open but silent, with no error event.
function checkConnection() {
  const now = Date.now();
  if (now - lastMessageAt < STALE_AFTER_MS) return;
  unreachable = true;
  update();
  if (now - lastConnectAt >= STALE_AFTER_MS) connect();
}

buildSkeleton();
update();
connect();
setInterval(checkConnection, 2000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && Date.now() - lastMessageAt > RECONNECT_DELAY_MS) connect();
});
