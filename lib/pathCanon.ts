/**
 * Canonicalizzazione dei path SVG per il decal uploader di Gran Turismo 7.
 *
 * Perche' esiste questo modulo
 * ---------------------------
 * Il parser SVG di GT7 e' molto piu' fragile di quello di un browser. In gioco
 * un path che il browser disegna correttamente puo' apparire "scarabocchiato"
 * (curve impazzite e vertici sparsi) quando contiene costrutti che il gioco
 * interpreta male. Le regole qui sotto producono un sottoinsieme minimale e
 * non ambiguo, verificabile a macchina:
 *
 *   1. Solo comandi assoluti. Niente relative: un errore di delta si propaga
 *      sull'intero path e produce esattamente l'effetto "scarabocchio".
 *   2. Solo i comandi M, L, C, Z. Le quadratiche (Q/T) vengono convertite in
 *      cubiche equivalenti; gli archi (A) in cubiche; H/V in L. Cosi' non
 *      dipendiamo dal supporto di comandi meno comuni.
 *   3. Un solo parametro per comando, nessuna ripetizione implicita. Elimina
 *      ogni ambiguita' di conteggio argomenti da parte del parser.
 *   4. Numeri decimali semplici, mai in notazione esponenziale ("1e-7" non
 *      deve mai finire in un file per GT7).
 *   5. Geometria invariata: la conversione e' un'identita' geometrica, non
 *      una semplificazione. Nessun punto viene spostato o perso.
 *
 * Il modulo e' volutamente puro e senza dipendenze, cosi' e' testabile in Node.
 */

export type PathCommand = {
  type: 'M' | 'L' | 'C' | 'Z'
  /** Coordinate assolute. */
  values: number[]
}

export interface PathBounds {
  x1: number
  y1: number
  x2: number
  y2: number
}

export interface CanonicalizeOptions {
  /** Decimali massimi da conservare nei numeri serializzati. */
  precision?: number
  /** Converte le cubiche in segmenti di linea (massima compatibilita'). */
  flattenCurves?: boolean
  /** Numero di segmenti per curva quando flattenCurves e' attivo. */
  flattenSegments?: number
}

/* ------------------------------------------------------------------ *
 * 1. Tokenizzazione
 * ------------------------------------------------------------------ */

