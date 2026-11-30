// One giant brick-built oak at dusk, rendered behind the page.
// The tree is built at "mega-build" scale: every dimension is K times larger
// relative to a single brick, so the trunk, limbs and twigs are made of tens
// of thousands of bricks. The crown is instanced plastic oak leaves; the hill
// gets its studs from a shader. Scrolling orbits the camera around the tree.

import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

const canvas = document.getElementById("forest");
const root = document.documentElement;
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const quality = new URLSearchParams(window.location.search).get("quality");
const lowPower =
  quality === "low" ||
  (quality !== "high" &&
    (window.matchMedia("(max-width: 760px)").matches ||
      (navigator.hardwareConcurrency || 8) <= 4));

// One stud pitch stays fixed while the oak grows to five times its original scale.
const K = 5;

// ---------------------------------------------------------------------------
// Brick dimensions (1 unit = 1 stud pitch)

const BRICK_H = 1.2;
const PLATE_H = 0.4;
const GAP = 0.05;
const STUD_R = 0.3;
const STUD_H = 0.18;

const COLORS = {
  moss: 0x46753f,
  mossDark: 0x335a33,
  mossLight: 0x5d8445,
  dirt: 0x66513a,
  dirtDark: 0x4d3c29,
  bark: 0x52341f,
  barkDark: 0x3a261b,
  barkMid: 0x67432a,
  barkGrey: 0x5a514c,
  barkMoss: 0x4f6a3c,
  leafDark: 0x1d5238,
  leaf: 0x2a8549,
  leafOlive: 0x7a883a,
  leafSand: 0x82998a,
  leafBright: 0x55a852,
  leafRust: 0xb25e0c,
  leafBrown: 0x825022,
  acornBody: 0xb8793d,
  acornCap: 0x5f3518,
  stone: 0x8f949a,
  stoneDark: 0x62645f,
  white: 0xeae6dc,
  red: 0xb0261c,
  lanternPost: 0x2e2e34,
};

// ---------------------------------------------------------------------------
// Deterministic randomness

const mulberry32 = (seed) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const rand = mulberry32(1824);
const range = (a, b) => a + (b - a) * rand();
const rangeInt = (a, b) => Math.floor(range(a, b + 1));
const chance = (p) => rand() < p;
const weighted = (pairs) => {
  let roll = rand();
  for (const [value, weight] of pairs) {
    roll -= weight;
    if (roll <= 0) return value;
  }
  return pairs[pairs.length - 1][0];
};

const hash3 = (x, y, z) => {
  let h =
    Math.imul(x | 0, 374761393) ^
    Math.imul(y | 0, 668265263) ^
    Math.imul(z | 0, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1103515245);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
};

const smoothstep01 = (t) => t * t * (3 - 2 * t);
const clamp01 = (t) => Math.min(1, Math.max(0, t));

const valueNoise = (x, y, seed) => {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const u = smoothstep01(x - xi);
  const v = smoothstep01(y - yi);
  const a = hash3(xi, yi, seed);
  const b = hash3(xi + 1, yi, seed);
  const c = hash3(xi, yi + 1, seed);
  const d = hash3(xi + 1, yi + 1, seed);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
};

// Piecewise-smooth keyframes: [[at, value], ...]
const keyframes = (p, keys) => {
  for (let i = 0; i < keys.length - 1; i++) {
    const [a, va] = keys[i];
    const [b, vb] = keys[i + 1];
    if (p <= b) return va + (vb - va) * smoothstep01(clamp01((p - a) / (b - a)));
  }
  return keys[keys.length - 1][1];
};

// ---------------------------------------------------------------------------
// Geometry sinks. Bricks: x,y,z,sx,sy,sz,color. Studs: x,y,z,color.

const brickData = [];
const studData = [];
const groundData = [];
const farBrickData = [];
const farStudData = [];
const nearSink = {
  brick: (...a) => brickData.push(...a),
  stud: (...a) => studData.push(...a),
};
const farSink = {
  brick: (...a) => farBrickData.push(...a),
  stud: (...a) => farStudData.push(...a),
};
let pieceCount = 0;

// Voxels live in a Map<numeric key, colour>. Neighbours are key ± stride.
const VK = 1024;
const VH = 512;
const SX = VK * VK;
const SY = VK;
const vkey = (x, y, z) => ((x + VH) * VK + (y + VH)) * VK + (z + VH);
const decode = (key) => {
  const z = (key % VK) - VH;
  const rest = (key - (key % VK)) / VK;
  const y = (rest % VK) - VH;
  const x = (rest - (rest % VK)) / VK - VH;
  return [x, y, z];
};

const makeVoxels = () => {
  const vox = new Map();
  return {
    vox,
    set(x, y, z, c, overwrite = true) {
      const k = vkey(x, y, z);
      if (!overwrite && vox.has(k)) return;
      vox.set(k, c);
    },
  };
};

// Voxel set → merged 1xN bricks (alternating direction per layer) + studs.
const emitVoxels = (vox, ox, oy, oz, sink, { phase = 0, minY = -Infinity, unit = 1 } = {}) => {
  const visible = new Map();
  for (const [key, c] of vox) {
    if (
      vox.has(key + SX) &&
      vox.has(key - SX) &&
      vox.has(key + SY) &&
      vox.has(key - SY) &&
      vox.has(key + 1) &&
      vox.has(key - 1)
    ) {
      continue;
    }
    if (minY > -Infinity && decode(key)[1] < minY) continue;
    visible.set(key, c);
  }

  const used = new Set();
  for (const [key, c] of visible) {
    if (used.has(key)) continue;
    const y = decode(key)[1];
    const alongX = ((y + phase) & 1) === 0;
    const step = alongX ? SX : 1;
    const same = (k) => visible.get(k) === c && !used.has(k);
    let start = key;
    while (same(start - step)) start -= step;
    const [sx, , sz] = decode(start);
    const maxLen = 2 + Math.floor(hash3(sx, y, sz) * 3);
    let len = 0;
    while (len < maxLen && same(start + step * len)) {
      used.add(start + step * len);
      len++;
    }
    sink.brick(
      ox + (sx + (alongX ? (len - 1) / 2 : 0)) * unit,
      oy + (y * BRICK_H + BRICK_H / 2) * unit,
      oz + (sz + (alongX ? 0 : (len - 1) / 2)) * unit,
      (alongX ? len - GAP : 1 - GAP) * unit,
      (BRICK_H - GAP) * unit,
      (alongX ? 1 - GAP : len - GAP) * unit,
      c,
    );
    pieceCount++;
  }

  for (const [key, c] of visible) {
    if (vox.has(key + SY)) continue;
    const [x, y, z] = decode(key);
    sink.stud(ox + x * unit, oy + ((y + 1) * BRICK_H - GAP / 2 + STUD_H / 2) * unit, oz + z * unit, c);
  }
};

