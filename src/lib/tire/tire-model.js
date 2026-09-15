/* Fahrenheit Tire — procedural 225/65R17 tire + machined aluminium wheel.
   Real-world metres, y-up. Built axis-up then stood upright so the tread
   rests on the ground plane. Three tread programmes share one generator.

   buildTire(THREE, opts) — opts.pattern and opts.envMap are the original
   contract. opts.dims, opts.patternOverride, opts.sidewall and opts.name are
   additive and optional; the bake pipeline (see docs/PHOTO-TO-TIRE.md) uses
   them to render a size and tread other than the reference 225/65R17. */

const RIM_R = 0.2159;        // 17" bead-seat radius
const OD_R = 0.362;          // overall radius (tread crown, centreline)
const TREAD_DEPTH = 0.0110;
const TREAD_HALF = 0.0915;   // half of the moulded tread width
const HALF_W = 0.1125;       // half section width (225 mm)
const BEAD_Y = 0.0955;
const CROWN_DROP = 0.0085;

/* The reference size as one object. `opts.dims` swaps it for another size;
   omit it and this exact object is used by identity, so the default build
   stays bit-identical to the one this file has always produced. */
const REF_DIMS = {
  rimR: RIM_R, odR: OD_R, treadDepth: TREAD_DEPTH,
  treadHalf: TREAD_HALF, halfW: HALF_W, beadY: BEAD_Y,
};

function dimsFrom(opts) {
  if (!opts.dims) return REF_DIMS;
  const d = { ...REF_DIMS, ...opts.dims };
  // Numbers that match the reference must still take the reference path.
  return Object.keys(REF_DIMS).every((k) => d[k] === REF_DIMS[k]) ? REF_DIMS : d;
}

/* One radial ratio drives every hand-authored radius in this file: the span
   from bead seat to the base of the tread. Sidewall height, crown drop and
   the shoulder curve all ride it together, so the profile stays continuous
   at any size instead of kinking where the tread meets the shoulder. */
const radialK = (D) =>
  D === REF_DIMS ? 1 : (D.odR - D.treadDepth - D.rimR) / (OD_R - TREAD_DEPTH - RIM_R);

/* Crown drop: the tread rounds off toward the shoulder. */
const topRFor = (D) => {
  const drop = CROWN_DROP * radialK(D);
  return (y) => D.odR - drop * Math.pow(Math.min(Math.abs(y) / D.treadHalf, 1), 2.6);
};

/* Maps a profile point [radius, axial] authored at the reference size onto
   another one. Returns the point untouched at the reference size. */
function profileMapper(D) {
  if (D === REF_DIMS) return (p) => p;
  const rk = radialK(D);
  const yk = D.halfW / HALF_W;
  return ([r, y]) => [D.rimR + (r - RIM_R) * rk, y * yk];
}

const PATTERNS = {
  winter: {
    label: 'WINTER',
    code: 'TORCH W-1',
    pitches: 40,
    rows: [
      { yc: -0.0715, w: 0.0400, lat: 2, sipes: 3, skew: -13, stagger: 0.42 },
      { yc: -0.0245, w: 0.0330, lat: 1, sipes: 4, skew: -23, stagger: 0.10 },
      { yc: 0.0245, w: 0.0330, lat: 1, sipes: 4, skew: 23, stagger: 0.10 },
      { yc: 0.0715, w: 0.0400, lat: 2, sipes: 3, skew: 13, stagger: 0.42 },
    ],
    gap: 0.0135,
  },
  touring: {
    label: 'ALL-SEASON TOURING',
    code: 'TORCH A-3',
    pitches: 44,
    rows: [
      { yc: -0.0755, w: 0.0320, lat: 2, sipes: 2, skew: 0, stagger: 0 },
      { yc: -0.0385, w: 0.0290, lat: 1, sipes: 2, skew: 0, stagger: 0 },
      { yc: 0.0000, w: 0.0330, lat: 1, sipes: 1, skew: 0, stagger: 0 },
      { yc: 0.0385, w: 0.0290, lat: 1, sipes: 2, skew: 0, stagger: 0 },
      { yc: 0.0755, w: 0.0320, lat: 2, sipes: 2, skew: 0, stagger: 0 },
    ],
    gap: 0.0030,
  },
  allterrain: {
    label: 'ALL-TERRAIN',
    code: 'TORCH X-2',
    pitches: 26,
    rows: [
      { yc: -0.0690, w: 0.0450, lat: 2, sipes: 1, skew: -5, stagger: 0.5 },
      { yc: 0.0000, w: 0.0560, lat: 2, sipes: 1, skew: 0, stagger: 0 },
      { yc: 0.0690, w: 0.0450, lat: 2, sipes: 1, skew: 5, stagger: 0.5 },
    ],
    gap: 0.0230,
  },
};

