/* Beast Wars Viewer — vanilla ES module.
   Same-origin JSON API under /api. Three.js is lazy-loaded on the first GLB. */

const API = '/api';
const UPLOAD_EXT = ['.glb', '.png', '.jpg', '.jpeg', '.webp'];

const $ = (sel) => document.querySelector(sel);

const dom = {
  app: $('.app'),
  signOutBtn: $('#sign-out-btn'),
  authTitle: $('#auth-title'),
  authKicker: $('#auth-kicker'),
  authTabs: document.querySelectorAll('.auth-tab'),
  authForm: $('#auth-form'),
  authEmail: $('#auth-email'),
  authPassword: $('#auth-password'),
  authSubmit: $('#auth-submit'),
  authError: $('#auth-error'),
  count: $('#asset-count'),
  strip: $('#strip'),
  stripHint: $('#strip-hint'),
  stripPrev: $('#strip-prev'),
  stripNext: $('#strip-next'),
  glbHost: $('#glb-host'),
  imgHost: $('#img-host'),
  pic: $('#pic'),
  zoomReadout: $('#zoom-readout'),
  hint: $('#viewer-hint'),
  viewToggle: $('#view-toggle'),
  modelViewBtn: $('#model-view-btn'),
  pairedImageBtn: $('#paired-image-btn'),
  overlay: $('#overlay'),
  loadingText: $('#loading-text'),
  errorText: $('#error-text'),
  retryBtn: $('#retry-btn'),
  emptyUploadBtn: $('#empty-upload-btn'),
  metaTitle: $('#meta-title'),
  metaSub: $('#meta-sub'),
  metaKind: $('#meta-kind'),
  uploadBtn: $('#upload-btn'),
  downloadBtn: $('#download-btn'),
  deleteBtn: $('#delete-btn'),
  fileInput: $('#file-input'),
  toast: $('#toast'),
  dialog: $('#confirm-dialog'),
  dialogName: $('#confirm-name'),
  guestForm: $('#guest-form'),
  guestCode: $('#guest-code'),
  guestName: $('#guest-name'),
  guestError: $('#guest-error'),
  guestSubmit: $('#guest-submit'),
  guestNote: $('#guest-note'),
  guestRenewBtn: $('#guest-renew-btn'),
  guestRenewStatus: $('#guest-renew-status'),
  spinWrap: $('#spin-wrap'),
  spinBtn: $('#spin-btn'),
  guestBar: $('#guest-bar'),
  guestBarName: $('#guest-bar-name'),
  guestBarExpiry: $('#guest-bar-expiry'),
  guestSignOutBtn: $('#guest-sign-out-btn'),
  guestCheckAccess: $('#guest-check-access'),
  renewalForm: $('#renewal-form'),
  renewalName: $('#renewal-name'),
  renewalNote: $('#renewal-note'),
  renewalSubmit: $('#renewal-submit'),
  renewalStatus: $('#renewal-status'),
  guestsBtn: $('#guests-btn'),
  guestsBadge: $('#guests-badge'),
  guestsDialog: $('#guests-dialog'),
  guestsCloseBtn: $('#guests-close-btn'),
  issueForm: $('#issue-form'),
  issueDays: $('#issue-days'),
  issueBtn: $('#issue-btn'),
  issued: $('#issued'),
  issuedCode: $('#issued-code'),
  issuedQr: $('#issued-qr'),
  issuedMeta: $('#issued-meta'),
  issuedCopyBtn: $('#issued-copy-btn'),
  issuedDismissBtn: $('#issued-dismiss-btn'),
  renewList: $('#renewals'),
  renewEmpty: $('#renewals-empty'),
  renewCount: $('#renew-count'),
  guestList: $('#guest-list'),
  guestsStatus: $('#guests-status'),
  cardsBtn: $('#cards-mode-btn'),
  cardsView: $('#cards-view'),
  cardsList: $('#cards-list'),
  cardsEmpty: $('#cards-empty'),
  cardsTrack: $('#cards-track'),
  cardsStage: $('.cards-stage'),
  cardFrontImg: $('#card-front-img'),
  cardBackImg: $('#card-back-img'),
  cardBackEmpty: $('#card-back-empty'),
  cardBackMissingName: $('#card-back-missing-name'),
  cardFlipBtn: $('#card-flip-btn'),
  cardsCaption: $('#cards-caption'),
  cardsLoading: $('#cards-loading'),
};

const state = {
  assets: [],
  selectedId: null,      // asset currently shown in the viewer
  highlightedId: null,   // reel cursor; moving it must not load the asset
  busy: false,
  token: 0,      // invalidates in-flight async loads when the view changes
  retry: null,
  authClient: null,
  authMode: 'signin', // 'signin' | 'signup'
  authBusy: false,
  viewMode: 'model',
  assetReady: false, // only enable destructive actions after the selected view loads
  role: null,        // 'owner' | 'guest' | null; UI routing only, the API decides access
  guest: null,       // { name, expiresAt, expired } for guest sessions
  guestBusy: false,
  guestExpiryTimer: null,
  renewalBusy: false,
  manageBusy: false, // owner: one guest-admin request at a time
  guests: [],        // owner: codes, guests and renewal requests
  pendingDeleteId: null, // snapshot the exact row named in the confirmation dialog
  cardsOpen: false,  // Cards view active (viewer reel hidden)
  cardCursor: null,  // asset id of the card front shown in Cards view
  cardSide: 'front', // 'front' | 'back'
  cardsToken: 0,     // invalidates in-flight card paints
};

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/* ---------- Helpers ---------- */

const keyOf = (id) => String(id);
const extOf = (name = '') => {
  const i = name.lastIndexOf('.');
  return i >= 0 ? name.slice(i).toLowerCase() : '';
};
const isGlb = (a) => extOf(a.name) === '.glb' || a.mime_type === 'model/gltf-binary';
const contentUrl = (a) => a.content_url || `${API}/assets/${encodeURIComponent(a.id)}/content`;