const blob = (v, cx, cy, cz, rx, ry, rz, colorAt, roughness = 0.35) => {
  for (let y = Math.floor(cy - ry - 1); y <= Math.ceil(cy + ry + 1); y++) {
    for (let x = Math.floor(cx - rx - 1); x <= Math.ceil(cx + rx + 1); x++) {
      for (let z = Math.floor(cz - rz - 1); z <= Math.ceil(cz + rz + 1); z++) {
        const nx = (x - cx) / rx;
        const ny = (y - cy) / ry;
        const nz = (z - cz) / rz;
        const d = nx * nx + ny * ny + nz * nz;
        if (d + (hash3(x * 3 + 11, y * 7, z * 5) - 0.5) * roughness < 1) {
          v.set(x, y, z, colorAt(ny, d), false);
        }
      }
    }
  }
};

// ---------------------------------------------------------------------------
// Ground: a wide, gently terraced hill under the tree (studs come from a shader)

const ISLAND_R = 54 * K;

const groundLevel = (x, z) => {
  const d = Math.hypot(x, z);
  if (d > ISLAND_R) return 1;
  const falloff = Math.pow(1 - d / ISLAND_R, 1.4);
  const n = valueNoise((x * 0.12) / K, (z * 0.12) / K, 4) - 0.5;
  return Math.max(1, 1 + Math.floor(falloff * 3 * K + n * 1.2 * K));
};
const groundTop = (x, z) => groundLevel(Math.floor(x) + 0.5, Math.floor(z) + 0.5) * PLATE_H;

const buildGround = () => {
  for (let z = -ISLAND_R; z < ISLAND_R; z++) {
    const cz = z + 0.5;
    const half = Math.sqrt(Math.max(0, ISLAND_R * ISLAND_R - cz * cz));
    const x0 = Math.floor(-half);
    const x1 = Math.ceil(half);
    let run = null;
    const flush = () => {
      if (!run) return;
      const len = run.end - run.start;
      const top = run.h * PLATE_H;
      groundData.push(run.start + len / 2, top / 2, cz, len, top, 1, run.color);
      pieceCount += Math.ceil(len / 8);
      run = null;
    };
    for (let x = x0; x < x1; x++) {
      const cx = x + 0.5;
      const h = groundLevel(cx, cz);
      const d = Math.hypot(cx, cz);
      const patch = valueNoise((cx * 0.18) / K, (cz * 0.18) / K, 9);
      let color;
      if (d < (11 + patch * 6) * K) {
        color = patch > 0.55 ? COLORS.dirtDark : COLORS.dirt;
      } else {
        color = patch > 0.62 ? COLORS.mossDark : patch < 0.3 ? COLORS.mossLight : COLORS.moss;
      }
      if (run && run.h === h && run.color === color) {
        run.end = x + 1;
      } else {
        flush();
        run = { h, color, start: x, end: x + 1 };
      }
    }
    flush();
  }
};

// ---------------------------------------------------------------------------
// The oak: trunk, buttress roots and a recursive set of gnarly limbs,
// voxelised as capsules. Twig tips become leaf clusters.

const segments = [];
const clusters = [];
const up = new THREE.Vector3(0, 1, 0);

const randomUnit = (out = new THREE.Vector3()) => {
  const u = range(-1, 1);
  const a = range(0, Math.PI * 2);
  const s = Math.sqrt(1 - u * u);
  return out.set(Math.cos(a) * s, u, Math.sin(a) * s);
};

const perpendicular = (dir) => {
  const helper = Math.abs(dir.y) < 0.9 ? up : new THREE.Vector3(1, 0, 0);
  return new THREE.Vector3().crossVectors(dir, helper).normalize();
};

const MAX_DEPTH = 3;

const growLimb = (start, dir, length, radius, depth) => {
  let p = start.clone();
  const d = dir.clone();
  const steps = depth === 0 ? 6 : depth === 1 ? 5 : 4;
  const points = [p.clone()];
  for (let s = 0; s < steps; s++) {
    // oaks wander: kink each segment a little, keep a mild upward pull
    d.addScaledVector(randomUnit(), depth === 0 ? 0.24 : 0.36);
    d.y += depth === 0 ? 0.05 : 0.09;
    d.normalize();
    const next = p.clone().addScaledVector(d, length / steps);
    const r0 = radius * (1 - 0.42 * (s / steps));
    const r1 = radius * (1 - 0.42 * ((s + 1) / steps));
    segments.push({ a: p, b: next, r0, r1, depth });
    p = next;
    points.push(p.clone());
  }

  if (depth >= MAX_DEPTH) {
    clusters.push({ at: p.clone(), dir: d.clone(), r: range(2.4, 3.1) * K, w: 1 });
    clusters.push({ at: points[2].clone(), dir: d.clone(), r: range(1.7, 2.2) * K, w: 0.6 });
    return;
  }

  const children = depth === 0 ? 3 : rangeInt(2, 3);
  const side = perpendicular(d);
  for (let i = 0; i < children; i++) {
    const from = points[Math.max(2, steps - i)];
    const axis = side.clone().applyAxisAngle(d, range(0, Math.PI * 2));
    const childDir = d.clone().applyAxisAngle(axis, range(0.5, 0.9));
    childDir.y = Math.max(childDir.y, -0.1);
    childDir.normalize();
    growLimb(from, childDir, length * range(0.58, 0.68), radius * 0.56, depth + 1);
  }
  if (depth === MAX_DEPTH - 1) {
    clusters.push({ at: p.clone(), dir: d.clone(), r: range(2.2, 2.8) * K, w: 0.8 });
  }
};

const barkColor = (x, y, z) => {
  // vertical ridges a couple of studs wide, broken up along the height
  const column = hash3(Math.floor(x / 2), 0, Math.floor(z / 2));
  const fleck = hash3(Math.floor(x / 2), Math.floor(y / 3), Math.floor(z / 2));
  if (y < 4 * K && hash3(x, y, z) < 0.3 && z < -x * 0.3) return COLORS.barkMoss;
  if (fleck < 0.1) return COLORS.barkGrey;
  if (column < 0.33) return COLORS.barkDark;
  if (column > 0.8) return COLORS.barkMid;
  return COLORS.bark;
};

const V = (x, y, z) => new THREE.Vector3(x * K, y * K, z * K);