/* ---------- geometry merge (BufferGeometryUtils is not in the pinned map) ---------- */
function mergeGeoms(THREE, chunks) {
  const parts = [];
  let count = 0;
  for (const { geom, matrix } of chunks) {
    const g = geom.index ? geom.toNonIndexed() : geom.clone();
    g.applyMatrix4(matrix);
    const n = g.attributes.position.count;
    parts.push({
      p: g.attributes.position.array,
      n: g.attributes.normal.array,
      uv: g.attributes.uv ? g.attributes.uv.array : new Float32Array(n * 2),
    });
    count += n;
  }
  const pos = new Float32Array(count * 3);
  const nor = new Float32Array(count * 3);
  const uvs = new Float32Array(count * 2);
  let o3 = 0, o2 = 0;
  for (const q of parts) {
    pos.set(q.p, o3); nor.set(q.n, o3); uvs.set(q.uv, o2);
    o3 += q.p.length; o2 += q.uv.length;
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  return out;
}

/* ---------- carcass profile ---------- */
function carcassProfile(THREE, D) {
  const topR = topRFor(D);
  const map = profileMapper(D);
  const half = [];                        // from crown centre out to bead
  for (let i = 0; i <= 13; i++) {
    const y = (i / 13) * D.treadHalf;
    half.push([topR(y) - D.treadDepth, y]);
  }
  const shoulder = [
    [0.3390, 0.0952], [0.3300, 0.0992], [0.3175, 0.1035],
    [0.3010, 0.1078], [0.2810, 0.1110], [0.2600, 0.1125],
    [0.2400, 0.1118], [0.2250, 0.1085], [0.2172, 0.1020],
    [RIM_R, BEAD_Y], [RIM_R + 0.0015, 0.0905],
  ].map(map);
  const up = half.concat(shoulder);
  const pts = [];
  for (let i = up.length - 1; i >= 0; i--) pts.push(new THREE.Vector2(up[i][0], -up[i][1]));
  for (let i = 0; i < up.length; i++) pts.push(new THREE.Vector2(up[i][0], up[i][1]));
  // index ranges (LatheGeometry maps v uniformly per point index)
  const n = pts.length - 1;
  const marks = {
    crownA: (up.length - 1 - 13) / n,
    crownB: (up.length - 1 + 13) / n,
    shoulderA: (up.length - 1 - 13 - 4) / n,
    shoulderB: (up.length - 1 + 13 + 4) / n,
    sideA: (up.length - 1 - 13 - 8) / n,
    sideB: (up.length - 1 + 13 + 8) / n,
  };
  return { pts, marks };
}

/* ---------- sidewall texture (bump + roughness) ---------- */
function sidewallMaps(THREE, marks, text) {
  const W = 4096, H = 1024;
  const bump = document.createElement('canvas'); bump.width = W; bump.height = H;
  const rough = document.createElement('canvas'); rough.width = W; rough.height = H;
  const b = bump.getContext('2d'), r = rough.getContext('2d');
  b.fillStyle = '#808080'; b.fillRect(0, 0, W, H);
  r.fillStyle = '#f0f0f0'; r.fillRect(0, 0, W, H);   // rubber is matte by default

  const vy = (v) => (1 - v) * H;   // texture v=0 at canvas bottom

  // soft specular sheen band: upper sidewall / shoulder only
  for (const [a, c] of [[marks.sideA, marks.crownA], [marks.crownB, marks.sideB]]) {
    const y0 = Math.min(vy(a), vy(c)), y1 = Math.max(vy(a), vy(c));
    const g = r.createLinearGradient(0, y0, 0, y1);
    g.addColorStop(0, 'rgba(140,140,140,0)');
    g.addColorStop(0.45, 'rgba(120,120,120,1)');
    g.addColorStop(1, 'rgba(150,150,150,0)');
    r.fillStyle = g; r.fillRect(0, y0, W, y1 - y0);
  }

  // radial moulding ribs across the sidewalls
  for (const [a, c] of [[0.02, marks.sideA], [marks.sideB, 0.98]]) {
    const y0 = Math.min(vy(a), vy(c)), y1 = Math.max(vy(a), vy(c));
    for (let x = 0; x < W; x += 7) {
      b.fillStyle = x % 14 === 0 ? '#8a8a8a' : '#767676';
      b.fillRect(x, y0, 3, y1 - y0);
    }
  }

  // fine tread-face grain
  for (let i = 0; i < 26000; i++) {
    const x = Math.random() * W, y = vy(marks.crownB) + Math.random() * (vy(marks.crownA) - vy(marks.crownB));
    b.fillStyle = Math.random() > 0.5 ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.06)';
    b.fillRect(x, y, 2, 2);
  }

  const raised = (ctx, text, x, y, size, weight, track, embossed) => {
    ctx.save();
    ctx.translate(x, y);
    ctx.font = `${weight} ${size}px "Archivo", "Helvetica Neue", sans-serif`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    let str = text;
    if (track) { ctx.letterSpacing = `${track}px`; }
    ctx.fillStyle = embossed ? '#5c5c5c' : '#e2e2e2';
    ctx.fillText(str, 0, embossed ? -size * 0.06 : 0);
    ctx.fillStyle = embossed ? '#a2a2a2' : '#333333';
    ctx.fillText(str, 0, embossed ? size * 0.06 : size * 0.09);
    ctx.fillStyle = embossed ? '#6e6e6e' : '#c8c8c8';
    ctx.fillText(str, 0, 0);
    ctx.restore();
  };

  const bandText = (mid, mirror) => {
    const cy = vy(mid);
    for (let k = 0; k < 4; k++) {
      const cx = (k + 0.5) * (W / 4);
      b.save();
      b.translate(cx, cy);
      if (mirror) b.scale(-1, -1);   // outboard face: u and v both run reversed
      raised(b, text.brandText, 0, -64, 96, 900, 7, false);
      b.save();
      b.font = '500 58px "JetBrains Mono", monospace';
      b.textAlign = 'center'; b.textBaseline = 'middle';
      b.fillStyle = '#dedede'; b.fillText(text.sizeText, 0, 26);
      b.fillStyle = '#3a3a3a'; b.fillText(text.sizeText, 0, 33);
      b.fillStyle = '#c4c4c4'; b.fillText(text.sizeText, 0, 29);
      b.restore();
      raised(b, text.markLine, 0, 88, 34, 700, 5, false);
      b.restore();
    }
  };
  bandText((marks.sideA + 0.02) / 2 + 0.01, false);
  bandText((marks.sideB + 0.98) / 2 - 0.01, true);

  const mk = (cv) => {
    const t = new THREE.CanvasTexture(cv);
    t.wrapS = THREE.RepeatWrapping; t.wrapT = THREE.ClampToEdgeWrapping;
    t.anisotropy = 8;
    return t;
  };
  return { bumpMap: mk(bump), roughnessMap: mk(rough) };
}