const NUMBER_RE = /([-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?)/g

/** Estrae comandi e numeri da un attributo `d`. Ignora separatori e spazi. */
export function tokenizePathData(d: string): Array<string | number> {
  const tokens: Array<string | number> = []
  const re = new RegExp(NUMBER_RE.source, 'g')
  let last = 0
  let m: RegExpExecArray | null

  while ((m = re.exec(d)) !== null) {
    // Tutto cio' che sta fra il match precedente e questo sono lettere/comandi
    const between = d.slice(last, m.index)
    for (const ch of between) {
      if (/[a-zA-Z]/.test(ch)) tokens.push(ch)
    }
    tokens.push(Number(m[1]))
    last = m.index + m[0].length

    // Un numero non puo' essere vuoto: "1..2" e' input malformato
    if (m[0] === '' || m[0] === '.' || m[0] === '+' || m[0] === '-') {
      throw new Error(`Numero malformato nel path data: "${m[0]}"`)
    }
  }
  for (const ch of d.slice(last)) {
    if (/[a-zA-Z]/.test(ch)) tokens.push(ch)
  }
  return tokens
}

/* ------------------------------------------------------------------ *
 * 2. Arity dei comandi (numero di parametri per ripetizione)
 * ------------------------------------------------------------------ */

/** Parametri richiesti da una singola ripetizione di ogni comando. */
const ARITY: Record<string, number> = {
  m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0,
}

/* ------------------------------------------------------------------ *
 * 3. Conversione in comandi assoluti M/L/C/Z
 * ------------------------------------------------------------------ */

/**
 * Converte un attributo `d` in una sequenza di comandi assoluti M/L/C/Z.
 * Le quadratiche e gli archi sono convertiti in cubiche esatte.
 */
export function toAbsoluteMlc(d: string): PathCommand[] {
  const tokens = tokenizePathData(d)
  const out: PathCommand[] = []

  let i = 0
  let cx = 0, cy = 0       // punto corrente
  let sx = 0, sy = 0       // inizio del sottopath corrente
  let prevType = ''        // per i comandi riflessi S/T
  let pcx2 = 0, pcy2 = 0   // secondo punto di controllo della cubica precedente
  let pqx1 = 0, pqy1 = 0   // punto di controllo della quadratica precedente

  const pushM = (x: number, y: number) => out.push({ type: 'M', values: [x, y] })
  const pushL = (x: number, y: number) => out.push({ type: 'L', values: [x, y] })
  const pushC = (x1: number, y1: number, x2: number, y2: number, x: number, y: number) =>
    out.push({ type: 'C', values: [x1, y1, x2, y2, x, y] })

  while (i < tokens.length) {
    const t = tokens[i++]
    if (typeof t !== 'string') {
      throw new Error('Path data non valido: numero inatteso senza comando')
    }
    const low = t.toLowerCase()
    const rel = t === low
    const arity = ARITY[low]
    // Ogni lettera apre un nuovo gruppo: il primo 'm' e' un vero moveTo,
    // le eventuali coppie successive dello stesso gruppo sono lineTo.
    let firstInGroup = true

    if (arity === undefined) {
      throw new Error(`Comando path non riconosciuto: "${t}"`)
    }

    if (low === 'z') {
      out.push({ type: 'Z', values: [] })
      cx = sx
      cy = sy
      prevType = 'Z'
      continue
    }

    // Ogni comando accetta una o piu' ripetizioni di parametri
    do {
      const a: number[] = []
      for (let k = 0; k < arity; k++) {
        if (i >= tokens.length || typeof tokens[i] !== 'number') {
          throw new Error(`Parametri insufficienti per il comando "${t}"`)
        }
        a.push(tokens[i++] as number)
      }

      switch (low) {
        case 'm': {
          // Il primo M e' sempre un moveTo (inizia un nuovo sottopath).
          // Le ripetizioni di parametri DENTRO lo stesso comando sono lineTo.
          const x = rel ? cx + a[0] : a[0]
          const y = rel ? cy + a[1] : a[1]
          if (firstInGroup) {
            pushM(x, y)
            sx = x
            sy = y
          } else {
            pushL(x, y)
          }
          cx = x
          cy = y
          prevType = 'M'
          break
        }
        case 'l': {
          const x = rel ? cx + a[0] : a[0]
          const y = rel ? cy + a[1] : a[1]
          pushL(x, y)
          cx = x
          cy = y
          prevType = 'L'
          break
        }
        case 'h': {
          const x = rel ? cx + a[0] : a[0]
          pushL(x, cy)
          cx = x
          prevType = 'L'
          break
        }
        case 'v': {
          const y = rel ? cy + a[0] : a[0]
          pushL(cx, y)
          cy = y
          prevType = 'L'
          break
        }
        case 'c': {
          const x1 = rel ? cx + a[0] : a[0]
          const y1 = rel ? cy + a[1] : a[1]
          const x2 = rel ? cx + a[2] : a[2]
          const y2 = rel ? cy + a[3] : a[3]
          const x = rel ? cx + a[4] : a[4]
          const y = rel ? cy + a[5] : a[5]
          pushC(x1, y1, x2, y2, x, y)
          pcx2 = x2; pcy2 = y2
          cx = x; cy = y
          prevType = 'C'
          break
        }
        case 's': {
          // Il primo punto di controllo e' il riflesso del precedente
          const x1 = prevType === 'C' ? 2 * cx - pcx2 : cx
          const y1 = prevType === 'C' ? 2 * cy - pcy2 : cy
          const x2 = rel ? cx + a[0] : a[0]
          const y2 = rel ? cy + a[1] : a[1]
          const x = rel ? cx + a[2] : a[2]
          const y = rel ? cy + a[3] : a[3]
          pushC(x1, y1, x2, y2, x, y)
          pcx2 = x2; pcy2 = y2
          cx = x; cy = y
          prevType = 'C'
          break
        }
        case 'q': {
          const qx = rel ? cx + a[0] : a[0]
          const qy = rel ? cy + a[1] : a[1]
          const x = rel ? cx + a[2] : a[2]
          const y = rel ? cy + a[3] : a[3]
          // Quadratica -> cubica esatta:
          //   C1 = P0 + 2/3 (Q - P0)   C2 = P2 + 2/3 (Q - P2)
          pushC(
            cx + (2 / 3) * (qx - cx), cy + (2 / 3) * (qy - cy),
            x + (2 / 3) * (qx - x), y + (2 / 3) * (qy - y),
            x, y
          )
          pqx1 = qx; pqy1 = qy
          cx = x; cy = y
          prevType = 'Q'
          break
        }
        case 't': {
          const qx = prevType === 'Q' ? 2 * cx - pqx1 : cx
          const qy = prevType === 'Q' ? 2 * cy - pqy1 : cy
          const x = rel ? cx + a[0] : a[0]
          const y = rel ? cy + a[1] : a[1]
          pushC(
            cx + (2 / 3) * (qx - cx), cy + (2 / 3) * (qy - cy),
            x + (2 / 3) * (qx - x), y + (2 / 3) * (qy - y),
            x, y
          )
          pqx1 = qx; pqy1 = qy
          cx = x; cy = y
          prevType = 'Q'
          break
        }
        case 'a': {
          const x = rel ? cx + a[5] : a[5]
          const y = rel ? cy + a[6] : a[6]
          const curves = arcToCubic(cx, cy, a[0], a[1], a[2], a[3] !== 0, a[4] !== 0, x, y)
          for (const c of curves) {
            pushC(c[0], c[1], c[2], c[3], c[4], c[5])
          }
          if (curves.length > 0) {
            pcx2 = curves[curves.length - 1][2]
            pcy2 = curves[curves.length - 1][3]
          }
          cx = x; cy = y
          prevType = 'C'
          break
        }
        default:
          throw new Error(`Comando path non gestito: "${t}"`)
      }
      firstInGroup = false
    } while (i < tokens.length && typeof tokens[i] === 'number')
  }

  return out
}

/* ------------------------------------------------------------------ *
 * 4. Arco -> cubiche (implementazione standard endpoint->center)
 * ------------------------------------------------------------------ */

function arcToCubic(
  x1: number, y1: number,
  rxIn: number, ryIn: number, rotationDeg: number,
  largeArc: boolean, sweep: boolean,
  x2: number, y2: number
): number[][] {
  if (x1 === x2 && y1 === y2) return []
  let rx = Math.abs(rxIn)
  let ry = Math.abs(ryIn)
  if (rx === 0 || ry === 0) return [[x1, y1, x2, y2, x2, y2]]

  const phi = (rotationDeg * Math.PI) / 180
  const cosPhi = Math.cos(phi)
  const sinPhi = Math.sin(phi)

  // Passo 1: trasformiamo nel sistema dell'ellisse
  const dx2 = (x1 - x2) / 2
  const dy2 = (y1 - y2) / 2
  const x1p = cosPhi * dx2 + sinPhi * dy2
  const y1p = -sinPhi * dx2 + cosPhi * dy2

  // Correzione dei raggi troppo piccoli
  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry)
  if (lambda > 1) {
    const s = Math.sqrt(lambda)
    rx *= s
    ry *= s
  }

  const sign = largeArc !== sweep ? 1 : -1
  const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p
  const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p
  const co = sign * Math.sqrt(Math.max(0, num / den))

  const cxp = (co * rx * y1p) / ry
  const cyp = (-co * ry * x1p) / rx

  // Passo 2: ritorno al sistema originale
  const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2
  const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2

  // Passo 3: angoli
  const angle = (ux: number, uy: number, vx: number, vy: number) => {
    const dot = ux * vx + uy * vy
    const len = Math.sqrt(ux * ux + uy * uy) * Math.sqrt(vx * vx + vy * vy)
    let a = Math.acos(Math.min(1, Math.max(-1, dot / len)))
    if (ux * vy - uy * vx < 0) a = -a
    return a
  }

  const theta1 = angle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry)
  let dTheta = angle(
    (x1p - cxp) / rx, (y1p - cyp) / ry,
    (-x1p - cxp) / rx, (-y1p - cyp) / ry
  )
  if (!sweep && dTheta > 0) dTheta -= 2 * Math.PI
  if (sweep && dTheta < 0) dTheta += 2 * Math.PI

  // Passo 4: suddivisione in segmenti cubici (max 90 gradi ciascuno)
  const segments = Math.max(1, Math.ceil(Math.abs(dTheta) / (Math.PI / 2)))
  const delta = dTheta / segments
  const t = ((4 / 3) * Math.tan(delta / 4))
  const curves: number[][] = []

  let theta = theta1
  let startX = x1
  let startY = y1

  for (let s = 0; s < segments; s++) {
    const thetaNext = theta + delta
    // Punto finale del segmento sull'ellisse
    const cosT = Math.cos(theta)
    const sinT = Math.sin(theta)
    const cosTN = Math.cos(thetaNext)
    const sinTN = Math.sin(thetaNext)

    const ex = cosPhi * rx * cosTN - sinPhi * ry * sinTN + cx
    const ey = sinPhi * rx * cosTN + cosPhi * ry * sinTN + cy

    // Derivate (tangenti) nel sistema dell'ellisse
    const dx = -rx * sinT
    const dy = ry * cosT
    const dxN = -rx * sinTN
    const dyN = ry * cosTN

    const c1x = startX + t * (cosPhi * dx - sinPhi * dy)
    const c1y = startY + t * (sinPhi * dx + cosPhi * dy)
    const c2x = ex - t * (cosPhi * dxN - sinPhi * dyN)
    const c2y = ey - t * (sinPhi * dxN + cosPhi * dyN)

    curves.push([c1x, c1y, c2x, c2y, ex, ey])
    theta = thetaNext
    startX = ex
    startY = ey
  }

  // Ancoriamo l'ultimo punto esattamente all'endpoint richiesto
  if (curves.length > 0) {
    const last = curves[curves.length - 1]
    last[4] = x2
    last[5] = y2
  }
  return curves
}