const buildOak = () => {
  const baseY = groundTop(0.5, 0.5) - BRICK_H;
  const trunkTop = V(0.7, 23, -0.5);
  // tall trunk with a flared base
  segments.push({ a: V(0, -1, 0), b: V(0.2, 6, 0), r0: 5.4 * K, r1: 4.2 * K, depth: -1 });
  segments.push({ a: V(0.2, 6, 0), b: V(0.5, 14, -0.3), r0: 4.2 * K, r1: 3.7 * K, depth: -1 });
  segments.push({ a: V(0.5, 14, -0.3), b: trunkTop, r0: 3.7 * K, r1: 3.2 * K, depth: -1 });

  // buttress roots snaking out over the hill
  const roots = 8;
  const rootAngles = [];
  for (let i = 0; i < roots; i++) {
    const a = (i / roots) * Math.PI * 2 + range(-0.2, 0.2);
    rootAngles.push(a);
    const reach = range(9, 14);
    const mid = V(Math.cos(a) * reach * 0.55, 0.7, Math.sin(a) * reach * 0.55);
    segments.push({ a: V(Math.cos(a) * 2.5, 3, Math.sin(a) * 2.5), b: mid, r0: 1.9 * K, r1: 1.3 * K, depth: -1 });
    segments.push({
      a: mid,
      b: V(Math.cos(a + range(-0.2, 0.2)) * reach, -0.5, Math.sin(a + range(-0.2, 0.2)) * reach),
      r0: 1.3 * K,
      r1: 0.7 * K,
      depth: -1,
    });
  }

  // main limbs: broad and rising, the classic open-grown oak
  const limbs = 6;
  const phase = range(0, Math.PI * 2);
  for (let i = 0; i < limbs; i++) {
    const a = phase + (i / limbs) * Math.PI * 2 + range(-0.25, 0.25);
    const start = V(Math.cos(a) * 1.2, range(15, 21), Math.sin(a) * 1.2);
    const dir = new THREE.Vector3(Math.cos(a), range(0.65, 1.05), Math.sin(a)).normalize();
    growLimb(start, dir, range(19, 23) * K, range(2.1, 2.5) * K, 0);
  }
  growLimb(trunkTop.clone(), new THREE.Vector3(0.08, 1, 0.05).normalize(), 21 * K, 2.7 * K, 0);

  // voxelise every capsule
  const vox = new Map();
  const pa = new THREE.Vector3();
  for (const { a, b, r0, r1, depth } of segments) {
    const length = a.distanceTo(b);
    const stepLen = Math.max(0.4, Math.min(r0, r1) * 0.3);
    const steps = Math.max(1, Math.ceil(length / stepLen));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      pa.lerpVectors(a, b, t);
      const r = Math.max(0.72, r0 + (r1 - r0) * t);
      const rr = r * r;
      const yMin = Math.floor((pa.y - r) / BRICK_H);
      const yMax = Math.ceil((pa.y + r) / BRICK_H);
      const xMin = Math.floor(pa.x - r);
      const xMax = Math.ceil(pa.x + r);
      const zMin = Math.floor(pa.z - r);
      const zMax = Math.ceil(pa.z + r);
      for (let y = yMin; y <= yMax; y++) {
        const dy = (y * BRICK_H + BRICK_H / 2 - pa.y) * 0.85;
        const dyy = dy * dy;
        if (dyy > rr) continue;
        for (let x = xMin; x <= xMax; x++) {
          const dx = x - pa.x;
          const dxy = dx * dx + dyy;
          if (dxy > rr) continue;
          for (let z = zMin; z <= zMax; z++) {
            const dz = z - pa.z;
            if (dxy + dz * dz <= rr) {
              const k = vkey(x, y, z);
              if (!vox.has(k)) vox.set(k, depth >= MAX_DEPTH - 1 ? COLORS.barkMid : barkColor(x, y, z));
            }
          }
        }
      }
    }
  }
  // hide what sits under the hill
  emitVoxels(vox, 0, baseY, 0, nearSink, { phase: 1, minY: 0 });
  return rootAngles;
};

// ---------------------------------------------------------------------------
// Distant treeline: smaller voxel oaks in big bricks, read as silhouettes

const buildFarOak = (wx, wz, scale) => {
  const v = makeVoxels();
  const trunkH = Math.round(range(3, 5) * scale);
  for (let y = 0; y <= trunkH; y++) {
    for (let x = 0; x <= 1; x++) for (let z = 0; z <= 1; z++) v.set(x, y, z, COLORS.barkDark);
  }
  const palette = () => weighted([[COLORS.leafDark, 0.55], [COLORS.leaf, 0.3], [COLORS.leafOlive, 0.15]]);
  blob(v, 0.5, trunkH + 2.4 * scale, 0.5, range(4, 5.5) * scale, range(2.2, 3) * scale, range(4, 5.5) * scale, palette);
  for (let i = 0; i < 3; i++) {
    const a = range(0, Math.PI * 2);
    const r = range(2.5, 4) * scale;
    blob(v, 0.5 + Math.cos(a) * r, trunkH + range(0.8, 2) * scale, 0.5 + Math.sin(a) * r, 3 * scale, 1.8 * scale, 3 * scale, palette);
  }
  emitVoxels(v.vox, wx, PLATE_H, wz, farSink, { phase: rangeInt(0, 1), unit: K });
};

// ---------------------------------------------------------------------------
// The leaf piece: a lobed oak leaf as a thin plastic plate with a raised
// midrib and a little clip at the stem, like a brick-system plant element.

const makeLeafGeometry = (canopy = false) => {
  const L = 2;
  const halfWidth = (t, phase) => {
    const envelope = Math.sin(Math.PI * Math.pow(t, 0.78)) * 0.36;
    const lobes = 0.4 + 0.6 * Math.pow(Math.abs(Math.sin(Math.PI * (t * 4.3 + phase))), 0.55);
    return envelope * lobes * L;
  };
  const shape = new THREE.Shape();
  const N = canopy ? (lowPower ? 10 : 14) : (lowPower ? 16 : 22);
  shape.moveTo(0.05, -0.32);
  shape.lineTo(0.05, 0);
  for (let i = 1; i < N; i++) {
    const t = i / N;
    shape.lineTo(Math.max(0.06, halfWidth(t, 0.12)), t * L);
  }
  shape.lineTo(0, L);
  for (let i = N - 1; i > 0; i--) {
    const t = i / N;
    shape.lineTo(-Math.max(0.06, halfWidth(t, 0.32)), t * L);
  }
  shape.lineTo(-0.05, 0);
  shape.lineTo(-0.05, -0.32);
  shape.closePath();

  // The crown is viewed from afar. Keep the lobed silhouette on both faces
  // and reserve the molded thickness, rib and stem clip for nearby leaves.
  if (canopy) return new THREE.ShapeGeometry(shape).rotateX(Math.PI / 2);

  const blade = new THREE.ExtrudeGeometry(shape, { depth: 0.12, bevelEnabled: false, curveSegments: 1 });
  blade.rotateX(Math.PI / 2); // length → +Z, thickness → -Y
  const rib = new THREE.BoxGeometry(0.09, 0.07, L * 0.9).toNonIndexed();
  rib.translate(0, 0.03, L * 0.46);
  const clip = new THREE.CylinderGeometry(0.16, 0.16, 0.22, 6).toNonIndexed();
  clip.translate(0, 0, -0.26);
  const geometry = mergeGeometries([blade, rib, clip]);
  geometry.computeBoundingSphere();
  return geometry;
};