function brushedMap(THREE) {
  const c = document.createElement('canvas'); c.width = 1024; c.height = 128;
  const x = c.getContext('2d');
  x.fillStyle = '#4a4a4a'; x.fillRect(0, 0, 1024, 128);
  for (let i = 0; i < 5200; i++) {
    const w = 6 + Math.random() * 90;
    x.fillStyle = `rgba(${Math.random() > 0.5 ? 255 : 0},${Math.random() > 0.5 ? 255 : 0},${Math.random() > 0.5 ? 255 : 0},0.05)`;
    x.fillStyle = Math.random() > 0.5 ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.07)';
    x.fillRect(Math.random() * 1024, Math.random() * 128, w, 1);
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(1, 3);
  t.anisotropy = 8;
  return t;
}

/* ---------- studio environment (aluminium needs something to reflect) ---------- */
export function studioEnvironment(THREE, renderer) {
  const s = new THREE.Scene();
  s.background = new THREE.Color(0x07090b);
  const box = (w, h, d, hex, mul, pos) => {
    const col = new THREE.Color(hex).multiplyScalar(mul);
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshBasicMaterial({ color: col }));
    m.position.set(pos[0], pos[1], pos[2]);
    s.add(m);
  };
  box(8, 6, 0.1, 0xfff1e0, 3.0, [-5, 4.5, 3.2]);    // key softbox, upper-left
  box(6, 5, 0.1, 0xa9d4ff, 4.4, [5, 1.6, -4.6]);    // cool rim, behind-right
  box(3, 6, 0.1, 0xffffff, 0.5, [0.5, 2, 6]);       // faint frontal fill
  box(14, 0.1, 14, 0x1b2027, 0.35, [0, -3.2, 0]);   // floor bounce
  const pm = new THREE.PMREMGenerator(renderer);
  const tex = pm.fromScene(s, 0.03).texture;
  pm.dispose();
  return tex;
}