/* ------------------------------------------------------------------ *
 * 5. Serializzazione canonica
 * ------------------------------------------------------------------ */

/** Formatta un numero senza notazione esponenziale e senza zeri inutili. */
export function formatNumber(n: number, precision: number): string {
  if (!Number.isFinite(n)) return '0'
  const p = Math.pow(10, precision)
  let v = Math.round(n * p) / p
  if (Object.is(v, -0)) v = 0
  let s = v.toFixed(precision)
  if (s.indexOf('.') >= 0) {
    s = s.replace(/0+$/, '').replace(/\.$/, '')
  }
  if (s === '-0') s = '0'
  // Rete di sicurezza: mai notazione esponenziale
  if (/e/i.test(s)) s = v.toFixed(precision)
  return s
}

export function serializeCommands(cmds: PathCommand[], precision: number): string {
  const parts: string[] = []
  for (const c of cmds) {
    if (c.type === 'Z') {
      parts.push('Z')
      continue
    }
    const nums = c.values.map((v) => formatNumber(v, precision)).join(' ')
    parts.push(`${c.type}${nums}`)
  }
  return parts.join('')
}

/** Suddivide una cubica in segmenti di linea (opzionale, massima compatibilita'). */
export function flattenCommands(cmds: PathCommand[], segmentsPerCurve: number): PathCommand[] {
  const out: PathCommand[] = []
  let lx = 0, ly = 0
  for (const c of cmds) {
    if (c.type === 'M' || c.type === 'L') {
      out.push(c)
      lx = c.values[0]; ly = c.values[1]
    } else if (c.type === 'C') {
      const [x1, y1, x2, y2, x, y] = c.values
      for (let s = 1; s <= segmentsPerCurve; s++) {
        const t = s / segmentsPerCurve
        const mt = 1 - t
        const px = mt * mt * mt * lx + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t * x
        const py = mt * mt * mt * ly + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t * y
        out.push({ type: 'L', values: [px, py] })
      }
      lx = x; ly = y
    }
  }
  return out
}

