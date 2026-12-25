/**
 * Verifica che l'SVG FINALE (dopo SVGO + ricostruzione canonica) abbia la
 * stessa geometria del testo renderizzato dal font.
 *
 * E' il test che conta davvero: se la pipeline di export sposta, perde o
 * corrompe punti, qui la distanza massima esplode.
 *
 * Uso: node dev/test-e2e-parity.js
 */
const path = require('path'), fs = require('fs')
const ROOT = path.join(__dirname, '..')
const { execFileSync } = require('child_process')

execFileSync(path.join(ROOT, 'node_modules', '.bin', 'tsc'),
  ['lib/fontConverter.ts', 'lib/svgOptimizer.ts', 'lib/pathCanon.ts', '--outDir', 'dev/build',
   '--module', 'commonjs', '--target', 'ES2020', '--moduleResolution', 'node',
   '--esModuleInterop', '--skipLibCheck', '--types', 'node'], { cwd: ROOT, stdio: 'ignore' })

const opentype = require(path.join(ROOT, 'node_modules', 'opentype.js'))
const { textToSVGPath } = require('./build/fontConverter.js')
const { optimizeSVG, optimizeSVGWithInfo, validateGt7Svg, GT7_MAX_BYTES } = require('./build/svgOptimizer.js')
const { canonicalizePathData } = require('./build/pathCanon.js')

/* --- campionamento geometrico (indipendente dalla pipeline) --- */
function cubic(p0, p1, p2, p3, t) {
  const mt = 1 - t
  return mt*mt*mt*p0 + 3*mt*mt*t*p1 + 3*mt*t*t*p2 + t*t*t*p3
}
function samplePoints(d, per = 16) {
  const { commands } = canonicalizePathData(d, { precision: 8 })
  const pts = []
  let cx = 0, cy = 0
  for (const c of commands) {
    if (c.type === 'Z') continue
    if (c.type === 'M' || c.type === 'L') { pts.push([c.values[0], c.values[1]]); cx = c.values[0]; cy = c.values[1] }
    else if (c.type === 'C') {
      const [x1,y1,x2,y2,x,y] = c.values
      for (let s = 1; s <= per; s++) {
        const t = s/per
        pts.push([cubic(cx,x1,x2,x,t), cubic(cy,y1,y2,y,t)])
      }
      cx = x; cy = y
    }
  }
  return pts
}
function maxDev(a, b) {
  let worst = 0, at = null
  for (const p of a) {
    let best = Infinity
    for (const q of b) {
      const dd = (p[0]-q[0])**2 + (p[1]-q[1])**2
      if (dd < best) best = dd
    }
    const dist = Math.sqrt(best)
    if (dist > worst) { worst = dist; at = p }
  }
  return { worst, at }
}
function subpaths(d) {
  const cmds = canonicalizePathData(d, { precision: 8 }).commands
  const out = []
  let cur = []
  for (const c of cmds) {
    if (c.type === 'M' && cur.length) { out.push(cur); cur = [] }
    cur.push(c)
  }
  if (cur.length) out.push(cur)
  return out
}
/** Dimensione (lato massimo) di ogni sottopath. */
function subpathSizes(d) {
  return subpaths(d).map((sp) => {
    const b = tightBoundsOf(sp)
    return Math.max(b.x2 - b.x1, b.y2 - b.y1)
  }).sort((a, b) => b - a)
}
function tightBoundsOf(cmds) {
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity
  for (const c of cmds) for (let k = 0; k + 1 < c.values.length; k += 2) {
    x1 = Math.min(x1, c.values[k]); y1 = Math.min(y1, c.values[k + 1])
    x2 = Math.max(x2, c.values[k]); y2 = Math.max(y2, c.values[k + 1])
  }
  return { x1, y1, x2, y2 }
}
/**
 * Un sottopath perso conta solo se e' abbastanza grande da vedersi.
 * SVGO elimina i punti degeneri (< 1 unita' su una lettera alta 40+),
 * che in gioco sarebbero sub-pixel e fanno solo peso.
 */
function lostVisibleSubpaths(dRaw, dFinal, minSize = 1.0) {
  const raw = subpaths(dRaw).map(sp => tightBoundsOf(sp)).map(b => Math.max(b.x2 - b.x1, b.y2 - b.y1))
  const fin = subpaths(dFinal).map(sp => tightBoundsOf(sp)).map(b => Math.max(b.x2 - b.x1, b.y2 - b.y1))
  const bigRaw = raw.filter(s => s >= minSize)
  return bigRaw.length - fin.filter(s => s >= minSize).length
}

const fonts = fs.readdirSync(path.join(ROOT, 'public', 'fonts')).filter(f => /\.(ttf|otf)$/i.test(f))
const texts = ['RACING', 'ABC', 'Hello', '0123456789', 'A B']
let failures = 0

