import * as THREE from 'three';
import { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';

const scaled = new Set();
const labels = new Set();
const _v = new THREE.Vector3();

// ── Label reveal policy ────────────────────────────────────────────────
//   • traffic labels (aircraft, ships: `traffic: true`) show whenever in range
//   • the followed object and the hovered object always get a full label
//   • land labels with a `glyph` (towers, radio, ports, AQI, airports) shrink
//     to that glyph until hovered or followed
//   • other land labels share a small budget, highest priority and nearest first
// Press T to switch to the busier "all labels" mode.
const PLACE_MAX = 3;
const LIFTS = [14, 34, 54];
const LABEL_GAP = 4;
const FADE_MS = 220;
const MODES = ['minimal', 'all'];

let mode = 'minimal';
try { if (MODES.includes(localStorage.getItem('labelMode'))) mode = localStorage.getItem('labelMode'); } catch { /* storage unavailable */ }

export function labelMode() { return mode; }
export function setLabelMode(next) {
  mode = MODES.includes(next) ? next : MODES[(MODES.indexOf(mode) + 1) % MODES.length];
  try { localStorage.setItem('labelMode', mode); } catch { /* storage unavailable */ }
  return mode;
}

let focusObj = null;
let hoverObj = null;
let hoverLabelObj = null;
export function setLabelFocus(obj) { focusObj = obj ?? null; }
export function setLabelHover(obj) { hoverObj = obj ?? null; }
const same = (owner, target) => !!target && (owner === target || owner.userData.info === target.userData.info);

export function keepVisible(obj, lengthM, minPx = 22, maxScale = 400, baseScale = 1) {
  obj.userData.keep = { lengthM, minPx, maxScale, baseScale };
  scaled.add(obj);
  return obj;
}

export function forget(obj) {
  scaled.delete(obj);
  obj.traverse((o) => { if (o.isCSS2DObject) { labels.delete(o); o.element.remove(); } });
}

let labelClick = () => {};
export function onLabelClick(fn) { labelClick = fn; }

function ownerOf(label) {
  let o = label.parent;
  while (o && !o.userData.info) o = o.parent;
  return o;
}

export function makeLabel(text, { className = '', maxDistance = Infinity, offsetY = 0, onClick = null, priority = 1, glyph = null, traffic = false } = {}) {
  const el = document.createElement('div');
  el.className = `map-label ${className}`;
  el.textContent = text;
  if (glyph) el.dataset.glyph = glyph;
  if (onClick) {
    el.classList.add('clickable');
    el.addEventListener('pointerdown', (e) => { e.stopPropagation(); onClick(); });
  }
  const label = new CSS2DObject(el);
  label.center.set(0.5, 1);
  el.addEventListener('click', (e) => {
    const o = ownerOf(label);
    if (o && !onClick) { e.stopPropagation(); labelClick(o); }
  });
  el.addEventListener('pointerenter', () => { hoverLabelObj = ownerOf(label); });
  el.addEventListener('pointerleave', () => { hoverLabelObj = null; });
  label.position.y = offsetY;
  Object.assign(label.userData, { maxDistance, priority, glyph, traffic, lift: 0, on: false, offAt: 0 });
  labels.add(label);
  return label;
}

export function setInfo(obj, title, body = '', action = null) {
  obj.userData.info = { title, body, action };
  obj.traverse((o) => { o.userData.pickTarget = obj; });
  return obj;
}

export function updateMarkers(camera, viewportHeight) {
  const k = viewportHeight / (2 * Math.tan((camera.fov * Math.PI) / 360));
  for (const obj of scaled) {
    if (!obj.parent) continue;
    const { lengthM, minPx, maxScale, baseScale } = obj.userData.keep;
    obj.getWorldPosition(_v);
    const dist = _v.distanceTo(camera.position);
    const reach = (lengthM * baseScale * k) / minPx;
    const grow = dist > reach ? (dist / reach) ** 0.7 : 1;
    obj.scale.setScalar(Math.min(maxScale, baseScale * grow));
  }

  const now = performance.now();
  const width = viewportHeight * camera.aspect;
  const all = mode === 'all';
  const candidates = [];
  for (const label of labels) {
    const u = label.userData;
    u.want = null;
    if (!label.parent) continue;
    let on = true;
    for (let o = label.parent; o; o = o.parent) if (!o.visible) { on = false; break; }
    if (!on) continue;
    label.getWorldPosition(_v);
    const dist = _v.distanceTo(camera.position);
    _v.project(camera);
    if (_v.z < -1 || _v.z > 1 || Math.abs(_v.x) > 1.1 || Math.abs(_v.y) > 1.1) continue;
    const owner = ownerOf(label);
    const pinned = !!owner && (same(owner, focusObj) || same(owner, hoverObj) || same(owner, hoverLabelObj));
    if (!pinned && dist >= u.maxDistance) continue;
    // Rank: pinned, then traffic, then budgeted land labels, then land glyphs.
    let rank;
    if (pinned) rank = 4;
    else if (u.traffic) rank = 3;
    else if (u.glyph && !all) rank = 1;
    else rank = 2;
    candidates.push({
      label, pinned, rank, dist: u.on ? dist * 0.7 : dist,
      compact: !!u.glyph && !pinned && !all,
      x: ((_v.x + 1) / 2) * width,
      y: ((1 - _v.y) / 2) * viewportHeight,
    });
  }
  candidates.sort((a, b) => b.rank - a.rank || b.label.userData.priority - a.label.userData.priority || a.dist - b.dist);

  const placed = [];
  let places = 0;
  for (const c of candidates) {
    const u = c.label.userData;
    if (c.rank === 2 && !all && places >= PLACE_MAX) continue;
    const { w, h } = c.compact ? { w: 18, h: 18 } : labelSize(c.label);
    // Try the label's current height first so it doesn't hop, then each tier from the lowest.
    const order = [u.lift, ...LIFTS.keys()].filter((v, i, a) => a.indexOf(v) === i);
    for (const tier of order) {
      const lift = LIFTS[tier];
      const box = [c.x - w / 2 - LABEL_GAP, c.y - lift - h - LABEL_GAP, c.x + w / 2 + LABEL_GAP, c.y - lift + LABEL_GAP];
      if (placed.some((p) => box[0] < p[2] && box[2] > p[0] && box[1] < p[3] && box[3] > p[1])) continue;
      placed.push(box);
      u.want = { tier, compact: c.compact, pinned: c.pinned };
      if (c.rank === 2) places++;
      break;
    }
  }

  for (const label of labels) apply(label, now);
}

function apply(label, now) {
  const u = label.userData;
  const el = label.element;
  const want = u.want;
  if (want) {
    if (u.lift !== want.tier || !el.style.getPropertyValue('--lift')) {
      u.lift = want.tier;
      el.style.setProperty('--lift', `${LIFTS[want.tier]}px`);
    }
    el.classList.toggle('compact', want.compact);
    el.classList.toggle('pinned', want.pinned);
    // A label just switched to display:'' fades in from the next update, so the transition runs.
    if (label.visible) u.on = true;
    else label.visible = true;
    el.classList.toggle('on', u.on);
    return;
  }
  if (u.on) {
    u.on = false;
    u.offAt = now;
    el.classList.remove('on');
  }
  if (label.visible && now - u.offAt > FADE_MS) label.visible = false;
}

function labelSize(label) {
  const el = label.element;
  const text = el.textContent;
  const c = label.userData.size;
  if (c && c.text.length === text.length && c.measured) return c;
  const measurable = label.visible && !el.classList.contains('compact');
  const w = measurable ? el.offsetWidth : 0;
  const size = w > 0
    ? { text, w, h: el.offsetHeight, measured: true }
    : { text, w: [...text].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x2000 ? 16 : 8), 0) + 4, h: 20, measured: false };
  label.userData.size = size;
  return size;
}

const raycaster = new THREE.Raycaster();
export function pick(camera, ndc, roots) {
  raycaster.setFromCamera(ndc, camera);
  const hits = raycaster.intersectObjects(roots.filter((r) => r.visible), true);
  for (const h of hits) {
    let hidden = false;
    for (let p = h.object; p; p = p.parent) if (!p.visible) { hidden = true; break; }
    if (hidden) continue;
    let o = h.object;
    while (o && !o.userData.info) o = o.userData.pickTarget ?? o.parent;
    if (o?.userData.info) return o;
    if (h.object.userData.surface) return null;
  }
  return null;
}
