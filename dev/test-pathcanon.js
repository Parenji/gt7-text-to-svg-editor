/**
 * Suite di verifica per lib/pathCanon.ts
 *
 * Il criterio non e' "il codice non lancia errori", ma "la geometria e'
 * identica". Per ogni caso confrontiamo i punti campionati lungo il path
 * prodotto con quelli campionati lungo il path di riferimento (parser
 * indipendente, semantica della specifica SVG) e misuriamo la distanza
 * massima. Un path corrotto produce distanze enormi.
 *
 * Uso: node dev/test-pathcanon.js
 */
const path = require('path')
const ROOT = path.join(__dirname, '..')
const { execFileSync } = require('child_process')

// Compiliamo il modulo TypeScript al volo in dev/build
execFileSync(path.join(ROOT, 'node_modules', '.bin', 'tsc'), [
  'lib/pathCanon.ts', '--outDir', 'dev/build', '--module', 'commonjs',
  '--target', 'ES2020', '--moduleResolution', 'node', '--esModuleInterop',
  '--skipLibCheck', '--types', 'node',
], { cwd: ROOT, stdio: 'inherit' })

const { canonicalizePathData, toAbsoluteMlc, tokenizePathData } = require(path.join(ROOT, 'dev', 'build', 'pathCanon.js'))

/* ------------------------------------------------------------------ *
 * Riferimento indipendente: campiona i punti lungo un path SVG
 * seguendo la semantica della specifica W3C.
 * ------------------------------------------------------------------ */

/** Valutazione di una cubica. */
function cubic(p0, p1, p2, p3, t) {
  const mt = 1 - t
  return mt * mt * mt * p0 + 3 * mt * mt * t * p1 + 3 * mt * t * t * p2 + t * t * t * p3
}

/** Converte un arco (parametri endpoint) in una lista di cubiche. */
function refArcToCubic(x1, y1, rx, ry, rotDeg, largeArc, sweep, x2, y2) {
  // Implementazione indipendente e compatta, usata solo come riferimento.
  if (x1 === x2 && y1 === y2) return []
  rx = Math.abs(rx); ry = Math.abs(ry)
  if (rx === 0 || ry === 0) return [[x1, y1, x2, y2, x2, y2]]
  const phi = (rotDeg * Math.PI) / 180
  const cp = Math.cos(phi), sp = Math.sin(phi)
  const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2
  const x1p = cp * dx + sp * dy, y1p = -sp * dx + cp * dy
  const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry)
  if (lam > 1) { const s = Math.sqrt(lam); rx *= s; ry *= s }
  const sign = largeArc !== sweep ? 1 : -1
  const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p
  const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p
  const co = sign * Math.sqrt(Math.max(0, num / den))
  const cxp = (co * rx * y1p) / ry
  const cyp = (-co * ry * x1p) / rx
  const cx = cp * cxp - sp * cyp + (x1 + x2) / 2
  const cy = sp * cxp + cp * cyp + (y1 + y2) / 2
  const ang = (ux, uy, vx, vy) => {
    const dot = ux * vx + uy * vy
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy)
    let a = Math.acos(Math.min(1, Math.max(-1, dot / len)))
    if (ux * vy - uy * vx < 0) a = -a
    return a
  }
  const th1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry)
  let dth = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry)
  if (!sweep && dth > 0) dth -= 2 * Math.PI
  if (sweep && dth < 0) dth += 2 * Math.PI
  const n = Math.max(1, Math.ceil(Math.abs(dth) / (Math.PI / 2)))
  const delta = dth / n
  const t = (4 / 3) * Math.tan(delta / 4)
  const curves = []
  let th = th1, sx = x1, sy = y1
  for (let k = 0; k < n; k++) {
    const thn = th + delta
    const ex = cp * rx * Math.cos(thn) - sp * ry * Math.sin(thn) + cx
    const ey = sp * rx * Math.cos(thn) + cp * ry * Math.sin(thn) + cy
    const c1x = sx + t * (cp * -rx * Math.sin(th) - sp * ry * Math.cos(th))
    const c1y = sy + t * (sp * -rx * Math.sin(th) + cp * ry * Math.cos(th))
    const c2x = ex - t * (cp * -rx * Math.sin(thn) - sp * ry * Math.cos(thn))
    const c2y = ey - t * (sp * -rx * Math.sin(thn) + cp * ry * Math.cos(thn))
    curves.push([c1x, c1y, c2x, c2y, ex, ey])
    th = thn; sx = ex; sy = ey
  }
  if (curves.length) { curves[curves.length - 1][4] = x2; curves[curves.length - 1][5] = y2 }
  return curves
}