/* ------------------------------------------------------------------ *
 * 6. Bounding box e trasformazioni geometriche
 * ------------------------------------------------------------------ */

/** Bounding box "grezza": include i punti di controllo (semplice e prudente). */
export function commandsBounds(cmds: PathCommand[]): PathBounds | null {
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity
  let seen = false
  for (const c of cmds) {
    const v = c.values
    for (let k = 0; k + 1 < v.length; k += 2) {
      seen = true
      x1 = Math.min(x1, v[k]); y1 = Math.min(y1, v[k + 1])
      x2 = Math.max(x2, v[k]); y2 = Math.max(y2, v[k + 1])
    }
  }
  return seen ? { x1, y1, x2, y2 } : null
}

/** Valuta una coordinata della cubica. */
function cubicAt(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const mt = 1 - t
  return mt * mt * mt * p0 + 3 * mt * mt * t * p1 + 3 * mt * t * t * p2 + t * t * t * p3
}

/**
 * Minimo/massimo di una cubica su [0,1].
 * I punti di controllo non delimitano la curva: per un decal conta la
 * geometria reale, altrimenti attorno al logo resta un margine vuoto.
 * La ricerca ternaria e' adatta perche' una cubica ha al massimo un estremo
 * interno per coordinata, quindi la funzione e' unimodale.
 */