function formatBytes(n) {
  if (!Number.isFinite(n)) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i ? 1 : 0)} ${units[i]}`;
}

function formatDate(s) {
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: '2-digit' }).toUpperCase();
}

function currentAsset() {
  return state.assets.find((a) => keyOf(a.id) === keyOf(state.selectedId)) || null;
}

// A PNG paired to a GLB is not a filmstrip tile; it is reached via the model's toggle.
const pairedOwnerOf = (asset) => (asset && !isGlb(asset)
  ? state.assets.find((g) => isGlb(g) && g.paired_image_id != null && keyOf(g.paired_image_id) === keyOf(asset.id)) || null
  : null);

// A stats back whose base art exists is reached by flipping in Cards view,
// not as its own filmstrip tile. Ones without base art stay listed.
const hiddenFromReel = (asset) => !!(asset && !isGlb(asset)
  && asset.is_stats_card && asset.base_art_id != null);

// Delete the tile under the reel cursor. When the cursor matches the displayed GLB,
// preserve the paired-image behavior while viewing that image.
function deleteTarget() {
  const highlighted = state.assets.find((asset) => keyOf(asset.id) === keyOf(state.highlightedId));
  const selected = currentAsset();
  const asset = highlighted || selected;
  if (asset && selected && keyOf(asset.id) === keyOf(selected.id)
      && isGlb(asset) && state.viewMode === 'image' && asset.paired_image_id != null) {
    return state.assets.find((item) => keyOf(item.id) === keyOf(asset.paired_image_id)) || null;
  }
  return asset;
}

/* ---------- API ---------- */

async function api(path, { method = 'GET', body, keepSession = false } = {}) {
  const isForm = body instanceof FormData;
  const json = body !== undefined && !isForm;
  let res;
  try {
    res = await fetch(`${API}${path}`, {
      method,
      body: json ? JSON.stringify(body) : body,
      headers: { Accept: 'application/json', ...(json ? { 'Content-Type': 'application/json' } : {}) },
      credentials: 'same-origin',
    });
  } catch {
    throw new ApiError('Network unavailable. Check the connection.', 0);
  }

  if (!res.ok) {
    // keepSession: sign-in probes and code entry expect 401 without tearing down the view.
    if (res.status === 401 && !keepSession) {
      onSignedOut();
      throw new ApiError('Sign in required.', 401);
    }
    let detail = '';
    try {
      const data = await res.json();
      detail = typeof data.detail === 'string' ? data.detail : '';
    } catch { /* non-JSON error body */ }
    throw new ApiError(detail || `Request failed (HTTP ${res.status}).`, res.status);
  }

  if (res.status === 204) return null;
  return res.json();
}

/* ---------- Feedback ---------- */

let toastTimer = 0;

function showToast(message, tone = 'info', { sticky = false } = {}) {
  clearTimeout(toastTimer);
  dom.toast.textContent = message;
  dom.toast.dataset.tone = tone;
  dom.toast.classList.add('is-visible');
  if (!sticky) {
    toastTimer = setTimeout(() => dom.toast.classList.remove('is-visible'), 3600);
  }
}

function showOverlay(name, message = '') {
  dom.overlay.dataset.state = name || '';
  dom.overlay.hidden = !name;
  for (const s of dom.overlay.querySelectorAll('[data-state]')) {
    if (s === dom.overlay) continue;
    s.hidden = s.dataset.state !== name;
  }
  if (name === 'loading') dom.loadingText.textContent = message;
  if (name === 'error') dom.errorText.textContent = message;
}

function updateDeleteAvailability() {
  const enabled = !state.busy && !!state.selectedId && state.assetReady;
  dom.deleteBtn.disabled = !enabled;
  dom.downloadBtn.disabled = !enabled;
}

function setBusy(busy) {
  state.busy = busy;
  dom.uploadBtn.disabled = busy;
  dom.emptyUploadBtn.disabled = busy;
  updateDeleteAvailability();
}

function setMeta(asset) {
  if (!asset) {
    dom.metaTitle.textContent = 'No asset';
    dom.metaSub.textContent = '';
    dom.metaKind.textContent = '';
    dom.metaKind.removeAttribute('data-kind');
    dom.hint.textContent = '';
    dom.viewToggle.hidden = true;
    state.viewMode = 'model';
    return;
  }
  const glb = isGlb(asset);
  const canToggle = glb && !!asset.paired_image_content_url;
  dom.metaTitle.textContent = asset.name;
  dom.metaSub.textContent = [formatBytes(asset.size_bytes), formatDate(asset.created_at)]
    .filter(Boolean)
    .join(' · ');
  dom.metaKind.textContent = canToggle ? '' : (glb ? '3D · GLB' : 'Image');
  dom.metaKind.dataset.kind = glb ? 'glb' : 'image';
  dom.hint.textContent = glb ? 'Drag to orbit · Pinch to zoom' : 'Pinch · Drag to pan · Double-tap';
  dom.viewToggle.hidden = !canToggle;
  if (!canToggle) state.viewMode = 'model';
  dom.viewToggle.dataset.mode = state.viewMode;
  dom.modelViewBtn.classList.toggle('is-active', state.viewMode === 'model');
  dom.pairedImageBtn.classList.toggle('is-active', state.viewMode === 'image');
  dom.modelViewBtn.setAttribute('aria-pressed', String(state.viewMode === 'model'));
  dom.pairedImageBtn.setAttribute('aria-pressed', String(state.viewMode === 'image'));
  dom.pairedImageBtn.textContent = `PNG · ${(asset.paired_image_name || 'Image').replace(/\.[^.]+$/, '')}`;
}

/* ---------- Filmstrip ---------- */

function renderSkeleton() {
  const frag = document.createDocumentFragment();
  for (let i = 0; i < 4; i++) {
    const li = document.createElement('li');
    const tile = document.createElement('span');
    tile.className = 'frame skeleton';
    tile.style.setProperty('--i', i);
    li.append(tile);
    frag.append(li);
  }
  dom.strip.replaceChildren(frag);
  dom.count.textContent = '--';
  dom.stripHint.textContent = '';
}

let deferStripThumbs = false;
const stripThumbObserver = 'IntersectionObserver' in window
  ? new IntersectionObserver((entries, observer) => {
    for (const entry of entries) {
      if (!entry.isIntersecting || deferStripThumbs) continue;
      const img = entry.target;
      img.src = img.dataset.src;
      img.dataset.loaded = 'true';
      observer.unobserve(img);
    }
  }, { root: dom.strip, rootMargin: '0px 120px' })
  : null;

function resumeStripThumbnails() {
  deferStripThumbs = false;
  if (!stripThumbObserver) {
    for (const img of dom.strip.querySelectorAll('img[data-src]:not([data-loaded])')) {
      img.src = img.dataset.src;
      img.dataset.loaded = 'true';
    }
    return;
  }
  stripThumbObserver.disconnect();
  for (const img of dom.strip.querySelectorAll('img[data-src]:not([data-loaded])')) {
    stripThumbObserver.observe(img);
  }
}

dom.strip.addEventListener('pointerdown', resumeStripThumbnails);
dom.strip.addEventListener('wheel', resumeStripThumbnails, { passive: true });

function renderStrip() {
  deferStripThumbs = false;
  stripThumbObserver?.disconnect();
  const frag = document.createDocumentFragment();
  const visible = state.assets.filter((a) => !pairedOwnerOf(a) && !hiddenFromReel(a));

  visible.forEach((a, i) => {
    const glb = isGlb(a);
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'frame';
    btn.style.setProperty('--i', i);
    btn.dataset.id = keyOf(a.id);
    btn.setAttribute('aria-current', String(keyOf(a.id) === keyOf(state.highlightedId ?? state.selectedId)));
    btn.setAttribute('aria-pressed', String(keyOf(a.id) === keyOf(state.selectedId)));
    btn.setAttribute('aria-label', `${a.name}, ${glb ? '3D model' : 'image'}`);

    const glyph = document.createElement('span');
    glyph.className = 'glyph';
    glyph.setAttribute('aria-hidden', 'true');
    glyph.textContent = glb ? 'GLB' : 'IMG';

    const thumbnailUrl = glb
      ? a.paired_image_thumbnail_url
      : a.thumbnail_url;
    let img = null;
    if (thumbnailUrl) {
      img = new Image();
      img.loading = 'lazy';
      img.decoding = 'async';
      img.alt = '';
      img.dataset.src = thumbnailUrl;
      img.addEventListener('error', () => img.remove(), { once: true });
      if (stripThumbObserver && !deferStripThumbs) stripThumbObserver.observe(img);
      else if (!stripThumbObserver && !deferStripThumbs) {
        img.src = thumbnailUrl;
        img.dataset.loaded = 'true';
      }
    }

    const label = document.createElement('span');
    label.className = 'frame-label';
    label.textContent = a.name;

    btn.append(glyph, ...(img ? [img] : []), label);
    btn.addEventListener('click', () => {
      state.highlightedId = a.id;
      resumeStripThumbnails();
      select(a.id);
    });
    li.append(btn);
    frag.append(li);
  });

  dom.strip.replaceChildren(frag);
  const n = visible.length;
  dom.count.textContent = String(n).padStart(2, '0');
  dom.stripHint.textContent = n > 1 ? 'Navigate · click/tap tile to load' : '';
  syncStripArrows();
}

/* Desktop arrows move the reel cursor without selecting or loading assets. */
function stripSequence() {
  return state.assets.filter((a) => !pairedOwnerOf(a) && !hiddenFromReel(a));
}

function syncStripArrows() {
  const items = stripSequence();
  const n = items.length;
  dom.stripPrev.hidden = dom.stripNext.hidden = n < 2;
  if (n < 2) return;
  const idx = items.findIndex((a) => keyOf(a.id) === keyOf(state.highlightedId ?? state.selectedId));
  dom.stripPrev.disabled = idx <= 0;
  dom.stripNext.disabled = idx === -1 || idx >= n - 1;
}

function stepSelection(delta, { blurFocus = false } = {}) {
  const items = stripSequence();
  if (items.length < 2) return false;
  const idx = items.findIndex((a) => keyOf(a.id) === keyOf(state.highlightedId ?? state.selectedId));
  const next = idx === -1 ? (delta > 0 ? 0 : items.length - 1) : idx + delta;
  if (next < 0 || next >= items.length) return false;
  state.highlightedId = items[next].id;
  deferStripThumbs = true;
  if (blurFocus && document.activeElement?.matches('.frame[data-id], .strip-arrow')) {
    document.activeElement.blur();
  }
  markSelected(); // move the reel cursor only; don't load until tile click/tap
  return true;
}

dom.stripPrev.addEventListener('click', () => stepSelection(-1, { blurFocus: true }));
dom.stripNext.addEventListener('click', () => stepSelection(1, { blurFocus: true }));

// Focusing a tile highlights it without loading it; activation is explicit.
// No scrollIntoView here: focus fires during pointerdown, and re-centering the
// strip mid-press moves the tile out from under the pointer, so the browser
// retargets the click and the first tap never loads (highlight-only).
dom.strip.addEventListener('focusin', (e) => {
  const tile = e.target.closest('.frame[data-id]');
  if (!tile) return;
  state.highlightedId = tile.dataset.id;
  deferStripThumbs = true;
  markSelected({ scroll: false });
});

dom.strip.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const tile = e.target.closest('.frame[data-id]');
  if (!tile) return;
  e.preventDefault();
  resumeStripThumbnails();
  select(state.highlightedId ?? tile.dataset.id);
});

/* Left/Right move the reel cursor only; explicit tile activation loads the asset. */
document.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  if (e.altKey || e.ctrlKey || e.metaKey) return;
  if (state.role == null) return;                        // signed-out view
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || document.activeElement?.isContentEditable) return;
  if (dom.dialog.open || dom.guestsDialog.open) return;  // dialogs own the keys
  if (state.cardsOpen) {
    // Cards view: Up/Down change beast, Left/Right flip (or step past edges).
    if (e.key === 'ArrowUp') { e.preventDefault(); stepCard(-1); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); stepCard(1); }
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const asset = state.assets.find((a) => keyOf(a.id) === keyOf(state.cardCursor));
      const canFlip = asset?.stats_card_id != null;
      const atFront = state.cardSide === 'front';
      if (e.key === 'ArrowLeft' && (!atFront)) { e.preventDefault(); setCardSide('front'); }
      else if (e.key === 'ArrowLeft' && atFront) { e.preventDefault(); stepCard(-1); }
      else if (e.key === 'ArrowRight' && atFront && canFlip) { e.preventDefault(); setCardSide('back'); }
      else if (e.key === 'ArrowRight' && !atFront) { e.preventDefault(); stepCard(1); }
      else if (e.key === 'ArrowRight' && atFront && !canFlip) { e.preventDefault(); stepCard(1); }
    }
    return;
  }
  if (state.viewMode === 'image' && dom.imgHost === document.activeElement && dom.pic.src) {
    // A zoomed image uses arrows to pan; at 1× it falls through to the reel.
    const zoomed = dom.imgHost.dataset.zoomed === 'true';
    if (zoomed) return;
  }
  const activeFrame = e.target.closest?.('.frame[data-id]');
  if (stepSelection(e.key === 'ArrowLeft' ? -1 : 1, { blurFocus: !activeFrame })) {
    e.preventDefault();
    const cursor = dom.strip.querySelector(`.frame[data-id="${CSS.escape(keyOf(state.highlightedId))}"]`);
    if (activeFrame && cursor) cursor.focus({ preventScroll: true });
  }
});

function markSelected({ scroll = true } = {}) {
  const cursorId = keyOf(state.highlightedId ?? state.selectedId);
  for (const btn of dom.strip.querySelectorAll('.frame[data-id]')) {
    const current = btn.dataset.id === cursorId;
    btn.setAttribute('aria-current', String(current));
    btn.setAttribute('aria-pressed', String(btn.dataset.id === keyOf(state.selectedId)));
    // Scroll only when the click has already dispatched (arrow nav or select()):
    // scrollIntoView during pointerdown shifts the strip under the cursor and the
    // browser retargets the click to the strip container, eating the first click.
    if (current && scroll) btn.scrollIntoView({ behavior: 'auto', inline: 'center', block: 'nearest' });
  }
  syncStripArrows();
}

/* ---------- Selection & view switching ---------- */

function select(id, { force = false } = {}) {
  let asset = state.assets.find((a) => keyOf(a.id) === keyOf(id));
  if (!asset) return;

  const owner = pairedOwnerOf(asset);
  if (owner) {
    asset = owner;
    state.viewMode = 'image';
    force = true;
  }

  const changed = keyOf(asset.id) !== keyOf(state.selectedId);
  state.selectedId = asset.id;
  state.highlightedId = asset.id;
  if (changed || force) state.assetReady = false;
  markSelected();
  updateDeleteAvailability();

  if (!changed && !force) return;
  setMeta(asset);
  showAsset(asset);
}


function showAsset(asset) {
  const token = ++state.token;
  setMeta(asset);
  if (isGlb(asset)) {
    if (state.viewMode === 'image' && asset.paired_image_content_url) {
      showImage({ ...asset, content_url: asset.paired_image_content_url }, token);
    } else {
      state.viewMode = 'model';
      setMeta(asset);
      showGlb(asset, token);
    }
  } else {
    state.viewMode = 'image';
    setMeta(asset);
    showImage(asset, token);
  }
}

function clearViewer() {
  state.token++;
  state.assetReady = false;
  updateDeleteAvailability();
  stopGlbLoop();
  clearGlbModel();
  dom.pic.removeAttribute('src');
  dom.imgHost.hidden = true;
  dom.glbHost.hidden = true;
  syncSpinControl();
  syncStripArrows();
  setMeta(null);
}

function showEmpty() {
  state.retry = null;
  state.assetReady = false;
  state.selectedId = null;
  state.highlightedId = null;
  showOverlay('empty');
  updateDeleteAvailability();
}

/* ---------- Image viewer (pan / pinch / wheel / double-tap) ---------- */

const panZoom = (() => {
  const MIN = 1;
  const MAX = 6;
  const view = { s: 1, x: 0, y: 0 };
  const pointers = new Map();   // id -> { x, y, sx, sy, t }
  let base = null;              // pinch baseline
  let last = null;              // single-pointer pan anchor
  let lastTap = null;           // { t, x, y }
  const host = dom.imgHost;
  const img = dom.pic;

  const local = (e) => {
    const r = host.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  function clampView() {
    const { width: w, height: h } = host.getBoundingClientRect();
    view.s = Math.min(MAX, Math.max(MIN, view.s));
    if (view.s <= MIN) {
      view.x = 0;
      view.y = 0;
    } else {
      view.x = Math.min(0, Math.max(w * (1 - view.s), view.x));
      view.y = Math.min(0, Math.max(h * (1 - view.s), view.y));
    }
  }

  function apply() {
    clampView();
    img.style.transform = `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.s})`;
    dom.zoomReadout.textContent = `${view.s.toFixed(1)}×`;
    host.dataset.zoomed = String(view.s > 1.01);
  }

  // Scale by `next` while keeping the screen point (px, py) stationary.
  function zoomAt(px, py, next) {
    const ix = (px - view.x) / view.s;
    const iy = (py - view.y) / view.s;
    view.s = next;
    view.x = px - ix * view.s;
    view.y = py - iy * view.s;
    apply();
  }

  function rebase() {
    const pts = [...pointers.values()];
    base = null;
    last = null;
    if (pts.length >= 2) {
      const [a, b] = pts;
      base = {
        dist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
        s: view.s,
        x: view.x,
        y: view.y,
        mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      };
    } else if (pts.length === 1) {
      last = { x: pts[0].x, y: pts[0].y };
    }
  }

  function reset() {
    view.s = 1;
    view.x = 0;
    view.y = 0;
    apply();
  }

  function onDown(e) {
    if (e.button > 0) return;
    host.setPointerCapture(e.pointerId);
    const p = local(e);
    pointers.set(e.pointerId, { ...p, sx: p.x, sy: p.y, t: performance.now() });
    rebase();
  }

  function onMove(e) {
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    const p = local(e);
    pointers.set(e.pointerId, { ...prev, x: p.x, y: p.y });

    const pts = [...pointers.values()];
    if (pts.length >= 2 && base) {
      const [a, b] = pts;
      const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      // Image-space point under the original pinch midpoint.
      const ix = (base.mid.x - base.x) / base.s;
      const iy = (base.mid.y - base.y) / base.s;
      view.s = base.s * (dist / base.dist);
      view.x = mid.x - ix * view.s;
      view.y = mid.y - iy * view.s;
      apply();
    } else if (pts.length === 1 && last) {
      view.x += p.x - last.x;
      view.y += p.y - last.y;
      last = { x: p.x, y: p.y };
      apply();
    }
  }

  function onUp(e) {
    const info = pointers.get(e.pointerId);
    if (!info) return;
    const wasSolo = pointers.size === 1;
    pointers.delete(e.pointerId);

    // Double-tap (touch/pen) toggles between fit and 2.5× at the tap point.
    if (wasSolo && e.type === 'pointerup' && e.pointerType !== 'mouse') {
      const moved = Math.hypot(info.x - info.sx, info.y - info.sy);
      const now = performance.now();
      if (moved < 12 && now - info.t < 300) {
        const isDouble = lastTap && now - lastTap.t < 320 && Math.hypot(info.x - lastTap.x, info.y - lastTap.y) < 36;
        if (isDouble) {
          lastTap = null;
          if (view.s > 1.01) reset();
          else zoomAt(info.x, info.y, 2.5);
        } else {
          lastTap = { t: now, x: info.x, y: info.y };
        }
      }
    }
    rebase();
  }

  function onWheel(e) {
    e.preventDefault();
    const p = local(e);
    zoomAt(p.x, p.y, view.s * Math.exp(-e.deltaY * 0.0015));
  }

  function onKey(e) {
    const c = { x: host.clientWidth / 2, y: host.clientHeight / 2 };
    if (e.key === '+' || e.key === '=') zoomAt(c.x, c.y, view.s * 1.25);
    else if (e.key === '-' || e.key === '_') zoomAt(c.x, c.y, view.s / 1.25);
    else if (e.key === '0') reset();
    else if (e.key.startsWith('Arrow') && view.s > 1) {
      const step = 40;
      if (e.key === 'ArrowLeft') view.x += step;
      if (e.key === 'ArrowRight') view.x -= step;
      if (e.key === 'ArrowUp') view.y += step;
      if (e.key === 'ArrowDown') view.y -= step;
      apply();
    } else return;
    e.preventDefault();
  }

  host.addEventListener('pointerdown', onDown);
  host.addEventListener('pointermove', onMove);
  host.addEventListener('pointerup', onUp);
  host.addEventListener('pointercancel', (e) => {
    pointers.delete(e.pointerId);
    rebase();
  });
  host.addEventListener('wheel', onWheel, { passive: false });
  host.addEventListener('keydown', onKey);
  window.addEventListener('resize', () => { if (!host.hidden) apply(); });

  return { reset, apply };
})();

function showImage(asset, token) {
  state.assetReady = false;
  updateDeleteAvailability();
  stopGlbLoop();
  clearGlbModel();
  dom.glbHost.hidden = true;
  syncSpinControl();
  dom.imgHost.hidden = false;
  panZoom.reset();
  showOverlay('loading', 'Developing image…');
  state.retry = () => showAsset(asset);

  // Preload so the viewer swaps in only once the bitmap is ready.
  const url = contentUrl(asset);
  const loader = new Image();
  loader.onload = () => {
    if (token !== state.token) return;
    dom.pic.src = url;
    state.assetReady = true;
    updateDeleteAvailability();
    showOverlay(null);
    prefetchPair(asset);
  };
  loader.onerror = () => {
    if (token !== state.token) return;
    state.assetReady = false;
    updateDeleteAvailability();
    showOverlay('error', 'This image could not be loaded.');
  };
  loader.src = url;
}

/* ---------- GLB viewer (Three.js, lazy) ---------- */

let three = null;   // { THREE, OrbitControls, GLTFLoader }
let glb = null;     // { THREE, renderer, scene, camera, controls, model, running }

async function loadThree() {
  if (three) return three;
  const [THREE, controlsMod, loaderMod, decoderMod] = await Promise.all([
    import('three'),
    import('three/addons/controls/OrbitControls.js'),
    import('three/addons/loaders/GLTFLoader.js'),
    // Meshopt decoder for compressed GLBs (EXT_meshopt_compression)
    import('three/addons/libs/meshopt_decoder.module.js'),
  ]);
  three = { THREE, OrbitControls: controlsMod.OrbitControls, GLTFLoader: loaderMod.GLTFLoader, MeshoptDecoder: decoderMod.MeshoptDecoder };
  return three;
}

function ensureScene() {
  if (glb) return glb;
  const { THREE, OrbitControls } = three;

  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  dom.glbHost.append(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(35, 1, 0.01, 1000);

  // Studio: a procedural environment map (what PBR materials reflect, plus a
  // soft ambient base) and a fixed four-light rig. The turntable spins the
  // model through these lights, so highlights sweep across the body like a
  // display turntable. Light directions are fixed; placeRig() only moves
  // them to model-appropriate distances and sizes the shadow frustum.
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  scene.environment = makeStudioEnv(renderer, THREE);

  scene.add(new THREE.HemisphereLight(0xfff1d6, 0x1b1f26, 1.1));
  const rig = new THREE.Group();
  rig.name = 'studio-rig';
  const mkLight = (color, intensity, dir, castShadow = false) => {
    const light = new THREE.DirectionalLight(color, intensity);
    light.userData.dir = new THREE.Vector3(...dir).normalize();
    if (castShadow) {
      light.castShadow = true;
      light.shadow.mapSize.set(2048, 2048);
      light.shadow.bias = -0.0002;
    }
    rig.add(light);
  };
  mkLight(0xffffff, 2.2, [4, 8, 6], true);  // key: white, front-right-top, casts the shadow
  mkLight(0xbfd4ff, 0.8, [-5, 2.5, 5]);     // fill: cool blue, front-left, lifts the dark side
  mkLight(0xffb000, 1.6, [-6, 3, -5]);      // rim: amber, back-left, edges the silhouette
  mkLight(0xffffff, 1.1, [5, 4, -6]);       // kicker: white, back-right, second edge highlight
  scene.add(rig);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.screenSpacePanning = true;
  // Defaults: one finger rotates, two fingers pinch-zoom and pan.

  const resize = () => {
    const w = dom.glbHost.clientWidth;
    const h = dom.glbHost.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  new ResizeObserver(resize).observe(dom.glbHost);

  glb = { THREE, renderer, scene, camera, controls, model: null, running: false, spin: true, lastFrame: 0, dial: null, rig: null };
  window.__bwv_glb = glb; // dev/test handle: read-only peek at the 3D scene
  resize();
  return glb;
}

/* Procedural dark studio environment: a black room with a few soft glowing
   panels the PBR materials can reflect. Cheaper and darker than
   RoomEnvironment, and themed for this app (no washed-out white ceiling). */
function makeStudioEnv(renderer, THREE) {
  const { PMREMGenerator } = THREE;
  const pmrem = new PMREMGenerator(renderer);
  const env = new THREE.Scene();
  const panel = (w, h, color, intensity, x, y, z, lx, ly, lz) => {
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(w, h),
      new THREE.MeshBasicMaterial({
        color: new THREE.Color(color).multiplyScalar(intensity),
        side: THREE.DoubleSide,
      }),
    );
    mesh.position.set(x, y, z);
    mesh.lookAt(lx, ly, lz);
    env.add(mesh);
  };
  // big cool wash from one side, warm bounce from the other, faint overhead strip
  panel(14, 8, 0xbfd4ff, 6, -12, 6, -4, 0, 0, 0);
  panel(12, 7, 0xffb000, 3, 12, 4, 6, 0, 0, 0);
  panel(16, 2, 0xffffff, 2.2, 0, 12, 0, 0, 0, 0);
  const tex = pmrem.fromScene(env, 0.04).texture;
  pmrem.dispose();
  return tex;
}

function loadGltf(url, onProgress) {
  return new Promise((resolve, reject) => {
    const loader = new three.GLTFLoader();
    if (three.MeshoptDecoder) loader.setMeshoptDecoder(three.MeshoptDecoder);
    loader.load(
      url,
      (gltf) => resolve(gltf),
      (ev) => { if (ev.lengthComputable) onProgress(Math.round((ev.loaded / ev.total) * 100)); },
      (err) => reject(err instanceof Error ? err : new Error('The model file could not be parsed.')),
    );
  });
}

function disposeObject(obj) {
  obj.traverse((node) => {
    if (node.geometry) node.geometry.dispose();
    const mats = Array.isArray(node.material) ? node.material : node.material ? [node.material] : [];
    for (const m of mats) {
      for (const key of Object.keys(m)) {
        const v = m[key];
        if (v && v.isTexture) v.dispose();
      }
      m.dispose();
    }
  });
}

function clearGlbModel() {
  if (!glb || !glb.model) return;
  glb.scene.remove(glb.model);
  disposeObject(glb.model);
  glb.model = null;
  glb.dial = null;
}

/* Pedestal dial under the model: black base disc + radial tick marks, like a
   display turntable. Parented to the model so it spins with the turntable and
   stays grounded under manual orbit. Sized from the footprint's half-diagonal
   so the model stays on the dial at every spin angle. */
function buildPedestalDial(size) {
  const { THREE } = glb;
  const dial = new THREE.Group();
  dial.name = 'pedestal-dial';

  // Half-diagonal of the XZ footprint: the radius the corners sweep while spinning.
  const R = 0.5 * Math.hypot(size.x, size.z) || 1;

  const disc = new THREE.Mesh(
    new THREE.CircleGeometry(R * 0.95, 72),
    new THREE.MeshBasicMaterial({
      color: 0x050505, transparent: true, opacity: 0.85, depthWrite: false, toneMapped: false,
    }),
  );
  disc.rotation.x = -Math.PI / 2;
  disc.renderOrder = 1;
  dial.add(disc);

  // All ticks in one InstancedMesh: 72 ticks, three tiers.
  // major every 90°, mid every 30°, minor every 5°.
  const TICKS = 72;
  const tickMat = new THREE.MeshBasicMaterial({
    color: 0xffffff, transparent: true, opacity: 0.9, depthWrite: false, toneMapped: false,
  });
  const ticks = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1), tickMat, TICKS);
  ticks.renderOrder = 2;

  const qFlat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);
  const qYaw = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 1, 0);
  const m = new THREE.Matrix4();
  const pos = new THREE.Vector3();
  const scale = new THREE.Vector3();

  for (let i = 0; i < TICKS; i++) {
    const a = (i / TICKS) * Math.PI * 2;
    const major = i % 18 === 0;
    const mid = i % 6 === 0;
    const len = R * (major ? 0.1 : mid ? 0.06 : 0.035);
    const w = R * (major ? 0.02 : mid ? 0.012 : 0.008);
    const d = R * 0.98 + len / 2;                 // ticks radiate just outside the disc rim

    // Lay the unit plane flat, then yaw it to angle a; its long axis points outward.
    qYaw.setFromAxisAngle(up, -a).multiply(qFlat);
    pos.set(Math.cos(a) * d, 0, Math.sin(a) * d);
    scale.set(len, w, 1);
    m.compose(pos, qYaw, scale);
    ticks.setMatrixAt(i, m);
  }
  ticks.instanceMatrix.needsUpdate = true;
  dial.add(ticks);

  return dial;
}

function frameModel(object) {
  const { THREE, camera, controls } = glb;
  const box = new THREE.Box3().setFromObject(object);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  object.position.sub(center);

  const maxDim = Math.max(size.x, size.y, size.z) || 1;
  // The pedestal dial sweeps the footprint's half-diagonal; frame wide enough for it.
  const spanXZ = Math.hypot(size.x, size.z);
  const fit = Math.max(maxDim, spanXZ * 0.95);
  const vFov = THREE.MathUtils.degToRad(camera.fov);
  const hFov = 2 * Math.atan(Math.tan(vFov / 2) * camera.aspect);
  const fov = Math.min(vFov, hFov);
  const dist = (fit / 2) / Math.tan(fov / 2) * 1.35;

  camera.near = maxDim / 100;
  camera.far = maxDim * 100;
  camera.updateProjectionMatrix();
  camera.position.set(dist * 0.55, dist * 0.35, dist);
  controls.target.set(0, 0, 0);
  controls.minDistance = maxDim * 0.3;
  controls.maxDistance = maxDim * 8;
  controls.update();

  // Aim the rig's lights at the model from their fixed directions, at a
  // distance that scales with the fit distance. Directional shading only
  // depends on direction, so colors stay identical; distances + shadow
  // frustum make self-shadowing correct at any beast size.
  if (glb) {
    if (!glb.rig) glb.rig = glb.scene.getObjectByName('studio-rig');
    const rig = glb.rig;
    if (rig) {
      // Snapshot first: configuring lights must not race rig mutation.
      const lights = rig.children.filter((c) => c.isDirectionalLight);
      for (const light of lights) {
        light.position.copy(light.userData.dir).multiplyScalar(dist * 1.6);
        // Target sits at the model's origin (0,0,0); it isn't in the scene
        // graph, so update its world matrix manually (per three.js docs).
        light.target.position.set(0, 0, 0);
        light.target.updateMatrixWorld();
        if (light.castShadow) {
          const cam = light.shadow.camera;
          const s = fit * 0.75;
          cam.left = -s; cam.right = s; cam.top = s; cam.bottom = -s;
          cam.near = dist * 0.4;
          cam.far = dist * 3.2;
          cam.updateProjectionMatrix();
        }
      }
    }
  }

  // Every mesh casts and receives: legs shadow the belly, head shadows the
  // neck — the shading story that makes the turntable read as lit.
  object.traverse((node) => {
    if (node.isMesh) { node.castShadow = true; node.receiveShadow = true; }
  });

  // Ground the dial at the model's lowest point so it never clips the mesh.
  if (glb) {
    const dial = buildPedestalDial(size);
    dial.position.y = box.min.y - object.position.y - maxDim * 0.002;
    glb.dial = dial;
    object.add(dial);                          // rides along with turntable + manual orbit
  }
}

function startGlbLoop() {
  if (!glb || glb.running) return;
  glb.running = true;
  glb.lastFrame = performance.now();
  glb.renderer.setAnimationLoop((now) => {
    const dt = Math.min((now - glb.lastFrame) / 1000, 0.1); // clamp after tab switches
    glb.lastFrame = now;
    // Turntable: one full turn about every 24 seconds, independent of frame rate.
    if (glb.spin && glb.model) glb.model.rotation.y += dt * (Math.PI * 2 / 24);
    glb.controls.update();
    glb.renderer.render(glb.scene, glb.camera);
  });
}

// The turntable button only makes sense when a 3D model is on screen.
function syncSpinControl() {
  const show = !!(glb && glb.model && !dom.glbHost.hidden);
  dom.spinWrap.hidden = !show;
}

function setSpin(on) {
  if (!glb) return;
  glb.spin = on;
  dom.spinBtn.classList.toggle('is-active', on);
  dom.spinBtn.setAttribute('aria-pressed', String(on));
  dom.spinBtn.textContent = on ? 'Turntable' : 'Turntable off';
}

dom.spinBtn.addEventListener('click', () => { if (glb) setSpin(!glb.spin); });

function stopGlbLoop() {
  if (!glb || !glb.running) return;
  glb.renderer.setAnimationLoop(null);
  glb.running = false;
}

async function showGlb(asset, token) {
  state.assetReady = false;
  updateDeleteAvailability();
  stopGlbLoop();
  clearGlbModel();
  dom.imgHost.hidden = true;
  dom.glbHost.hidden = false;
  syncSpinControl();
  showOverlay('loading', 'Spooling model…');
  state.retry = () => showAsset(asset);

  try {
    await loadThree();
    if (token !== state.token) return;
    ensureScene();

    const gltf = await loadGltf(contentUrl(asset), (pct) => {
      if (token === state.token) dom.loadingText.textContent = `Spooling model… ${pct}%`;
    });

    if (token !== state.token) {
      disposeObject(gltf.scene);
      return;
    }

    clearGlbModel();
    glb.model = gltf.scene;
    glb.scene.add(gltf.scene);
    frameModel(gltf.scene);
    state.assetReady = true;
    updateDeleteAvailability();
    showOverlay(null);
    syncSpinControl();
    startGlbLoop();
    prefetchPair(asset);
  } catch (err) {
    if (token !== state.token) return;
    state.assetReady = false;
    updateDeleteAvailability();
    const offline = !three;
    showOverlay(
      'error',
      offline
        ? 'The 3D engine could not be downloaded. Check the connection and retry.'
        : err.message || 'The model could not be loaded.',
    );
  }
}

/* ---------- Prefetch ---------- */

/* The library holds ~30 MB GLBs; the browser cache can only help on repeat
   views, so after a model finishes loading, quietly warm the cache with its
   paired PNG (what the PNG toggle needs). Owner signed URLs rotate daily, so
   prefetched bytes stay valid and reusable. Neighbouring GLBs are NOT
   prefetched — they are the very megabytes we're trying not to double-fetch. */
const prefetchCache = new Set();

function prefetchUrl(url) {
  if (!url || prefetchCache.has(url)) return;
  prefetchCache.add(url);
  fetch(url, { priority: 'low' }).catch(() => prefetchCache.delete(url));
}

function prefetchPair(asset) {
  if (!asset || state.role == null) return;
  const token = state.token; // if the user moves on before the timer fires, skip
  setTimeout(() => {
    if (state.token !== token) return;
    const pair = state.assets.find((a) => keyOf(a.id) === keyOf(asset.paired_image_id));
    if (pair) prefetchUrl(pair.content_url);
  }, 2500); // let the just-loaded model settle before pulling more megabytes
}

/* ---------- Data loading ---------- */

async function loadAssets({ selectId = null } = {}) {
  const hadItems = state.assets.length > 0;
  if (!hadItems) renderSkeleton();
  showOverlay(null);

  try {
    const list = await api('/assets');
    state.assets = Array.isArray(list) ? list : [];
    renderStrip();
    if (state.cardsOpen) renderCardsRail();

    if (!state.assets.length) {
      clearViewer();
      showEmpty();
      return;
    }

    const wanted = selectId != null
      ? state.assets.find((a) => keyOf(a.id) === keyOf(selectId))
      : null;
    const keep = state.assets.find((a) => keyOf(a.id) === keyOf(state.selectedId));
    select((wanted || keep || state.assets[0]).id, { force: !keep || !!wanted });
  } catch (err) {
    if (err.status === 403 && state.role === 'guest') {
      try {
        const me = await api('/guest/me', { keepSession: true });
        if (me.expired) {
          enterGuest(me);
          return;
        }
      } catch { /* show the original access error below */ }
    }
    if (err.status === 401) return; // api() already switched to the sign-in view
    state.retry = () => loadAssets({ selectId });
    dom.strip.replaceChildren();
    dom.count.textContent = '--';
    showOverlay('error', err.message);
  }
}

async function handleFiles(fileList) {
  const files = [...fileList];
  dom.fileInput.value = '';

  const valid = files.filter((f) => UPLOAD_EXT.includes(extOf(f.name)));
  const skipped = files.length - valid.length;
  if (skipped) showToast(`${skipped} file${skipped > 1 ? 's' : ''} skipped. Use GLB, PNG, JPG or WEBP.`, 'error');
  if (!valid.length) return;

  setBusy(true);
  let lastId = null;
  let ok = 0;
  const failed = [];

  for (let i = 0; i < valid.length; i++) {
    const file = valid[i];
    showToast(`Uploading ${i + 1} of ${valid.length}: ${file.name}`, 'info', { sticky: true });
    const body = new FormData();
    body.append('file', file, file.name);
    try {
      const meta = await api('/assets', { method: 'POST', body });
      ok++;
      lastId = meta?.id ?? lastId;
    } catch (err) {
      failed.push(`${file.name}: ${err.message}`);
    }
  }

  setBusy(false);

  if (ok) await loadAssets({ selectId: lastId });

  if (failed.length) {
    showToast(`${failed.length} upload${failed.length > 1 ? 's' : ''} failed. ${failed[0]}`, 'error');
  } else {
    showToast(`${ok} asset${ok > 1 ? 's' : ''} added to the reel.`, 'success');
  }
}

async function deleteAsset(id) {
  if (state.busy) return;
  const idx = state.assets.findIndex((a) => keyOf(a.id) === keyOf(id));
  if (idx < 0) return;

  state.busy = true;
  setBusy(true);
  try {
    await api(`/assets/${encodeURIComponent(id)}`, { method: 'DELETE' });
  } catch (err) {
    setBusy(false);
    if (err.status !== 404) {
      showToast(`Delete failed. ${err.message}`, 'error');
      return;
    }
    // Already gone server-side: fall through and refresh the reel.
  }
  setBusy(false);

  const owner = pairedOwnerOf(state.assets[idx]);
  state.assets.splice(idx, 1);
  for (const g of state.assets) {
    if (isGlb(g) && g.paired_image_id != null && keyOf(g.paired_image_id) === keyOf(id)) {
      Object.assign(g, {
        paired_image_id: null, paired_image_name: null,
        paired_image_content_url: null, paired_image_thumbnail_url: null,
      });
    }
    // A stats back whose base art was just deleted becomes an orphan entry.
    if (g.stats_card_id != null && keyOf(g.stats_card_id) === keyOf(id)) {
      g.stats_card_id = null; g.stats_card_name = null;
      g.stats_card_content_url = null; g.stats_card_thumbnail_url = null;
    }
    if (g.base_art_id != null && keyOf(g.base_art_id) === keyOf(id)) {
      g.base_art_id = null;
    }
  }
  // Deleting a paired PNG keeps its model on screen (in model view).
  const next = owner ?? state.assets[idx] ?? state.assets[idx - 1] ?? null;
  if (owner) state.viewMode = 'model';
  state.selectedId = null;
  state.highlightedId = null;
  renderStrip();
  if (state.cardsOpen) {
    // If the shown card was deleted, hop to a neighbouring card.
    if (keyOf(state.cardCursor) === keyOf(id)) {
      state.cardCursor = null;
      const entries = cardEntries();
      if (entries.length) openCard((entries[idx] ?? entries[entries.length - 1]).id);
      else {
        dom.cardsCaption.textContent = '';
        dom.cardFrontImg.removeAttribute('src');
        dom.cardBackImg.removeAttribute('src');
        dom.cardBackEmpty.hidden = true;
        dom.cardsLoading.hidden = true;
      }
    }
    renderCardsRail();
  }

  if (next) {
    select(next.id, { force: true });
  } else {
    clearViewer();
    showEmpty();
  }
  showToast('Erased from archive.', 'success');
}

/* ---------- Auth (Neon Auth via same-origin /api/neon-auth proxy) ---------- */

// Vendored minimal client (plain fetch) — works on LAN addresses with no
// internet access, where importing the SDK from a CDN would fail.
async function loadAuthClient() {
  const { createAuthClient } = await import('./auth-client.js');
  return createAuthClient();
}

const AUTH_COPY = {
  signin: { kicker: 'Private archive', title: 'Sign in', submit: 'Sign in', autocomplete: 'current-password' },
  signup: { kicker: 'New recruit', title: 'Create account', submit: 'Create account', autocomplete: 'new-password' },
};

function setAuthView(view) {
  dom.app.dataset.auth = view; // 'pending' | 'signed-out' | 'signed-in'
}

function showAuthError(message) {
  dom.authError.textContent = message;
  dom.authError.hidden = !message;
}

function setAuthBusy(busy) {
  state.authBusy = busy;
  dom.authSubmit.disabled = busy;
  dom.authEmail.disabled = busy;
  dom.authPassword.disabled = busy;
}

function setAuthMode(mode) {
  const copy = AUTH_COPY[mode];
  state.authMode = mode;
  dom.authKicker.textContent = copy.kicker;
  dom.authTitle.textContent = copy.title;
  dom.authSubmit.textContent = copy.submit;
  dom.authPassword.autocomplete = copy.autocomplete;
  dom.authPassword.minLength = mode === 'signup' ? 8 : 0;
  for (const tab of dom.authTabs) {
    tab.setAttribute('aria-selected', String(tab.dataset.mode === mode));
  }
  showAuthError('');
}

async function currentUser() {
  try {
    const { data } = await state.authClient.getSession();
    return data?.user ?? null;
  } catch {
    return null;
  }
}

function enterApp() {
  clearTimeout(state.guestExpiryTimer);
  state.guest = null;
  setRole('owner');
  setAuthView('signed-in');
  dom.authPassword.value = '';
  showAuthError('');
  loadAssets();
  refreshGuests({ silent: true }); // badge only; the manager loads on open
}

function onSignedOut() {
  clearTimeout(state.guestExpiryTimer);
  state.assets = [];
  state.selectedId = null;
  state.highlightedId = null;
  state.cardsOpen = false;
  state.cardCursor = null;
  state.cardSide = 'front';
  state.cardsToken++;
  dom.app.dataset.view = 'reel';
  dom.cardsView.hidden = true;
  dom.cardsBtn.setAttribute('aria-pressed', 'false');
  dom.cardsBtn.textContent = 'Cards';
  if (dom.dialog.open) dom.dialog.close();
  if (dom.guestsDialog.open) dom.guestsDialog.close();
  clearViewer(); // also bumps state.token, dropping in-flight loads
  renderStrip();
  dom.count.textContent = '--';
  showOverlay('');
  setBusy(false);
  state.guests = [];
  state.guest = null;
  setRole(null);
  setAuthView('signed-out');
}

async function boot() {
  setAuthView('pending');
  setAuthMode(state.authMode);
  try {
    state.authClient = await loadAuthClient();
  } catch {
    dom.authSubmit.disabled = true;
    showAuthError('Sign-in service is unreachable. Guest codes still work.');
  }
  if (await currentUser()) {
    enterApp();
    return;
  }
  if (await restoreGuest()) return;
  setAuthView('signed-out');
}

for (const tab of dom.authTabs) {
  tab.addEventListener('click', () => setAuthMode(tab.dataset.mode));
}

dom.authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (state.authBusy || !state.authClient) return;

  const email = dom.authEmail.value.trim();
  const password = dom.authPassword.value;
  const signup = state.authMode === 'signup';

  setAuthBusy(true);
  showAuthError('');
  try {
    const result = signup
      ? await state.authClient.signUp.email({ email, password, name: email.split('@')[0] })
      : await state.authClient.signIn.email({ email, password });
    if (result?.error) throw new Error(result.error.message || 'Authentication failed.');

    if (await currentUser()) {
      enterApp();
    } else if (signup) {
      // Account created without a session (e.g. email verification required).
      setAuthMode('signin');
      showToast('Account created. Verify your email, then sign in.', 'success');
    } else {
      throw new Error('Sign-in did not start a session.');
    }
  } catch (err) {
    showAuthError(err.message || 'Something went wrong. Try again.');
  } finally {
    setAuthBusy(false);
  }
});

dom.signOutBtn.addEventListener('click', async () => {
  dom.signOutBtn.disabled = true;
  try {
    await state.authClient?.signOut();
  } catch { /* clear the local view regardless */ }
  dom.signOutBtn.disabled = false;
  onSignedOut();
  setAuthMode('signin');
  showToast('Signed out.', 'success');
});

/* ---------- Guest access & owner guest manager ---------- */

function setRole(role) {
  state.role = role;
  if (role) dom.app.dataset.role = role;
  else delete dom.app.dataset.role;
}

// Readable expiry stamp, e.g. "12 JAN 2027, 14:30".
function formatStamp(s) {
  const d = new Date(s);
  if (!s || Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).toUpperCase();
}

function setTone(el, message, tone = '') {
  el.textContent = message;
  el.dataset.tone = tone;
  el.hidden = !message;
}

function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/* Guest entry (inside the signed-out auth card) */

function showGuestError(message) {
  setTone(dom.guestError, message, 'error');
}

function setGuestBusy(busy) {
  state.guestBusy = busy;
  dom.guestSubmit.disabled = busy;
  dom.guestCode.disabled = busy;
  dom.guestName.disabled = busy;
}

async function restoreGuest() {
  try {
    const me = await api('/guest/me', { keepSession: true });
    enterGuest(me);
    return true;
  } catch {
    return false;
  }
}

function enterGuest(me) {
  setRole('guest');
  clearTimeout(state.guestExpiryTimer);
  state.guest = {
    name: me.name || '', expiresAt: me.expires_at, expired: !!me.expired,
    renewalPending: !!me.renewal_pending,
  };
  setAuthView('signed-in');
  dom.guestCode.value = '';
  showGuestError('');
  showAuthError('');
  renderGuestBar();
  if (state.guest.expired) {
    showExpired();
    return;
  }
  const armExpiry = () => {
    const remaining = new Date(state.guest?.expiresAt || 0).getTime() - Date.now();
    if (!state.guest || remaining <= 0) {
      if (state.guest) {
        state.guest.expired = true;
        renderGuestBar();
        showExpired();
      }
      return;
    }
    state.guestExpiryTimer = setTimeout(armExpiry, Math.min(remaining, 2147483000));
  };
  armExpiry();
  loadAssets();
}

function renderGuestBar() {
  const g = state.guest;
  if (!g) return;
  const when = formatStamp(g.expiresAt);
  dom.guestBar.dataset.expired = String(g.expired);
  dom.guestBarName.textContent = g.name || 'Guest';
  dom.guestBarExpiry.textContent = when
    ? (g.expired ? `Pass ended ${when}` : `Valid until ${when}`)
    : (g.expired ? 'Pass ended' : 'Active pass');
}

// Expired pass: no archive access, only the renewal request panel.
function showExpired() {
  state.assets = [];
  state.selectedId = null;
  state.highlightedId = null;
  state.cardsOpen = false;
  state.cardCursor = null;
  state.cardSide = 'front';
  state.cardsToken++;
  dom.app.dataset.view = 'reel';
  dom.cardsView.hidden = true;
  dom.cardsBtn.setAttribute('aria-pressed', 'false');
  dom.cardsBtn.textContent = 'Cards';
  state.retry = null;
  clearViewer();
  renderStrip();
  dom.count.textContent = '--';
  dom.renewalName.value = state.guest?.name || '';
  dom.renewalNote.value = '';
  if (state.guest?.renewalPending) {
    setTone(dom.renewalStatus, 'A renewal request is already with the owner.', 'success');
    dom.renewalSubmit.disabled = true;
  } else {
    setTone(dom.renewalStatus, '');
    dom.renewalSubmit.disabled = false;
  }
  showOverlay('expired');
}

dom.guestForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (state.guestBusy) return;
  const code = dom.guestCode.value.trim();
  const name = dom.guestName.value.trim();
  if (!code || !name) {
    showGuestError('Enter the access code and your name.');
    return;
  }

  setGuestBusy(true);
  showGuestError('');
  try {
    await api('/guest/redeem', { method: 'POST', body: { code, name }, keepSession: true });
    enterGuest(await api('/guest/me', { keepSession: true }));
  } catch (err) {
    showGuestError(err.message || 'That code was not accepted.');
  } finally {
    setGuestBusy(false);
  }
});

dom.guestRenewBtn.addEventListener('click', async () => {
  if (state.guestBusy) return;
  const code = dom.guestCode.value.trim();
  const name = dom.guestName.value.trim();
  const note = dom.guestNote.value.trim();
  if (!code || !name) {
    setTone(dom.guestRenewStatus, 'Enter the access code and your name.', 'error');
    return;
  }
  setGuestBusy(true);
  dom.guestRenewBtn.disabled = true;
  setTone(dom.guestRenewStatus, 'Sending request…');
  try {
    await api('/guest/renewal-by-code', { method: 'POST', body: { code, name, note }, keepSession: true });
    setTone(dom.guestRenewStatus, 'Request sent. The owner will review it and send you a new code if approved.', 'success');
    dom.guestCode.value = '';
    dom.guestNote.value = '';
  } catch (err) {
    setTone(dom.guestRenewStatus, err.message || 'Request failed. Try again.', 'error');
  } finally {
    setGuestBusy(false);
    dom.guestRenewBtn.disabled = false;
  }
});

dom.renewalForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (state.renewalBusy || !state.guest) return;
  const name = dom.renewalName.value.trim();
  const note = dom.renewalNote.value.trim();

  state.renewalBusy = true;
  dom.renewalSubmit.disabled = true;
  setTone(dom.renewalStatus, 'Sending request…');
  try {
    await api('/guest/renewal', { method: 'POST', body: { name, note }, keepSession: true });
    state.guest.renewalPending = true;
    setTone(dom.renewalStatus, 'Request sent. The owner will review it.', 'success');
  } catch (err) {
    setTone(dom.renewalStatus, err.message || 'Request failed. Try again.', 'error');
    dom.renewalSubmit.disabled = false;
  } finally {
    state.renewalBusy = false;
  }
});

dom.guestCheckAccess.addEventListener('click', async () => {
  dom.guestCheckAccess.disabled = true;
  try {
    const me = await api('/guest/me', { keepSession: true });
    enterGuest(me);
  } catch (err) {
    setTone(dom.renewalStatus, err.message || 'Could not refresh access status.', 'error');
  } finally {
    dom.guestCheckAccess.disabled = false;
  }
});

dom.guestSignOutBtn.addEventListener('click', async () => {
  dom.guestSignOutBtn.disabled = true;
  try {
    await api('/guest/sign-out', { method: 'POST', keepSession: true });
  } catch { /* clear the local view regardless */ }
  dom.guestSignOutBtn.disabled = false;
  onSignedOut();
  setAuthMode('signin');
  showToast('Signed out.', 'success');
});

/* Owner: guest manager dialog */

function setGuestsStatus(message, tone = '') {
  setTone(dom.guestsStatus, message, tone);
}

// Stable status from the API fields; the server remains the source of truth.
function guestStatus(g) {
  if (g.revoked_at) return { key: 'revoked', label: 'Revoked' };
  if (g.expires_at && new Date(g.expires_at) <= new Date()) return { key: 'expired', label: 'Expired' };
  if (!g.redeemed_at) return { key: 'unclaimed', label: 'Unclaimed' };
  return { key: 'active', label: 'Active' };
}

function daysField(value = 7) {
  const label = el('label', 'mini-field');
  label.append(el('span', '', 'Days'));
  const input = el('input');
  Object.assign(input, { type: 'number', min: '1', max: '365', step: '1', value: String(value), inputMode: 'numeric', required: true });
  label.append(input);
  return { label, input };
}

function renewalRow(g) {
  const name = g.renewal_guest_name || g.guest_name || 'Guest';
  const li = el('li', 'row');
  const main = el('div', 'row-main');
  main.append(el('span', 'row-name', name), el('span', 'row-sub', g.renewal_note || 'No note attached'));

  const actions = el('div', 'row-actions');
  const { label, input } = daysField(7);
  const approve = el('button', 'btn btn-primary btn-sm', 'Approve');
  const deny = el('button', 'btn btn-danger btn-sm', 'Deny');
  approve.type = deny.type = 'button';
  approve.setAttribute('aria-label', `Approve renewal for ${name}`);
  deny.setAttribute('aria-label', `Deny renewal for ${name}`);
  approve.addEventListener('click', () => decideRenewal(g, 'approve', input));
  deny.addEventListener('click', () => decideRenewal(g, 'deny', input));
  actions.append(label, approve, deny);

  li.append(main, actions);
  return li;
}

function guestRow(g) {
  const status = guestStatus(g);
  const name = g.guest_name || 'Unclaimed code';
  const when = formatStamp(g.expires_at);
  const expiryLabel = status.key === 'unclaimed' ? 'Redeem by' : (status.key === 'active' ? 'Access until' : 'Until');
  const li = el('li', 'row');
  const main = el('div', 'row-main');
  main.append(el('span', 'row-name', name), el('span', 'row-sub', when ? `${expiryLabel} ${when}` : 'No expiry'));

  const actions = el('div', 'row-actions');
  const chip = el('span', 'chip', status.label);
  chip.dataset.status = status.key;
  actions.append(chip);
  if (!g.revoked_at) {
    const revoke = el('button', 'btn btn-danger btn-sm', 'Revoke');
    revoke.type = 'button';
    revoke.setAttribute('aria-label', `Revoke ${name}`);
    revoke.addEventListener('click', () => revokeGuest(g));
    actions.append(revoke);
  }

  li.append(main, actions);
  return li;
}

function renderGuests() {
  const pending = state.guests.filter((g) => g.renewal_id != null);
  dom.renewList.replaceChildren(...pending.map(renewalRow));
  dom.renewEmpty.hidden = pending.length > 0;
  dom.renewCount.textContent = String(pending.length);

  dom.guestsBadge.textContent = String(pending.length);
  dom.guestsBadge.hidden = pending.length === 0;
  dom.guestsBtn.setAttribute(
    'aria-label',
    pending.length ? `Guests, ${pending.length} pending renewal${pending.length > 1 ? 's' : ''}` : 'Guests',
  );

  const rows = state.guests.length
    ? state.guests.map(guestRow)
    : [el('li', 'empty-note', 'No codes issued yet.')];
  dom.guestList.replaceChildren(...rows);
}

async function refreshGuests({ silent = false } = {}) {
  if (state.role !== 'owner') return;
  try {
    const list = await api('/owner/guests');
    state.guests = Array.isArray(list) ? list : [];
    renderGuests();
    if (!silent) setGuestsStatus('');
  } catch (err) {
    if (err.status === 401) return;
    if (!silent) setGuestsStatus(err.message, 'error');
  }
}

function showIssued(created, days) {
  dom.issuedCode.textContent = created.code;
  dom.issuedMeta.textContent = `${days}-day access · Code redeem by ${formatStamp(created.expires_at) || 'see list'}`;
  dom.issuedQr.hidden = false;
  dom.issuedQr.src = `${API}/owner/guests/${encodeURIComponent(created.id)}/qr`;
  dom.issuedCopyBtn.textContent = 'Copy code';
  dom.issued.hidden = false;
}

// The one-time code is cleared from the DOM once dismissed or when the dialog closes.
function hideIssued() {
  dom.issued.hidden = true;
  dom.issuedCode.textContent = '';
  dom.issuedQr.removeAttribute('src');
  dom.issuedQr.hidden = true;
}

async function decideRenewal(g, decision, input) {
  if (state.manageBusy || !input.reportValidity()) return;
  state.manageBusy = true;
  setGuestsStatus(decision === 'approve' ? 'Approving…' : 'Denying…');
  try {
    await api(`/owner/renewals/${encodeURIComponent(g.renewal_id)}/${decision}`, {
      method: 'POST',
      body: { days: Number(input.value) },
    });
    showToast(decision === 'approve' ? 'Renewal approved.' : 'Renewal denied.', 'success');
    await refreshGuests();
  } catch (err) {
    setGuestsStatus(err.message, 'error');
  } finally {
    state.manageBusy = false;
  }
}

async function revokeGuest(g) {
  const name = g.guest_name || 'this unclaimed code';
  if (state.manageBusy || !window.confirm(`Revoke access for ${name}?`)) return;
  state.manageBusy = true;
  setGuestsStatus('Revoking…');
  try {
    await api(`/owner/guests/${encodeURIComponent(g.id)}/revoke`, { method: 'POST' });
    showToast('Access revoked.', 'success');
    await refreshGuests();
  } catch (err) {
    setGuestsStatus(err.message, 'error');
  } finally {
    state.manageBusy = false;
  }
}

dom.guestsBtn.addEventListener('click', () => {
  if (state.role !== 'owner' || dom.guestsDialog.open) return;
  setGuestsStatus('Loading…');
  dom.guestsDialog.showModal();
  refreshGuests();
});

dom.guestsCloseBtn.addEventListener('click', () => dom.guestsDialog.close());
dom.guestsDialog.addEventListener('close', hideIssued);

dom.issueForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (state.manageBusy || !dom.issueDays.reportValidity()) return;
  const days = Number(dom.issueDays.value);
  state.manageBusy = true;
  dom.issueBtn.disabled = true;
  setGuestsStatus('Creating code…');
  try {
    const created = await api('/owner/guests', { method: 'POST', body: { days } });
    showIssued(created, days);
    setGuestsStatus('');
    await refreshGuests({ silent: true });
  } catch (err) {
    setGuestsStatus(err.message, 'error');
  } finally {
    state.manageBusy = false;
    dom.issueBtn.disabled = false;
  }
});

dom.issuedQr.addEventListener('error', () => { dom.issuedQr.hidden = true; });

dom.issuedCopyBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(dom.issuedCode.textContent);
    dom.issuedCopyBtn.textContent = 'Copied';
  } catch {
    showToast('Copy failed. Select the code and copy it by hand.', 'error');
  }
});

dom.issuedDismissBtn.addEventListener('click', hideIssued);

/* ---------- Model / paired PNG toggle ---------- */

dom.modelViewBtn.addEventListener('click', () => setModelView('model'));
dom.pairedImageBtn.addEventListener('click', () => setModelView('image'));

function setModelView(mode) {
  const asset = currentAsset();
  if (!asset || !isGlb(asset) || !asset.paired_image_content_url) return;
  state.viewMode = mode;
  setMeta(asset);
  const token = ++state.token;
  state.assetReady = false;
  updateDeleteAvailability();
  if (mode === 'image') showImage({ ...asset, content_url: asset.paired_image_content_url }, token);
  else showGlb(asset, token);
}

/* ---------- Cards view (beast card gallery) ---------- */

/* A card entry is a piece of card art: a base image, or a stats back whose
   base art is missing. Stats backs that already have their base art are
   reached by flipping, never as separate entries. GLBs are not cards. */
function cardEntries() {
  return state.assets
    .filter((a) => !isGlb(a) && !(a.is_stats_card && a.base_art_id != null))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || keyOf(a.id).localeCompare(keyOf(b.id)));
}

function displayName(asset) {
  return (asset?.name || '').replace(/\.[^.]+$/, '').replace(/\s+(stats?|stat[\s_-]*card|card[\s_-]*back|back)$/i, '').trim() || asset?.name || '';
}

function renderCardsRail() {
  const entries = cardEntries();
  dom.cardsEmpty.hidden = entries.length > 0;
  const frag = document.createDocumentFragment();
  entries.forEach((asset) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'card-tile';
    btn.dataset.id = keyOf(asset.id);
    btn.setAttribute('aria-pressed', String(keyOf(asset.id) === keyOf(state.cardCursor)));

    const img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    img.draggable = false;
    if (asset.thumbnail_url) img.src = asset.thumbnail_url;
    img.addEventListener('error', () => img.remove(), { once: true });

    const label = document.createElement('span');
    label.className = 'card-tile-label';
    label.textContent = displayName(asset);

    btn.append(img, label);
    btn.addEventListener('click', () => openCard(asset.id));
    li.append(btn);
    frag.append(li);
  });
  dom.cardsList.replaceChildren(frag);
}

function paintCardCursor() {
  for (const btn of dom.cardsList.querySelectorAll('.card-tile')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.id === keyOf(state.cardCursor)));
    if (btn.dataset.id === keyOf(state.cardCursor)) btn.scrollIntoView({ block: 'nearest' });
  }
}

function setCardSide(side) {
  state.cardSide = side;
  dom.cardsTrack.dataset.side = side;
  dom.cardFlipBtn.textContent = side === 'front' ? 'Stats back' : 'Card art';
  dom.cardFlipBtn.setAttribute('aria-pressed', String(side === 'back'));
}

async function openCard(id) {
  const asset = state.assets.find((a) => keyOf(a.id) === keyOf(id));
  if (!asset) return;
  state.cardCursor = asset.id;
  paintCardCursor();
  setCardSide('front');

  const token = ++state.cardsToken;
  dom.cardsLoading.hidden = false;
  const back = asset.stats_card_id != null
    ? state.assets.find((a) => keyOf(a.id) === keyOf(asset.stats_card_id)) : null;

  const frontUrl = asset.content_url;
  await preloadImage(frontUrl);
  if (token !== state.cardsToken || !state.cardsOpen) return;

  dom.cardFrontImg.src = frontUrl;
  dom.cardFrontImg.alt = `${displayName(asset)} card art`;

  if (back) {
    // Warm the back after the front is visible so the first swipe is instant.
    preloadImage(back.content_url).then(() => {
      if (token !== state.cardsToken) return;
      dom.cardBackImg.src = back.content_url;
      dom.cardBackImg.alt = `${displayName(back)} stats back`;
    });
    dom.cardBackImg.removeAttribute('src');
    dom.cardBackEmpty.hidden = true;
  } else {
    dom.cardBackImg.removeAttribute('src');
    dom.cardBackEmpty.hidden = false;
    dom.cardBackMissingName.textContent = `${displayName(asset)} Stats.png`;
  }

  dom.cardsCaption.textContent = displayName(asset);
  dom.cardsLoading.hidden = true;
}

function preloadImage(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = img.onerror = () => resolve();
    img.src = url;
  });
}

function stepCard(delta) {
  const entries = cardEntries();
  if (!entries.length) return;
  const idx = entries.findIndex((a) => keyOf(a.id) === keyOf(state.cardCursor));
  const next = idx === -1 ? (delta > 0 ? 0 : entries.length - 1) : idx + delta;
  if (next < 0 || next >= entries.length) return;
  openCard(entries[next].id);
}

function flipCard() {
  const asset = state.assets.find((a) => keyOf(a.id) === keyOf(state.cardCursor));
  if (!asset || asset.stats_card_id == null) return;
  setCardSide(state.cardSide === 'front' ? 'back' : 'front');
}

function setCardsOpen(open) {
  state.cardsOpen = open;
  dom.app.dataset.view = open ? 'cards' : 'reel';
  dom.cardsView.hidden = !open;
  dom.cardsBtn.setAttribute('aria-pressed', String(open));
  dom.cardsBtn.textContent = open ? 'Reel' : 'Cards';
  if (open) {
    renderCardsRail();
    const entries = cardEntries();
    if (!entries.length) {
      dom.cardsCaption.textContent = '';
      dom.cardFrontImg.removeAttribute('src');
      dom.cardBackImg.removeAttribute('src');
      dom.cardBackEmpty.hidden = true;
      dom.cardsLoading.hidden = true;
    } else {
      const keep = entries.find((a) => keyOf(a.id) === keyOf(state.cardCursor));
      openCard((keep || entries[0]).id);
    }
  } else {
    state.cardsToken++; // drop in-flight card paints
  }
}

dom.cardsBtn.addEventListener('click', () => setCardsOpen(!state.cardsOpen));
dom.cardFlipBtn.addEventListener('click', flipCard);

/* Swipe between front and back: drag the track, flip past the threshold. */
(() => {
  const track = dom.cardsTrack;
  const stage = dom.cardsStage;
  let startX = null;
  let active = false;

  const flipThreshold = () => Math.max(60, stage.clientWidth * 0.22);

  track.addEventListener('pointerdown', (e) => {
    if (e.button > 0 || !state.cardsOpen) return;
    active = true;
    startX = e.clientX;
    track.classList.add('dragging');
    track.setPointerCapture(e.pointerId);
  });

  track.addEventListener('pointermove', (e) => {
    if (!active || startX == null) return;
    const dx = e.clientX - startX;
    const canFlip = state.assets.find((a) => keyOf(a.id) === keyOf(state.cardCursor))?.stats_card_id != null;
    const clamped = canFlip ? Math.max(-flipThreshold() * 1.6, Math.min(flipThreshold() * 1.6, dx))
                            : Math.max(-flipThreshold() * 0.3, Math.min(flipThreshold() * 0.3, dx));
    track.style.setProperty('--drag', `${clamped}px`);
  });

  const endDrag = (e) => {
    if (!active) return;
    active = false;
    const dx = e.clientX - (startX ?? e.clientX);
    startX = null;
    track.classList.remove('dragging');
    track.style.removeProperty('--drag');
    if (!state.cardsOpen) return;
    const asset = state.assets.find((a) => keyOf(a.id) === keyOf(state.cardCursor));
    if (dx <= -flipThreshold() && state.cardSide === 'front' && asset?.stats_card_id != null) setCardSide('back');
    else if (dx >= flipThreshold() && state.cardSide === 'back') setCardSide('front');
    else if (Math.abs(dx) > flipThreshold()) {
      // Overswipe on an edge: move to the neighbouring beast.
      stepCard(dx < 0 ? 1 : -1);
    }
  };

  track.addEventListener('pointerup', endDrag);
  track.addEventListener('pointercancel', endDrag);
})();

/* ---------- Wiring ---------- */

dom.uploadBtn.addEventListener('click', () => dom.fileInput.click());
dom.emptyUploadBtn.addEventListener('click', () => dom.fileInput.click());
dom.fileInput.addEventListener('change', (e) => handleFiles(e.target.files));
dom.retryBtn.addEventListener('click', () => state.retry?.());
dom.downloadBtn.addEventListener('click', () => {
  const asset = currentAsset();
  if (!asset || state.busy || !state.assetReady) return;
  window.location.assign(`${API}/assets/${encodeURIComponent(asset.id)}/download`);
});

dom.deleteBtn.addEventListener('click', () => {
  if (!state.assetReady || state.busy) return;
  const asset = deleteTarget();
  if (!asset) return;
  state.pendingDeleteId = String(asset.id);
  dom.dialogName.textContent = asset.name;
  dom.dialog.showModal();
});

dom.dialog.addEventListener('close', () => {
  const id = state.pendingDeleteId;
  state.pendingDeleteId = null;
  if (dom.dialog.returnValue !== 'confirm' || id == null) return;
  deleteAsset(id);
});

// Desktop drag-and-drop onto the window.
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  if (state.role !== 'owner') return; // guests are read-only
  if (e.dataTransfer?.files?.length && !state.busy) handleFiles(e.dataTransfer.files);
});

if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  navigator.serviceWorker.register('sw.js').catch(() => { /* offline shell is optional */ });
}

boot();