/**
 * Campiona i punti lungo un path data arbitrario.
 * Restituisce { points, subpaths } dove subpaths conta i moveTo.
 */
function samplePath(d, samplesPerCurve = 24) {
  const tokens = tokenizePathData(d)
  const points = []
  let i = 0, cx = 0, cy = 0, sx = 0, sy = 0, prev = ''
  let pcx2 = 0, pcy2 = 0, pqx1 = 0, pqy1 = 0
  let subpaths = -1 // il primo M porta a 0

  const num = () => (typeof tokens[i] === 'number' ? tokens[i++] : 0)
  const more = () => i < tokens.length && typeof tokens[i] === 'number'

  while (i < tokens.length) {
    const raw = tokens[i++]
    if (typeof raw !== 'string') throw new Error('token inatteso')
    const low = raw.toLowerCase()
    const rel = raw === low
    const arity = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 }[low]
    if (arity === undefined) throw new Error('comando sconosciuto ' + raw)

    if (low === 'z') { points.push([sx, sy]); cx = sx; cy = sy; prev = 'Z'; continue }

    let first = true
    do {
      const a = []
      for (let k = 0; k < arity; k++) a.push(num())
      const P = (x, y) => (rel ? [cx + x, cy + y] : [x, y])

      if (low === 'm') {
        const [x, y] = P(a[0], a[1])
        if (first) { subpaths++; points.push([x, y]); sx = x; sy = y } else points.push([x, y])
        cx = x; cy = y; prev = 'M'
      } else if (low === 'l') {
        const [x, y] = P(a[0], a[1]); points.push([x, y]); cx = x; cy = y; prev = 'L'
      } else if (low === 'h') {
        const [x] = P(a[0], 0); points.push([x, cy]); cx = x; prev = 'L'
      } else if (low === 'v') {
        const [, y] = P(0, a[0]); points.push([cx, y]); cy = y; prev = 'L'
      } else if (low === 'c') {
        const [x1, y1] = P(a[0], a[1]); const [x2, y2] = P(a[2], a[3]); const [x, y] = P(a[4], a[5])
        for (let s = 1; s <= samplesPerCurve; s++) {
          const t = s / samplesPerCurve
          points.push([cubic(cx, x1, x2, x, t), cubic(cy, y1, y2, y, t)])
        }
        pcx2 = x2; pcy2 = y2; cx = x; cy = y; prev = 'C'
      } else if (low === 's') {
        const x1 = prev === 'C' || prev === 'S' ? 2 * cx - pcx2 : cx
        const y1 = prev === 'C' || prev === 'S' ? 2 * cy - pcy2 : cy
        const [x2, y2] = P(a[0], a[1]); const [x, y] = P(a[2], a[3])
        for (let s = 1; s <= samplesPerCurve; s++) {
          const t = s / samplesPerCurve
          points.push([cubic(cx, x1, x2, x, t), cubic(cy, y1, y2, y, t)])
        }
        pcx2 = x2; pcy2 = y2; cx = x; cy = y; prev = 'S'
      } else if (low === 'q') {
        const [qx, qy] = P(a[0], a[1]); const [x, y] = P(a[2], a[3])
        const x1 = cx + (2 / 3) * (qx - cx), y1 = cy + (2 / 3) * (qy - cy)
        const x2 = x + (2 / 3) * (qx - x), y2 = y + (2 / 3) * (qy - y)
        for (let s = 1; s <= samplesPerCurve; s++) {
          const t = s / samplesPerCurve
          points.push([cubic(cx, x1, x2, x, t), cubic(cy, y1, y2, y, t)])
        }
        pqx1 = qx; pqy1 = qy; cx = x; cy = y; prev = 'Q'
      } else if (low === 't') {
        const qx = prev === 'Q' || prev === 'T' ? 2 * cx - pqx1 : cx
        const qy = prev === 'Q' || prev === 'T' ? 2 * cy - pqy1 : cy
        const [x, y] = P(a[0], a[1])
        const x1 = cx + (2 / 3) * (qx - cx), y1 = cy + (2 / 3) * (qy - cy)
        const x2 = x + (2 / 3) * (qx - x), y2 = y + (2 / 3) * (qy - y)
        for (let s = 1; s <= samplesPerCurve; s++) {
          const t = s / samplesPerCurve
          points.push([cubic(cx, x1, x2, x, t), cubic(cy, y1, y2, y, t)])
        }
        pqx1 = qx; pqy1 = qy; cx = x; cy = y; prev = 'T'
      } else if (low === 'a') {
        const x = rel ? cx + a[5] : a[5]
        const y = rel ? cy + a[6] : a[6]
        for (const c of refArcToCubic(cx, cy, a[0], a[1], a[2], a[3] !== 0, a[4] !== 0, x, y)) {
          for (let s = 1; s <= samplesPerCurve; s++) {
            const t = s / samplesPerCurve
            points.push([cubic(cx, c[0], c[2], c[4], t), cubic(cy, c[1], c[3], c[5], t)])
          }
          cx = c[4]; cy = c[5]
        }
        cx = x; cy = y; prev = 'A'
      }
      first = false
    } while (more())
  }
  return { points, subpaths }
}