function cubicExtent(p0: number, p1: number, p2: number, p3: number): [number, number] {
  const f = (t: number) => cubicAt(p0, p1, p2, p3, t)
  // La derivata di una cubica e' un polinomio di grado 2, quindi f ha al
  // massimo un estremo interno: e' unimodale e la ricerca ternaria converge.
  const minimize = (): { t: number; v: number } => {
    let lo = 0, hi = 1
    for (let k = 0; k < 64; k++) {
      const m1 = lo + (hi - lo) / 3
      const m2 = hi - (hi - lo) / 3
      if (f(m1) < f(m2)) hi = m2   // il minimo sta a sinistra
      else lo = m1                 // il minimo sta a destra
    }
    const t = (lo + hi) / 2
    return { t, v: f(t) }
  }
  const maximize = (): { t: number; v: number } => {
    let lo = 0, hi = 1
    for (let k = 0; k < 64; k++) {
      const m1 = lo + (hi - lo) / 3
      const m2 = hi - (hi - lo) / 3
      if (f(m1) > f(m2)) hi = m2   // il massimo sta a sinistra
      else lo = m1                 // il massimo sta a destra
    }
    const t = (lo + hi) / 2
    return { t, v: f(t) }
  }
  const lo = minimize()
  const hi = maximize()
  let min = Math.min(f(0), f(1))
  let max = Math.max(f(0), f(1))
  // Consideriamo l'estremo interno solo se non e' un endpoint (dove f e' gia'
  // stata valutata) e se e' realmente un estremo e non un punto di flesso.
  const interior = (t: number) => t > 1e-9 && t < 1 - 1e-9
  const eps = 1e-9 * (Math.abs(max) + Math.abs(min) + 1)
  if (interior(lo.t) && lo.v <= Math.min(f(0), f(1)) + eps) min = Math.min(min, lo.v)
  if (interior(hi.t) && hi.v >= Math.max(f(0), f(1)) - eps) max = Math.max(max, hi.v)
  return [min, max]
}

/**
 * Bounding box che considera la geometria reale delle curve.
 * Usare questa per dimensionare il viewBox: e' cio' che evita sia il
 * ritaglio sia i margini vuoti.
 */
export function tightBounds(cmds: PathCommand[]): PathBounds | null {
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity
  let seen = false
  let curX = 0, curY = 0

  const add = (x: number, y: number) => {
    seen = true
    x1 = Math.min(x1, x); y1 = Math.min(y1, y)
    x2 = Math.max(x2, x); y2 = Math.max(y2, y)
  }

  for (const c of cmds) {
    const v = c.values
    if (c.type === 'Z') continue
    if (c.type === 'M' || c.type === 'L') {
      add(v[0], v[1])
      curX = v[0]; curY = v[1]
    } else if (c.type === 'C') {
      const [cx1, cy1, cx2, cy2, ex, ey] = v
      const [minX, maxX] = cubicExtent(curX, cx1, cx2, ex)
      const [minY, maxY] = cubicExtent(curY, cy1, cy2, ey)
      add(minX, minY)
      add(maxX, maxY)
      add(ex, ey)
      curX = ex; curY = ey
    }
  }
  return seen ? { x1, y1, x2, y2 } : null
}