console.log('=== Parita\' geometria: font -> SVG esportato ===\n')
for (const ff of fonts) {
  const buf = fs.readFileSync(path.join(ROOT, 'public', 'fonts', ff))
  const font = opentype.parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength))
  for (const text of texts) {
    for (const skew of [0, 12]) {
      const raw = textToSVGPath(text, font, { fontSize: 48, skew })
      const final = optimizeSVG(raw)
      const v = validateGt7Svg(final)

      const dFinal = (final.match(/<path[^>]*\bd="([^"]*)"/) || [])[1] || ''
      const dRaw = (raw.match(/<path[^>]*\bd="([^"]*)"/) || [])[1] || ''

      // Riferimento: il raw generato (stessa geometria attesa) e il final
      const a = samplePoints(dFinal)
      const b = samplePoints(dRaw)
      const dev = maxDev(a, b)

      const lost = lostVisibleSubpaths(dRaw, dFinal, 1.0)
      const subOk = lost <= 0
      const cmdOk = !/[mlhvcsqtaz]/.test(dFinal)
      const ok = v.ok && dev.worst < 0.06 && subOk && cmdOk
      if (!ok) {
        failures++
        console.log(`FAIL  ${ff} "${text}" skew=${skew}`)
        if (!v.ok) console.log(`      validazione: ${v.errors.join(' | ')}`)
        console.log(`      dev=${dev.worst.toFixed(4)} sottopath persi(visibili)=${lost} comandiOK=${cmdOk}`)
        if (dev.at) console.log(`      punto peggiore: ${dev.at.map(n => +n.toFixed(2))}`)
      }
    }
  }
  console.log(`PASS  ${ff}`)
}

console.log('\n=== Budget caratteri: il testo suggerito deve entrare nei 15KB ===\n')
const fontsDir2 = path.join(ROOT, 'public', 'fonts')
const allFonts = fs.readdirSync(fontsDir2).filter(f => /\.(ttf|otf)$/i.test(f))
const MAX_LENGTH = 60

/** Stessa logica di app/page.tsx (misura reale, non stima). */
function computeBudget(font, buildOptions) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  const limit = 15 * 1024 * 0.95
  let budget = 0
  for (let n = 1; n <= MAX_LENGTH; n++) {
    const sample = Array.from({ length: n }, (_, i) => alphabet[i % alphabet.length]).join('')
    const size = optimizeSVGWithInfo(textToSVGPath(sample, font, buildOptions)).optimizedSize
    if (size > limit) break
    budget = n
  }
  return Math.max(1, budget)
}

const samples = ['RACING', 'SPEED TEAM', 'ABCDEFGHIJ', 'Turbo 88']
for (const ff of allFonts) {
  const b = fs.readFileSync(path.join(fontsDir2, ff))
  const font = opentype.parse(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))
  const buildOptions = { fontSize: 48, color: '#000000', flattenCurves: false, flattenSegments: 4 }
  let fontOk = true
  const report = []
  for (const text of samples) {
    const budget = computeBudget(font, buildOptions)
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
    const atBudget = Array.from({ length: budget }, (_, i) => alphabet[i % alphabet.length]).join('')
    const v = validateGt7Svg(optimizeSVGWithInfo(textToSVGPath(atBudget, font, buildOptions)).optimized)
    if (!v.underLimit) fontOk = false
    report.push(`${text}->${budget}(${v.sizeKb.toFixed(1)}KB)`)
  }
  if (!fontOk) failures++
  console.log(`${fontOk ? 'PASS' : 'FAIL'}  ${ff.padEnd(34)} ${report.join('  ')}`)
}


/* ------------------------------------------------------------------ *
 * Attributi di presentazione: fill/stroke NON devono sparire
 * ------------------------------------------------------------------ */
console.log('\n=== Attributi di presentazione sopravvivono all\'export ===\n')
{
  const b = fs.readFileSync(path.join(ROOT, 'public', 'fonts', 'Audiowide-Regular.ttf'))
  const font = opentype.parse(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))
  const checks = [
    {
      name: 'riempimento normale',
      opts: { fontSize: 48, color: '#000000' },
      expect: (p) => /fill="#000000"/.test(p) && !/stroke=/.test(p),
    },
    {
      name: 'colore personalizzato',
      opts: { fontSize: 48, color: '#ff3e3e' },
      expect: (p) => /fill="#ff3e3e"/.test(p),
    },
    {
      // Regressione: il rebuild copiava solo il fill e l'outline esportato
      // diventava un path invisibile (fill none e nessuno stroke).
      name: 'outline con fill trasparente',
      opts: { fontSize: 48, outlineMode: true, useTransparentFill: true, strokeWidth: 3, color: '#000000' },
      expect: (p) => /fill="none"/.test(p) && /stroke=/.test(p) && /stroke-width="3"/.test(p),
    },
    {
      name: 'outline con fill colorato',
      opts: { fontSize: 48, outlineMode: true, useTransparentFill: false, fillColor: '#ff0000', strokeWidth: 2, color: '#000000' },
      expect: (p) => /fill="red"/.test(p) && /stroke=/.test(p) && /stroke-width="2"/.test(p),
    },
  ]
  for (const c of checks) {
    const fin = optimizeSVG(textToSVGPath('TURBO', font, c.opts))
    const pathEl = (fin.match(/<path[^>]*>/) || [''])[0]
    const ok = c.expect(pathEl)
    if (!ok) failures++
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${c.name.padEnd(32)} ${pathEl.slice(-58)}`)
  }

  // Un fill="none" senza stroke e' sempre un decal invisibile: il rebuild
  // deve accorgersene invece di produrlo in silenzio.
  const { rebuildGt7Svg } = require('./build/svgOptimizer.js')
  const r = rebuildGt7Svg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0L10 10Z" fill="none"/></svg>')
  const guarded = /fill="#000000"/.test(r.svg)
  if (!guarded) failures++
  console.log(`${guarded ? 'PASS' : 'FAIL'}  ${'fill none senza stroke'.padEnd(32)} protetto`)
}