/* ------------------------------------------------------------------ *
 * Confronto
 * ------------------------------------------------------------------ */

/** Distanza massima fra due insiemi di punti campionati (direzionale). */
function maxDeviation(a, b) {
  let worst = 0, worstPair = null
  for (const p of a) {
    let best = Infinity
    for (const q of b) {
      const dd = (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2
      if (dd < best) best = dd
    }
    const dist = Math.sqrt(best)
    if (dist > worst) { worst = dist; worstPair = p }
  }
  return { worst, worstPair }
}

const cases = [
  { name: 'M/L/Z assoluti', d: 'M10 10 L90 10 L90 90 Z' },
  { name: 'm/l/z relativi', d: 'm10 10l80 0 0 80z' },
  { name: 'M multi-coppia + z', d: 'm10 10 5 0 5 5z' },
  { name: 'piu sottopath dopo Z', d: 'M0 0h10v10h-10zM20 20h10v10h-10z' },
  { name: 'cubiche relative e ripetute', d: 'm10 20c3-4 6-8 12-8 1 2 3 4 5 6' },
  { name: 'smooth S', d: 'M0 0c1 1 2 2 3 3s4 4 5 5s2 2 3 3' },
  { name: 'quadratiche Q e T', d: 'M0 0q5 5 10 0t10 0t10 0' },
  { name: 'archi A', d: 'M0 0A10 10 0 0 1 20 20A5 8 30 1 0 0 40z' },
  { name: 'H e V', d: 'M10 10H90V90H10z' },
  { name: 'decimali negativi', d: 'M-7.2-7.2L93.29-7.2L93.29 67.2z' },
  { name: 'notazione esponenziale input', d: 'M1e2 1e2L2e2 1e2' },
]

console.log('=== 1. Parita\' geometrica (tolleranza 0.02 unita\') ===\n')
let failures = 0
for (const c of cases) {
  const { d } = canonicalizePathData(c.d, { precision: 2 })
  let ref, got, subRef, subGot
  try {
    ref = samplePath(c.d)
    got = samplePath(d)
    subRef = ref.subpaths
    subGot = got.subpaths
  } catch (e) {
    console.log(`FAIL  ${c.name}: campionamento fallito: ${e.message}`)
    failures++
    continue
  }
  const dev = maxDeviation(got.points, ref.points)
  const ok = dev.worst < 0.02 && subGot === subRef
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${c.name}`)
  if (!ok) {
    console.log(`      deviazione max = ${dev.worst.toFixed(4)}  (sottopath: ${subGot} vs ${subRef})`)
    console.log(`      punto peggiore = ${JSON.stringify(dev.worstPair && dev.worstPair.map(v => +v.toFixed(2)))}`)
    console.log(`      input    : ${c.d}`)
    console.log(`      prodotto : ${d}`)
  }
}

console.log('\n=== 2. Garanzie sul formato ===\n')
const formatChecks = [
  {
    name: 'nessun comando relativo',
    run: () => !/[mlhvcsqtaz]/.test(canonicalizePathData('m10 10c1 2 3 4 5 6z', {}).d),
  },
  {
    name: 'solo comandi M/L/C/Z',
    run: () => !canonicalizePathData('M0 0q5 5 10 0A3 3 0 0 1 20 20H30V40S1 1 2 2z', {}).d.replace(/[MLCZ0-9. \-]/g, ''),
  },
  {
    name: 'nessuna notazione esponenziale',
    run: () => !/e/i.test(canonicalizePathData('M1e-7 0L1e5 3', {}).d),
  },
  {
    name: 'un solo comando per lettera (nessuna ripetizione implicita)',
    run: () => {
      const d = canonicalizePathData('M0 0L1 1 2 2 3 3', {}).d
      return (d.match(/L/g) || []).length === 3
    },
  },
  {
    name: 'inizia sempre con M',
    run: () => canonicalizePathData('M10 10L20 20zM30 30L40 40z', {}).d.startsWith('M'),
  },
  {
    name: 'sottopath multipli preservati (M dopo Z)',
    run: () => {
      const d = canonicalizePathData('M0 0L10 0L10 10zM20 20L30 20L30 30z', {}).d
      return (d.match(/M/g) || []).length === 2
    },
  },
  {
    name: 'input relativo multi-sottopath preservato',
    run: () => {
      const d = canonicalizePathData('m0 0l10 0 0 10zm10 10l10 0 0 10z', {}).d
      return (d.match(/M/g) || []).length === 2
    },
  },
]
for (const f of formatChecks) {
  let ok = false
  try { ok = f.run() } catch (e) { ok = false }
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${f.name}`)
}