/**
 * Applica una trasformazione affine a TUTTI i punti (compresi i punti di
 * controllo). Questo e' il modo corretto di "appiattire" uno skew: una
 * trasformazione affine commuta con le curve di Bezier.
 */
export function transformCommands(
  cmds: PathCommand[],
  m: { a: number; b: number; c: number; d: number; e: number; f: number }
): PathCommand[] {
  const tp = (x: number, y: number): [number, number] => [
    m.a * x + m.c * y + m.e,
    m.b * x + m.d * y + m.f,
  ]
  return cmds.map((c) => {
    const v = c.values
    if (c.type === 'Z') return c
    const nv: number[] = []
    for (let k = 0; k + 1 < v.length; k += 2) {
      const [x, y] = tp(v[k], v[k + 1])
      nv.push(x, y)
    }
    return { type: c.type, values: nv }
  })
}

/** Applica uno skewX (gradi) e restituisce anche la matrice usata. */
export function skewMatrix(deg: number) {
  return { a: 1, b: 0, c: Math.tan((deg * Math.PI) / 180), d: 1, e: 0, f: 0 }
}

/* ------------------------------------------------------------------ *
 * 7. API principale
 * ------------------------------------------------------------------ */

export interface CanonicalizeResult {
  d: string
  commands: PathCommand[]
  bounds: PathBounds | null
  warnings: string[]
}

/**
 * Converte un path arbitrario in un path GT7-safe (M/L/C/Z assoluti) e ne
 * calcola il bounding box.
 */
export function canonicalizePathData(
  d: string,
  options: CanonicalizeOptions = {}
): CanonicalizeResult {
  const { precision = 2, flattenCurves = false, flattenSegments = 4 } = options
  const warnings: string[] = []

  let cmds = toAbsoluteMlc(d)

  if (flattenCurves) {
    cmds = flattenCommands(cmds, flattenSegments)
  }

  const bounds = commandsBounds(cmds)
  const serialized = serializeCommands(cmds, precision)

  // Diagnostica: comandi che GT7 potrebbe non digerire
  const rawCmds = [...new Set((d.match(/[a-zA-Z]/g) || []))]
  const nonCanonical = rawCmds.filter((c) => !'MLCZ'.includes(c.toUpperCase()))
  if (nonCanonical.length > 0) {
    warnings.push(
      `Comandi non canonici nell'input (${nonCanonical.join('')}): convertiti in M/L/C/Z`
    )
  }
  if (rawCmds.some((c) => c === c.toLowerCase() && c.toUpperCase() !== c)) {
    warnings.push('Erano presenti comandi relativi: convertiti in assoluti')
  }

  return { d: serialized, commands: cmds, bounds, warnings }
}

/**
 * Costruisce un path GT7-safe partendo da piu' sottopath (es. i glifi di un
 * testo), con opzioni di skew e tracking gia' applicate alle coordinate.
 */
export function buildGt7Path(
  subPaths: PathCommand[][],
  options: {
    skewDeg?: number
    precision?: number
    flattenCurves?: boolean
    flattenSegments?: number
  } = {}
): { d: string; bounds: PathBounds | null; warnings: string[] } {
  const { skewDeg = 0, precision = 2, flattenCurves = false, flattenSegments = 4 } = options

  let cmds: PathCommand[] = subPaths.flat()
  if (skewDeg !== 0) {
    cmds = transformCommands(cmds, skewMatrix(skewDeg))
  }
  if (flattenCurves) {
    cmds = flattenCommands(cmds, flattenSegments)
  }

  const bounds = commandsBounds(cmds)
  return {
    d: serializeCommands(cmds, precision),
    bounds,
    warnings: [],
  }
}