const leafData = [];
const groundLeafData = [];
const props = { acornBody: [], acornCap: [], mushroomCap: [], mushroomStem: [] };
const addProp = (kind, x, y, z, s, rotY, color) => props[kind].push(x, y, z, s, s, s, rotY, color);

const leafColor = () =>
  weighted([
    [COLORS.leaf, 0.36],
    [COLORS.leafDark, 0.3],
    [COLORS.leafOlive, 0.13],
    [COLORS.leafSand, 0.07],
    [COLORS.leafBright, 0.08],
    [COLORS.leafRust, 0.04],
    [COLORS.leafBrown, 0.02],
  ]);

const LEAF_BUDGET = lowPower ? 14000 : 30000;
const LEAF_SCALE = [0.55 * K, 0.78 * K];

const fillCrown = () => {
  const offset = new THREE.Vector3();
  const n = new THREE.Vector3();
  const f = new THREE.Vector3();
  const r = new THREE.Vector3();
  const m = new THREE.Matrix4();
  const rnd = new THREE.Vector3();
  const scale = new THREE.Vector3();
  const totalWeight = clusters.reduce((sum, c) => sum + c.r * c.r * c.w, 0);
  for (const cluster of clusters) {
    const count = Math.round((LEAF_BUDGET * cluster.r * cluster.r * cluster.w) / totalWeight);
    for (let i = 0; i < count; i++) {
      randomUnit(offset);
      // mostly on the outside of the cluster, where they are seen
      offset.multiplyScalar(cluster.r * (0.5 + 0.5 * Math.sqrt(rand())));
      offset.y *= 0.72;
      const pos = cluster.at.clone().add(offset);
      const out = offset.clone().normalize();
      // leaves face the sky and lean outward, never perfectly tidy
      n.copy(out).multiplyScalar(0.55).addScaledVector(up, 0.85).add(randomUnit(rnd).multiplyScalar(0.45)).normalize();
      f.set(out.x, 0, out.z).addScaledVector(cluster.dir, 0.5).add(randomUnit(rnd).multiplyScalar(0.7));
      f.addScaledVector(n, -f.dot(n));
      if (f.lengthSq() < 1e-4) f.copy(perpendicular(n));
      f.normalize();
      r.crossVectors(n, f);
      m.makeBasis(r, n, f);
      const s = range(LEAF_SCALE[0], LEAF_SCALE[1]);
      m.scale(scale.set(s, s, s));
      m.setPosition(pos);
      leafData.push(m.clone(), leafColor());
    }
    // acorns hanging under some of the bigger clusters
    if (cluster.w >= 1 && chance(0.3)) {
      for (let k = 0; k < rangeInt(1, 3); k++) {
        const s = 0.9 * K;
        const x = cluster.at.x + range(-1.5, 1.5) * K * 0.5;
        const z = cluster.at.z + range(-1.5, 1.5) * K * 0.5;
        const y = cluster.at.y - cluster.r * 0.6;
        const tilt = range(0, 6.28);
        addProp("acornBody", x, y, z, s, tilt, COLORS.acornBody);
        addProp("acornCap", x, y + 0.4 * s, z, s, tilt, COLORS.acornCap);
      }
    }
  }
  pieceCount += leafData.length / 2;
};

const scatterFloor = () => {
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const e = new THREE.Euler();
  const count = lowPower ? 600 : 1500;
  for (let i = 0; i < count; i++) {
    const a = range(0, Math.PI * 2);
    const d = range(6, 36) * K * (chance(0.35) ? 1 : 0.7);
    const x = Math.cos(a) * d;
    const z = Math.sin(a) * d;
    const y = groundTop(x, z) + 0.06;
    e.set(range(-0.15, 0.15), range(0, Math.PI * 2), range(-0.15, 0.15));
    q.setFromEuler(e);
    const s = range(LEAF_SCALE[0], LEAF_SCALE[1]);
    m.compose(new THREE.Vector3(x, y, z), q, new THREE.Vector3(s, s, s));
    groundLeafData.push(
      m.clone(),
      weighted([[COLORS.leafBrown, 0.35], [COLORS.leafRust, 0.25], [COLORS.leafOlive, 0.25], [COLORS.leafDark, 0.15]]),
    );
  }
  for (let i = 0; i < 40; i++) {
    const a = range(0, Math.PI * 2);
    const d = range(7, 32) * K;
    const x = Math.cos(a) * d;
    const z = Math.sin(a) * d;
    const s = 0.6 * K;
    const tilt = range(0, 6.28);
    addProp("acornBody", x, groundTop(x, z) + 0.45 * s, z, s, tilt, COLORS.acornBody);
    addProp("acornCap", x, groundTop(x, z) + 0.85 * s, z, s, tilt, COLORS.acornCap);
  }
  for (let i = 0; i < 26; i++) {
    const a = range(0, Math.PI * 2);
    const d = range(7, 26) * K;
    const x = Math.cos(a) * d;
    const z = Math.sin(a) * d;
    const s = range(0.35, 0.6) * K;
    addProp("mushroomStem", x, groundTop(x, z) + 0.35 * s, z, s, 0, COLORS.white);
    addProp("mushroomCap", x, groundTop(x, z) + 0.68 * s, z, s, range(0, 6.28), chance(0.75) ? COLORS.red : COLORS.leafRust);
  }
  // boulders
  for (let i = 0; i < 12; i++) {
    const v = makeVoxels();
    const sz = K * 0.6;
    blob(v, 0, 0, 0, range(1.2, 2.4) * sz, range(0.8, 1.4) * sz, range(1.2, 2.2) * sz, () =>
      chance(0.35) ? COLORS.stoneDark : COLORS.stone,
    );
    for (const key of [...v.vox.keys()]) if (decode(key)[1] < 0) v.vox.delete(key);
    const a = range(0, Math.PI * 2);
    const d = range(16, 50) * K;
    const x = Math.floor(Math.cos(a) * d) + 0.5;
    const z = Math.floor(Math.sin(a) * d) + 0.5;
    emitVoxels(v.vox, x, groundTop(x, z), z, nearSink);
  }
};