console.log('\n=== 3. Path reali dai font del progetto ===\n')
const fs = require('fs')
const opentype = require(path.join(ROOT, 'node_modules', 'opentype.js'))
const fontsDir = path.join(ROOT, 'public', 'fonts')
const fontFiles = fs.readdirSync(fontsDir).filter((f) => /\.(ttf|otf)$/i.test(f))
const text = 'ABCGORSg049'

for (const ff of fontFiles) {
  const buf = fs.readFileSync(path.join(fontsDir, ff))
  const font = opentype.parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength))
  // Path "canonico" completo generato glifo per glifo
  let d = ''
  let x = 0
  for (const ch of text) {
    const g = font.charToGlyph(ch)
    d += g.getPath(x, 48, 48).toPathData(4)
    x += (g.advanceWidth || font.unitsPerEm * 0.6) * (48 / font.unitsPerEm)
  }
  const { d: canon } = canonicalizePathData(d, { precision: 2 })
  const ref = samplePath(d)
  const got = samplePath(canon)
  const dev = maxDeviation(got.points, ref.points)
  const cmdOk = !/[^MLCZ0-9. \-]/.test(canon)
  const ok = dev.worst < 0.05 && ref.subpaths === got.subpaths && cmdOk
  if (!ok) failures++
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${ff.padEnd(34)} dev=${dev.worst.toFixed(4).padStart(8)}  ` +
    `sottopath ${got.subpaths}/${ref.subpaths}  comandi=${[...new Set(canon.replace(/[^MLCZ]/g, ''))].join('')}`
  )
}


/* ------------------------------------------------------------------ *
 * 4. Verifica dei limiti stretti (tightBounds)
 * ------------------------------------------------------------------ */
console.log('\n=== 4. Bounding box stretto vs campionamento denso ===\n')
const { tightBounds } = require(path.join(ROOT, 'dev', 'build', 'pathCanon.js'))
const boundCases = [
  'M0 0C0 100 100 100 100 0',
  'M10 10C40 -50 60 150 90 10',
  'M0 0L50 0C80 0 80 40 50 40Z',
  'M0 0q30 60 60 0',
]
let bFail = 0
for (const d of boundCases) {
  const { commands } = canonicalizePathData(d, { precision: 6 })
  const b = tightBounds(commands)
  const { points } = samplePath(d, 400)
  let outX = 0, outY = 0, slack = 0
  for (const [px, py] of points) {
    // fuoriuscita = quanto la geometria reale esce dai limiti calcolati
    outX = Math.max(outX, b.x1 - px, px - b.x2)
    outY = Math.max(outY, b.y1 - py, py - b.y2)
    // margine recuperato = quanto i limiti sono piu' stretti dei punti di controllo
  }
  outX = Math.max(0, outX)
  outY = Math.max(0, outY)
  // quanto spazio vuoto resta: confronto con i punti di controllo
  const cb = commandsBoundsLocal(commands)
  slack = Math.max(cb.x2 - b.x2, cb.x1 - b.x1, cb.y2 - b.y2, cb.y1 - b.y1)
  const ok = outX < 1e-3 && outY < 1e-3
  if (!ok) bFail++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${d.padEnd(38)} fuoriuscita=(${outX.toFixed(4)},${outY.toFixed(4)})  margine recuperato=${slack.toFixed(2)}`)
}
function commandsBoundsLocal(cmds) {
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity
  for (const c of cmds) for (let k = 0; k + 1 < c.values.length; k += 2) {
    x1 = Math.min(x1, c.values[k]); y1 = Math.min(y1, c.values[k + 1])
    x2 = Math.max(x2, c.values[k]); y2 = Math.max(y2, c.values[k + 1])
  }
  return { x1, y1, x2, y2 }
}
if (bFail) { console.log(`\n${bFail} casi di bounding box falliti`) }

console.log(`\n${failures === 0 ? 'TUTTI I TEST SUPERATI' : failures + ' TEST FALLITI'}`)
process.exit(failures === 0 ? 0 : 1)