/* ---------- the wheel ---------- */
function buildWheel(THREE, mats, D) {
  const g = new THREE.Group();
  g.name = 'wheel';
  /* The wheel is one machined part, so another size is the same part scaled:
     radially by the bead-seat diameter, axially by the section width. Both
     ratios are 1 at the reference size, so this is an identity transform. */
  g.scale.set(D.rimR / RIM_R, D.halfW / HALF_W, D.rimR / RIM_R);
  const FACE = 0.0585;  // axial position of the spoke face (outboard)

  const barrelPts = [
    [0.2270, -0.0995], [0.2255, -0.1015], [0.2168, -0.0975], [RIM_R, -0.0930],
    [0.2100, -0.0855], [0.1960, -0.0790], [0.1880, -0.0620], [0.1872, -0.0180],
    [0.1900, 0.0120], [0.1990, 0.0300], [0.2085, 0.0410], [RIM_R, 0.0620],
    [RIM_R, 0.0930], [0.2168, 0.0975], [0.2255, 0.1015], [0.2270, 0.0995],
  ].map(([r, y]) => new THREE.Vector2(r, y));
  const barrel = new THREE.Mesh(new THREE.LatheGeometry(barrelPts, 128), mats.alumBarrel);
  barrel.name = 'rim_barrel';
  g.add(barrel);

  // outer flange lip, brighter machined edge
  const lip = new THREE.Mesh(new THREE.TorusGeometry(0.2245, 0.0048, 16, 128), mats.alumFace);
  lip.name = 'rim_lip';
  lip.rotation.x = Math.PI / 2;
  lip.position.y = 0.0985;
  g.add(lip);

  // spokes
  const sp = new THREE.Shape();
  const pts = [
    [-0.0330, 0.0620], [-0.0362, 0.1180], [-0.0424, 0.1660], [-0.0470, 0.2085],
    [0.0470, 0.2085], [0.0424, 0.1660], [0.0362, 0.1180], [0.0330, 0.0620],
  ];
  sp.moveTo(pts[0][0], pts[0][1]);
  sp.lineTo(pts[1][0], pts[1][1]);
  sp.quadraticCurveTo(-0.0376, 0.1430, pts[2][0], pts[2][1]);
  sp.lineTo(pts[3][0], pts[3][1]);
  sp.lineTo(pts[4][0], pts[4][1]);
  sp.lineTo(pts[5][0], pts[5][1]);
  sp.quadraticCurveTo(0.0376, 0.1430, pts[6][0], pts[6][1]);
  sp.lineTo(pts[7][0], pts[7][1]);
  sp.closePath();
  const spokeGeom = new THREE.ExtrudeGeometry(sp, {
    depth: 0.0260, bevelEnabled: true, bevelThickness: 0.0040,
    bevelSize: 0.0046, bevelSegments: 3, curveSegments: 10,
  });
  const chunks = [];
  for (let i = 0; i < 5; i++) {
    const m = new THREE.Matrix4()
      .makeRotationY((i / 5) * Math.PI * 2)
      .multiply(new THREE.Matrix4().makeTranslation(0, FACE - 0.0260, 0))
      .multiply(new THREE.Matrix4().makeRotationX(-Math.PI / 2 - 0.14));
    chunks.push({ geom: spokeGeom, matrix: m });
  }
  const spokes = new THREE.Mesh(mergeGeoms(THREE, chunks), mats.alumFace);
  spokes.name = 'spokes';
  g.add(spokes);

  const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.0745, 0.0730, 0.0320, 64), mats.alumFace);
  hub.name = 'hub';
  hub.position.y = FACE - 0.0160;
  g.add(hub);

  const hubFace = hub.position.y + 0.0150;

  const pad = new THREE.Mesh(new THREE.CylinderGeometry(0.0560, 0.0560, 0.0040, 48), mats.alumBarrel);
  pad.name = 'hub_pad';
  pad.position.y = hubFace - 0.0055;
  g.add(pad);

  for (let i = 0; i < 5; i++) {
    const a = (i / 5) * Math.PI * 2 + 0.32;
    const px = Math.cos(a) * 0.0572, pz = Math.sin(a) * 0.0572;
    const well = new THREE.Mesh(new THREE.CylinderGeometry(0.0118, 0.0104, 0.0200, 24), mats.recess);
    well.name = `lug_recess_${i + 1}`;
    well.position.set(px, hubFace - 0.0098, pz);
    g.add(well);
    const nut = new THREE.Mesh(new THREE.CylinderGeometry(0.0094, 0.0094, 0.0135, 6), mats.steel);
    nut.name = `lug_nut_${i + 1}`;
    nut.rotation.y = a;
    nut.position.set(px, hubFace - 0.0058, pz);
    g.add(nut);
  }

  const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.0355, 0.0368, 0.0130, 48), mats.capVoid);
  cap.name = 'centre_cap';
  cap.position.y = hubFace + 0.0040;
  g.add(cap);
  const capRing = new THREE.Mesh(new THREE.TorusGeometry(0.0352, 0.0016, 10, 64), mats.torch);
  capRing.name = 'centre_cap_ring';
  capRing.rotation.x = Math.PI / 2;
  capRing.position.y = hubFace + 0.0100;
  g.add(capRing);

  // brake rotor glimpsed through the spoke windows
  const rotor = new THREE.Mesh(new THREE.CylinderGeometry(0.1530, 0.1530, 0.0240, 64), mats.rotor);
  rotor.name = 'brake_rotor';
  rotor.position.y = -0.0180;
  g.add(rotor);
  const rotorHat = new THREE.Mesh(new THREE.CylinderGeometry(0.0700, 0.0700, 0.0600, 40), mats.recess);
  rotorHat.name = 'rotor_hat';
  rotorHat.position.y = 0.0100;
  g.add(rotorHat);

  return g;
}