// Studs drawn in the fragment shader on every upward face (used for the hill).
const withShaderStuds = (material, fadeIntoSky = false) => {
  material.customProgramCacheKey = () => (fadeIntoSky ? "studs-with-horizon" : "studs");
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vStudPos;\nvarying vec3 vStudNormal;")
      .replace(
        "#include <project_vertex>",
        `#include <project_vertex>
        vec4 studWorld = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          studWorld = instanceMatrix * studWorld;
        #endif
        studWorld = modelMatrix * studWorld;
        vStudPos = studWorld.xyz;
        vStudNormal = normalize(mat3(modelMatrix) * objectNormal);`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vStudPos;\nvarying vec3 vStudNormal;")
      .replace(
        "#include <color_fragment>",
        `#include <color_fragment>
        if (vStudNormal.y > 0.5) {
          vec2 cell = fract(vStudPos.xz) - 0.5;
          float d = length(cell);
          float px = fwidth(vStudPos.x) + fwidth(vStudPos.z);
          float detail = 1.0 - smoothstep(0.12, 0.45, px);
          float top = 1.0 - smoothstep(0.27, 0.27 + px, d);
          float lit = dot(cell, vec2(-0.6, 0.6));
          float shadow = 1.0 - smoothstep(0.28, 0.42, length(cell - vec2(0.07, -0.07)));
          float shade = 1.0 + detail * (top * (0.08 + lit * 0.35) - (1.0 - top) * shadow * 0.3);
          diffuseColor.rgb *= shade;
        }`,
      );
    if (fadeIntoSky) {
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <opaque_fragment>",
        `float distanceToCamera = length(vStudPos.xz - cameraPosition.xz);
        diffuseColor.a *= 1.0 - smoothstep(${220 * K}.0, ${500 * K}.0, distanceToCamera);
        #include <opaque_fragment>`,
      );
    }
  };
  return material;
};

// ---------------------------------------------------------------------------
// Scene