/* ---------- tread ---------- */
function buildTread(THREE, pattern, mat, D) {
  const topR = topRFor(D);
  const chunks = [];
  const N = pattern.pitches;
  const pitch = (Math.PI * 2) / N;
  const arc = D.odR * pitch;

  const axial = new THREE.Vector3(0, 1, 0);
  const radial = new THREE.Vector3();
  const circ = new THREE.Vector3();
  const pos = new THREE.Vector3();

  for (const row of pattern.rows) {
    const latN = row.lat;
    const latW = (row.w - (latN - 1) * 0.0052) / latN;
    for (let li = 0; li < latN; li++) {
      const yStart = row.yc - row.w / 2 + li * (latW + 0.0052);
      const yc = yStart + latW / 2;
      const tR = topR(yc);
      const baseR = tR - D.treadDepth - 0.0025;
      const depth = tR - baseR;
      const blockArc = arc - pattern.gap;
      const sipeN = row.sipes;
      const slabArc = (blockArc - (sipeN - 1) * 0.0023) / sipeN;

      const geoms = [];
      for (let si = 0; si < sipeN; si++) {
        const s = new THREE.Shape();
        const hx = latW / 2, hy = slabArc / 2;
        const rr = 0.0022;
        s.moveTo(-hx + rr, -hy);
        s.lineTo(hx - rr, -hy);
        s.quadraticCurveTo(hx, -hy, hx, -hy + rr);
        s.lineTo(hx, hy - rr);
        s.quadraticCurveTo(hx, hy, hx - rr, hy);
        s.lineTo(-hx + rr, hy);
        s.quadraticCurveTo(-hx, hy, -hx, hy - rr);
        s.lineTo(-hx, -hy + rr);
        s.quadraticCurveTo(-hx, -hy, -hx + rr, -hy);
        s.closePath();
        const g = new THREE.ExtrudeGeometry(s, {
          depth, bevelEnabled: true, bevelThickness: 0.0013,
          bevelSize: 0.0014, bevelSegments: 1, curveSegments: 2,
        });
        g.translate(0, -blockArc / 2 + slabArc / 2 + si * (slabArc + 0.0023), 0);
        if (row.skew) g.rotateZ((row.skew * Math.PI) / 180);
        geoms.push(g);
      }

      for (let i = 0; i < N; i++) {
        const theta = i * pitch + row.stagger * pitch;
        radial.set(Math.cos(theta), 0, Math.sin(theta));
        circ.set(-Math.sin(theta), 0, Math.cos(theta));
        pos.copy(radial).multiplyScalar(baseR).setY(yc);
        const m = new THREE.Matrix4().makeBasis(axial, circ, radial).setPosition(pos);
        for (const g of geoms) chunks.push({ geom: g, matrix: m });
      }
    }
  }
  const mesh = new THREE.Mesh(mergeGeoms(THREE, chunks), mat);
  mesh.name = 'tread_blocks';
  return mesh;
}