const main = () => {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, lowPower ? 1.5 : 1.75));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.2;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false; // static moonlight: bake once

  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0x9a8296, 70 * K, 340 * K);
  const camera = new THREE.PerspectiveCamera(50, 1, 1, 2000 * K);

  // --- world generation
  buildGround();
  const rootAngles = buildOak();
  fillCrown();
  scatterFloor();
  const farCount = lowPower ? 26 : 48;
  for (let i = 0; i < farCount; i++) {
    const a = (i / farCount) * Math.PI * 2 + range(-0.06, 0.06);
    const d = range(105, 175) * K;
    buildFarOak(Math.cos(a) * d, Math.sin(a) * d, range(1.1, 1.9));
  }

  // --- materials & instancing
  const plastic = new THREE.MeshStandardMaterial({ roughness: 0.38, metalness: 0 });
  const groundMat = withShaderStuds(new THREE.MeshStandardMaterial({ roughness: 0.65 }));
  const leafMat = new THREE.MeshStandardMaterial({ roughness: 0.48, metalness: 0 });
  const canopyMat = new THREE.MeshStandardMaterial({ roughness: 0.48, side: THREE.DoubleSide });
  const boxGeo = new THREE.BoxGeometry(1, 1, 1);
  const studSides = lowPower ? 6 : 8;
  const studGeo = new THREE.CylinderGeometry(STUD_R, STUD_R, STUD_H, studSides);
  // The bottom cap is buried in the brick. Draw the sides and top only.
  studGeo.setDrawRange(0, studSides * 9);
  const matrix = new THREE.Matrix4();
  const position = new THREE.Vector3();
  const quaternion = new THREE.Quaternion();
  const scaleVec = new THREE.Vector3();
  const color = new THREE.Color();

  const instanced = (geometry, material, data, stride, { castShadow = true, unitScale = 1 } = {}) => {
    const count = data.length / stride;
    if (!count) return null;
    const mesh = new THREE.InstancedMesh(geometry, material, count);
    for (let i = 0; i < count; i++) {
      const o = i * stride;
      position.set(data[o], data[o + 1], data[o + 2]);
      if (stride === 4) {
        scaleVec.setScalar(unitScale);
        quaternion.identity();
      } else {
        scaleVec.set(data[o + 3], data[o + 4], data[o + 5]);
        if (stride === 8) quaternion.setFromAxisAngle(up, data[o + 6]);
        else quaternion.identity();
      }
      matrix.compose(position, quaternion, scaleVec);
      mesh.setMatrixAt(i, matrix);
      mesh.setColorAt(i, color.setHex(data[o + stride - 1]));
    }
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    mesh.castShadow = castShadow;
    mesh.receiveShadow = true;
    return mesh;
  };

  const instancedMatrices = (geometry, material, data, { castShadow = true } = {}) => {
    const count = data.length / 2;
    const mesh = new THREE.InstancedMesh(geometry, material, count);
    for (let i = 0; i < count; i++) {
      mesh.setMatrixAt(i, data[i * 2]);
      mesh.setColorAt(i, color.setHex(data[i * 2 + 1]));
    }
    mesh.computeBoundingSphere();
    mesh.castShadow = castShadow;
    mesh.receiveShadow = true;
    return mesh;
  };

  for (const mesh of [
    instanced(boxGeo, plastic, brickData, 7),
    instanced(studGeo, plastic, studData, 4, { castShadow: false }),
    instanced(boxGeo, groundMat, groundData, 7, { castShadow: false }),
    instanced(boxGeo, plastic, farBrickData, 7, { castShadow: false }),
    instanced(studGeo, plastic, farStudData, 4, { castShadow: false, unitScale: K }),
  ]) {
    if (mesh) scene.add(mesh);
  }

  const leafGeo = makeLeafGeometry();
  scene.add(instancedMatrices(makeLeafGeometry(true), canopyMat, leafData));
  scene.add(instancedMatrices(leafGeo, leafMat, groundLeafData, { castShadow: false }));

  const propGeos = {
    acornBody: new THREE.SphereGeometry(0.4, 14, 10).scale(1, 1.3, 1),
    acornCap: new THREE.CylinderGeometry(0.46, 0.38, 0.3, 14),
    mushroomCap: new THREE.SphereGeometry(0.55, 16, 8, 0, Math.PI * 2, 0, Math.PI / 2),
    mushroomStem: new THREE.CylinderGeometry(0.22, 0.28, 0.7, 12),
  };
  for (const [kind, data] of Object.entries(props)) {
    const mesh = instanced(propGeos[kind], plastic, data, 8);
    if (mesh) {
      scene.add(mesh);
      if (kind !== "acornCap") pieceCount += mesh.count;
    }
  }

  // A matte baseplate that fades into the sky beyond the treeline.
  const baseplate = new THREE.Mesh(
    new THREE.PlaneGeometry(6000 * K, 6000 * K),
    withShaderStuds(new THREE.MeshLambertMaterial({ color: COLORS.mossDark, transparent: true, depthWrite: false }), true),
  );
  baseplate.rotation.x = -Math.PI / 2;
  baseplate.position.y = PLATE_H - 0.01;
  baseplate.receiveShadow = true;
  scene.add(baseplate);

  // A brick lantern between two roots — the one warm light in the scene.
  const lanternAngle = (rootAngles[0] + rootAngles[1]) / 2;
  const lanternX = Math.cos(lanternAngle) * 9 * K;
  const lanternZ = Math.sin(lanternAngle) * 9 * K;
  const lanternBase = groundTop(lanternX, lanternZ);
  const LS = K * 0.55;
  const lantern = new THREE.Group();
  const postMat = new THREE.MeshStandardMaterial({ color: COLORS.lanternPost, roughness: 0.4 });
  const post = new THREE.Mesh(new THREE.BoxGeometry(0.95, 3.6, 0.95), postMat);
  post.position.y = 1.8;
  const glass = new THREE.Mesh(
    new THREE.BoxGeometry(1.5, 1.5, 1.5),
    new THREE.MeshStandardMaterial({ color: 0xffdcaa, emissive: 0xffa84d, emissiveIntensity: 3, roughness: 0.2 }),
  );
  glass.position.y = 4.35;
  const roof = new THREE.Mesh(new THREE.BoxGeometry(2, 0.4, 2), postMat);
  roof.position.y = 5.3;
  const roofStud = new THREE.Mesh(studGeo, postMat);
  roofStud.position.y = 5.59;
  for (const part of [post, roof, roofStud]) part.castShadow = true;
  lantern.add(post, glass, roof, roofStud);
  lantern.scale.setScalar(LS);
  lantern.position.set(lanternX, lanternBase, lanternZ);
  scene.add(lantern);
  const lanternPower = 100 * K * K;
  const lanternLight = new THREE.PointLight(0xffa64a, lanternPower, 40 * K, 1.5);
  lanternLight.position.set(lanternX, lanternBase + 4.4 * LS, lanternZ);
  scene.add(lanternLight);

  // --- sky: indigo overhead, peach afterglow on the horizon, a faint moon.
  // The afterglow sits behind the tree in the opening shot; the moon to its left.
  const sunsetDir = new THREE.Vector3(-0.2, -0.06, -0.98).normalize();
  const moonDir = new THREE.Vector3(-0.88, 0.4, -0.27).normalize();
  const skyUniforms = {
    zenith: { value: new THREE.Color(0x343d68) },
    horizonSun: { value: new THREE.Color(0xf8bd95) },
    horizonAway: { value: new THREE.Color(0x9d88a6) },
    glow: { value: new THREE.Color(0xffa878) },
    ground: { value: new THREE.Color(0x26302a) },
    sunsetDir: { value: sunsetDir },
    moonDir: { value: moonDir },
    moonColor: { value: new THREE.Color(0xe9e6dc) },
    afterglow: { value: 1 },
    stars: { value: 0.3 },
  };
  const skyMaterial = new THREE.ShaderMaterial({
    uniforms: skyUniforms,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        gl_Position = p.xyww;
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 zenith, horizonSun, horizonAway, glow, ground, moonColor;
      uniform vec3 sunsetDir, moonDir;
      uniform float afterglow, stars;
      varying vec3 vDir;
      float hash(vec3 p) { return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }
      void main() {
        vec3 dir = normalize(vDir);
        float h = dir.y;
        vec2 flat_ = normalize(dir.xz + 1e-5);
        float toward = dot(flat_, normalize(sunsetDir.xz)) * 0.5 + 0.5;
        vec3 horizon = mix(horizonAway, horizonSun, pow(toward, 1.6) * (0.55 + 0.45 * afterglow));
        float band = pow(smoothstep(-0.02, 0.6, h), 0.55);
        vec3 col = mix(horizon, zenith, band);
        col += glow * pow(max(dot(dir, sunsetDir), 0.0), 6.0) * 0.55 * afterglow * (1.0 - band);
        vec3 sp = dir * 220.0;
        vec3 cell = floor(sp);
        float r = hash(cell);
        float star = step(0.9965, r) * (1.0 - smoothstep(0.0, 0.35, length(fract(sp) - 0.5)));
        col += vec3(0.9, 0.92, 1.0) * star * stars * smoothstep(0.12, 0.55, h) * (0.4 + 0.6 * hash(cell + 7.0));
        float m = dot(dir, moonDir);
        float disc = smoothstep(0.99952, 0.99966, m);
        vec3 tangent = normalize(cross(moonDir, vec3(0.0, 1.0, 0.0)));
        vec3 bitan = cross(tangent, moonDir);
        vec2 mu = vec2(dot(dir - moonDir, tangent), dot(dir - moonDir, bitan)) * 60.0;
        float mottle = 0.82 + 0.18 * sin(mu.x * 2.3 + sin(mu.y * 3.1)) * cos(mu.y * 1.7);
        col = mix(col, moonColor * mottle, disc * 0.5);
        col += moonColor * (pow(max(m, 0.0), 1400.0) * 0.12 + pow(max(m, 0.0), 40.0) * 0.035);
        col = mix(col, ground, 1.0 - smoothstep(-0.2, 0.0, h));
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
  const sky = new THREE.Mesh(new THREE.SphereGeometry(1500 * K, 48, 24), skyMaterial);
  sky.renderOrder = -1;
  sky.frustumCulled = false;
  scene.add(sky);

  // reflections on the plastic come from the dusk sky itself
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene();
  envScene.add(new THREE.Mesh(new THREE.SphereGeometry(100, 32, 16), skyMaterial));
  scene.environment = pmrem.fromScene(envScene, 0.04, 1, 400).texture;
  scene.environmentIntensity = 0.8;

  // --- dusk lighting
  const hemi = new THREE.HemisphereLight(0x8997c9, 0x88735c, 1.55);
  scene.add(hemi);

  const skyFill = new THREE.DirectionalLight(0xffebd1, 0.52);
  skyFill.position.set(2, 3, 4);
  scene.add(skyFill);

  const moon = new THREE.DirectionalLight(0xbfcdff, 1.6);
  moon.position.copy(moonDir).multiplyScalar(160 * K);
  moon.target.position.set(0, 14 * K, 0);
  moon.castShadow = true;
  const shadowSize = lowPower ? 2048 : 4096;
  moon.shadow.mapSize.set(shadowSize, shadowSize);
  const shadowExtent = 64 * K;
  Object.assign(moon.shadow.camera, {
    left: -shadowExtent,
    right: shadowExtent,
    top: shadowExtent,
    bottom: -shadowExtent,
    near: 20 * K,
    far: 330 * K,
  });
  moon.shadow.bias = -0.0004;
  moon.shadow.normalBias = 0.08;
  moon.shadow.radius = 3;
  scene.add(moon, moon.target);

  const afterglowLight = new THREE.DirectionalLight(0xffae82, 2.3);
  afterglowLight.position.copy(sunsetDir).setY(0.18).normalize().multiplyScalar(160 * K);
  scene.add(afterglowLight);

  renderer.shadowMap.needsUpdate = true;

  // --- falling oak leaves
  const fallCount = reducedMotion.matches ? 0 : lowPower ? 50 : 120;
  const falling = new THREE.InstancedMesh(leafGeo, leafMat, Math.max(fallCount, 1));
  falling.count = fallCount;
  falling.frustumCulled = false;
  const fallState = [];
  for (let i = 0; i < fallCount; i++) {
    fallState.push({
      p: new THREE.Vector3(),
      rot: new THREE.Euler(range(0, 6), range(0, 6), range(0, 6)),
      spin: new THREE.Vector3(range(-1.5, 1.5), range(-1.5, 1.5), range(-1.5, 1.5)),
      fall: range(0.9, 1.8) * K * 0.7,
      sway: range(0.5, 1.3),
      phase: range(0, 6.28),
      size: range(LEAF_SCALE[0], LEAF_SCALE[1]),
      alive: false,
    });
    falling.setColorAt(
      i,
      color.setHex(weighted([[COLORS.leaf, 0.35], [COLORS.leafOlive, 0.25], [COLORS.leafRust, 0.2], [COLORS.leafBrown, 0.2]])),
    );
  }
  if (fallCount) scene.add(falling);
  const respawnLeaf = (leaf, anywhere) => {
    const a = range(0, Math.PI * 2);
    const d = range(5, 38) * K;
    leaf.p.set(Math.cos(a) * d, anywhere ? range(3, 45) * K : range(30, 48) * K, Math.sin(a) * d);
    leaf.alive = true;
  };

  // --- fireflies: blinking warm points drifting around the roots
  const flyCount = reducedMotion.matches ? 0 : lowPower ? 90 : 220;
  const flyPos = new Float32Array(flyCount * 3);
  const flyPhase = new Float32Array(flyCount);
  const flySeed = [];
  for (let i = 0; i < flyCount; i++) {
    flyPhase[i] = rand();
    flySeed.push({ a: range(0, Math.PI * 2), d: range(7, 45) * K, y: range(1, 18) * K * 0.6, s: range(0.03, 0.1) });
  }
  const flyGeo = new THREE.BufferGeometry();
  flyGeo.setAttribute("position", new THREE.BufferAttribute(flyPos, 3));
  flyGeo.setAttribute("phase", new THREE.BufferAttribute(flyPhase, 1));
  const flyUniforms = {
    time: { value: 0 },
    amount: { value: 0.6 },
    pixelRatio: { value: renderer.getPixelRatio() },
    scale: { value: 60 * K },
  };
  const flies = new THREE.Points(
    flyGeo,
    new THREE.ShaderMaterial({
      uniforms: flyUniforms,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      vertexShader: /* glsl */ `
        attribute float phase;
        uniform float time, pixelRatio, scale;
        varying float vGlow;
        void main() {
          float blink = 0.5 + 0.5 * sin(time * (1.2 + phase) + phase * 40.0);
          vGlow = pow(blink, 3.0);
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = (2.0 + 5.0 * vGlow) * pixelRatio * (scale / -mv.z);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: /* glsl */ `
        uniform float amount;
        varying float vGlow;
        void main() {
          float d = length(gl_PointCoord - 0.5);
          float a = (1.0 - smoothstep(0.0, 0.5, d)) * (0.25 + 0.75 * vGlow) * amount;
          gl_FragColor = vec4(vec3(1.0, 0.8, 0.45) * a, a);
        }`,
    }),
  );
  flies.frustumCulled = false;
  if (flyCount) scene.add(flies);

  // --- dusk deepens as you scroll (but stays readable)
  const fogA = new THREE.Color(0x9a8296);
  const fogB = new THREE.Color(0x5d5c7c);
  const applyDusk = (p) => {
    const glow = keyframes(p, [[0, 1], [1, 0.55]]);
    skyUniforms.afterglow.value = glow;
    skyUniforms.stars.value = keyframes(p, [[0, 0.25], [1, 1]]);
    afterglowLight.intensity = 2.3 * glow;
    moon.intensity = keyframes(p, [[0, 1.5], [1, 2]]);
    hemi.intensity = keyframes(p, [[0, 1.55], [1, 1.25]]);
    skyFill.intensity = keyframes(p, [[0, 0.52], [1, 0.35]]);
    flyUniforms.amount.value = keyframes(p, [[0, 0.6], [1, 1]]);
    scene.fog.color.copy(fogA).lerp(fogB, 1 - glow);
  };

  // --- camera: an orbit; scroll drives the angle, height and distance.
  // It starts near the roots looking up the trunk and ends high above the crown.
  const orbit = { angle: 0, radius: 0, height: 0, look: 0 };
  const cameraAt = (p, drift, aspect) => {
    orbit.angle = 0.9 + p * Math.PI * 2.2 + drift;
    const portraitDistance = Math.max(1, 0.72 / aspect);
    orbit.radius = keyframes(p, [[0, 66], [0.18, 52], [0.45, 69], [1, 102]]) * K * portraitDistance;
    orbit.height = keyframes(p, [[0, 9], [0.35, 17], [0.7, 40], [1, 85]]) * K;
    orbit.look = keyframes(p, [[0, 31], [0.4, 33], [1, 32]]) * K;
  };

  let targetProgress = 0;
  let progress = 0;
  const readScroll = () => {
    const max = root.scrollHeight - window.innerHeight;
    targetProgress = max > 0 ? clamp01(window.scrollY / max) : 0;
  };
  readScroll();
  progress = targetProgress;

  const pointer = { x: 0, y: 0, sx: 0, sy: 0 };
  window.addEventListener(
    "pointermove",
    (event) => {
      if (event.pointerType !== "mouse") return;
      pointer.x = (event.clientX / window.innerWidth) * 2 - 1;
      pointer.y = (event.clientY / window.innerHeight) * 2 - 1;
    },
    { passive: true },
  );

  let viewW = 1;
  let viewH = 1;
  const resize = () => {
    viewW = canvas.clientWidth || window.innerWidth;
    viewH = canvas.clientHeight || window.innerHeight;
    renderer.setSize(viewW, viewH, false);
    camera.aspect = viewW / viewH;
    camera.fov = camera.aspect < 0.8 ? 64 : 56;
    camera.updateProjectionMatrix();
  };
  resize();

  const clock = new THREE.Clock();
  let elapsed = 0;
  let drift = 0;
  const leafEuler = new THREE.Euler();
  const leafQuat = new THREE.Quaternion();
  const leafScale = new THREE.Vector3();

  const frame = () => {
    const dt = Math.min(clock.getDelta(), 0.05);
    elapsed += dt;
    const still = reducedMotion.matches;

    progress = still ? targetProgress : progress + (targetProgress - progress) * (1 - Math.exp(-dt * 4));
    pointer.sx += (pointer.x - pointer.sx) * (1 - Math.exp(-dt * 3));
    pointer.sy += (pointer.y - pointer.sy) * (1 - Math.exp(-dt * 3));
    if (!still) drift += dt * 0.016;

    cameraAt(progress, drift, viewW / viewH);
    const angle = orbit.angle + (still ? 0 : pointer.sx * 0.05);
    const cx = Math.cos(angle) * orbit.radius;
    const cz = Math.sin(angle) * orbit.radius;
    camera.position.set(cx, Math.max(orbit.height - (still ? 0 : pointer.sy * K), groundTop(cx, cz) + 4), cz);
    camera.lookAt(0, orbit.look, 0);

    // On wide screens, push the tree right of the hero text; centre it later.
    const shift = viewW / viewH > 1.15 ? 0.16 * (1 - smoothstep01(clamp01(progress / 0.14))) : 0;
    if (shift > 0.001) {
      const fullW = viewW * (1 + shift * 2);
      camera.aspect = fullW / viewH;
      camera.setViewOffset(fullW, viewH, 0, 0, viewW, viewH);
    } else if (camera.view && camera.view.enabled) {
      camera.aspect = viewW / viewH;
      camera.clearViewOffset();
    }

    applyDusk(progress);
    sky.position.copy(camera.position);

    if (!still) {
      flyUniforms.time.value = elapsed;
      for (let i = 0; i < flyCount; i++) {
        const s = flySeed[i];
        const a = s.a + elapsed * s.s;
        const d = s.d + Math.sin(elapsed * 0.4 + i) * K;
        flyPos[i * 3] = Math.cos(a) * d;
        flyPos[i * 3 + 1] = s.y + Math.sin(elapsed * 0.7 + i * 1.3) * K;
        flyPos[i * 3 + 2] = Math.sin(a) * d;
      }
      if (flyCount) flyGeo.attributes.position.needsUpdate = true;

      for (let i = 0; i < fallCount; i++) {
        const leaf = fallState[i];
        if (!leaf.alive) respawnLeaf(leaf, true);
        leaf.p.y -= leaf.fall * dt;
        leaf.p.x += Math.sin(elapsed * leaf.sway + leaf.phase) * dt * K;
        leaf.p.z += Math.cos(elapsed * leaf.sway * 0.7 + leaf.phase) * dt * K * 0.7;
        leaf.rot.x += leaf.spin.x * dt;
        leaf.rot.y += leaf.spin.y * dt;
        leaf.rot.z += leaf.spin.z * dt;
        if (leaf.p.y < groundTop(leaf.p.x, leaf.p.z) + 0.3) respawnLeaf(leaf, false);
        leafEuler.copy(leaf.rot);
        leafQuat.setFromEuler(leafEuler);
        matrix.compose(leaf.p, leafQuat, leafScale.setScalar(leaf.size));
        falling.setMatrixAt(i, matrix);
      }
      if (fallCount) falling.instanceMatrix.needsUpdate = true;

      lanternLight.intensity = lanternPower * (0.94 + 0.06 * Math.sin(elapsed * 9) * Math.sin(elapsed * 3.7));
    }

    renderer.render(scene, camera);
  };

  let running = false;
  let frameId = 0;
  const queueFrame = () => {
    if (running && !frameId) frameId = requestAnimationFrame(loop);
  };
  const loop = () => {
    frameId = 0;
    frame();
    if (!reducedMotion.matches) queueFrame();
  };
  const start = () => {
    if (running) return;
    running = true;
    clock.getDelta();
    queueFrame();
  };
  const stop = () => {
    running = false;
    cancelAnimationFrame(frameId);
    frameId = 0;
  };
  window.addEventListener("scroll", () => {
    readScroll();
    queueFrame();
  }, { passive: true });
  new ResizeObserver(() => {
    resize();
    readScroll();
    queueFrame();
  }).observe(canvas);
  reducedMotion.addEventListener("change", queueFrame);
  document.addEventListener("visibilitychange", () => (document.hidden ? stop() : start()));
  window.addEventListener("beforeprint", stop);
  window.addEventListener("afterprint", start);

  frame();
  root.classList.add("forest-ready");
  if (!document.hidden) start();

  const tag = document.getElementById("build-tag");
  const tagText = document.getElementById("build-tag-text");
  if (tag && tagText) {
    const lang = root.lang || "en";
    const n = new Intl.NumberFormat(lang).format(Math.round(pieceCount));
    tagText.textContent = lang === "ru" ? `Один дуб · ${n} деталей` : `One oak · ${n} pieces`;
    tag.hidden = false;
  }

  // debugging hook for screenshots: window.__forest.set(0.5)
  window.__forest = {
    pause: stop,
    set(p) {
      targetProgress = progress = clamp01(p);
      frame();
    },
  };
};

const boot = () => {
  try {
    const t0 = performance.now();
    main();
    console.info(`Oak scene built in ${Math.round(performance.now() - t0)} ms`);
  } catch (error) {
    console.warn("Oak scene disabled:", error);
    root.classList.add("forest-failed");
  }
};

if ("requestIdleCallback" in window) {
  window.requestIdleCallback(boot, { timeout: 600 });
} else {
  setTimeout(boot, 60);
}