/* ---------- assembly ---------- */
export function buildTire(THREE, opts = {}) {
  const base = PATTERNS[opts.pattern] || PATTERNS.winter;
  /* Additive overrides, every one optional. Omit all of them and this
     function behaves exactly as it did before they existed. */
  const pattern = opts.patternOverride ? { ...base, ...opts.patternOverride } : base;
  const D = dimsFrom(opts);
  const text = {
    brandText: 'FAHRENHEIT',
    sizeText: '225/65R17  102H',
    markLine: `${pattern.code}   M+S   TUBELESS`,
    ...(opts.sidewall || {}),
  };
  const env = opts.envMap || null;

  const { pts, marks } = carcassProfile(THREE, D);
  const { bumpMap, roughnessMap } = sidewallMaps(THREE, marks, text);
  const brushed = brushedMap(THREE);

  const mats = {
    rubber: new THREE.MeshStandardMaterial({
      name: 'rubber_vulcanised', color: 0x252220, roughness: 0.93, metalness: 0.0,
      bumpMap, bumpScale: 3.0, roughnessMap, envMap: env, envMapIntensity: 0.7,
    }),
    tread: new THREE.MeshStandardMaterial({
      name: 'rubber_tread', color: 0x211e1c, roughness: 0.88, metalness: 0.0,
      envMap: env, envMapIntensity: 0.55,
    }),
    alumFace: new THREE.MeshPhysicalMaterial({
      name: 'aluminium_machined', color: 0x848c93, roughness: 0.40, metalness: 0.88,
      envMap: env, envMapIntensity: 0.70, anisotropy: 0.7,
    }),
    alumBarrel: new THREE.MeshStandardMaterial({
      name: 'aluminium_barrel', color: 0x70777d, roughness: 0.52, metalness: 0.88,
      roughnessMap: brushed, envMap: env, envMapIntensity: 0.85,
    }),
    steel: new THREE.MeshStandardMaterial({
      name: 'steel_lug', color: 0x656b70, roughness: 0.40, metalness: 0.95,
      envMap: env, envMapIntensity: 0.9,
    }),
    recess: new THREE.MeshStandardMaterial({
      name: 'shadow_recess', color: 0x24292e, roughness: 0.78, metalness: 0.35,
      envMap: env, envMapIntensity: 0.3,
    }),
    rotor: new THREE.MeshStandardMaterial({
      name: 'rotor_iron', color: 0x4d5257, roughness: 0.52, metalness: 0.7,
      envMap: env, envMapIntensity: 0.5,
    }),
    capVoid: new THREE.MeshStandardMaterial({
      name: 'cap_void', color: 0x0c0f12, roughness: 0.45, metalness: 0.3,
      envMap: env, envMapIntensity: 0.6,
    }),
    torch: new THREE.MeshStandardMaterial({
      name: 'torch_orange', color: 0xff5b04, roughness: 0.42, metalness: 0.0,
      emissive: 0x3a1200, emissiveIntensity: 1,
    }),
  };

  const axisUp = new THREE.Group();
  axisUp.name = 'assembly';

  const carcass = new THREE.Mesh(new THREE.LatheGeometry(pts, 192), mats.rubber);
  carcass.name = 'tire_carcass';
  axisUp.add(carcass);
  axisUp.add(buildTread(THREE, pattern, mats.tread, D));
  axisUp.add(buildWheel(THREE, mats, D));

  const root = new THREE.Group();
  root.name = opts.name || `fahrenheit_225-65R17_${opts.pattern || 'winter'}`;
  axisUp.rotation.x = Math.PI / 2;
  root.add(axisUp);
  root.userData = { label: pattern.label, code: pattern.code };
  return root;
}

export const patternKeys = Object.keys(PATTERNS);
export const patternMeta = PATTERNS;

/* Capability marker for the bake pipeline: version 2 is the first that reads
   opts.dims / opts.patternOverride / opts.sidewall / opts.name. The harness
   checks for it rather than silently baking a 225/65R17 for every spec. */
export const BUILD_TIRE_OPTS_VERSION = 2;

/** The reference dimensions this file falls back to, for callers deriving
 *  another size against them. Frozen — it is compared by identity inside. */
export const referenceDims = Object.freeze({ ...REF_DIMS });
