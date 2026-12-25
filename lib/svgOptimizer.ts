import { optimize, type Config } from 'svgo'
import {
  canonicalizePathData,
  serializeCommands,
  tightBounds,
  transformCommands,
  type PathCommand,
} from './pathCanon'

/**
 * Ottimizzazione e "irrobustimento" dell'SVG per il decal uploader di GT7.
 *
 * Il flusso e':
 *   1. SVGO riduce il peso (rimuove metadata, commenti, attributi inutili).
 *   2. Ogni attributo `d` viene riportato in forma canonica GT7-safe:
 *      comandi assoluti M/L/C/Z, un parametro per comando, nessun esponenziale.
 *   3. L'SVG viene ricostruito in una forma minimale e prevedibile, con
 *      viewBox a origine zero e senza alcun attributo transform.
 *   4. Il risultato viene validato e gli eventuali problemi sono riportati.
 */

/* ------------------------------------------------------------------ *
 * Configurazione SVGO
 * ------------------------------------------------------------------ */

const plugins: any[] = [
  {
    name: 'preset-default',
    params: {
      overrides: {
        // La precisione va tenuta allineata con la canonicalizzazione finale.
        // Prima era impostata solo su cleanupNumericValues mentre
        // convertPathData usava il default (3): due arrotondamenti diversi
        // sullo stesso numero.
        convertPathData: {
          floatPrecision: 2,
          transformPrecision: 2,
          // Non trasformiamo le curve in archi: gli archi poi andrebbero
          // riconvertiti e GT7 non li digerisce in modo affidabile.
          makeArcs: false,
          // Le curve di ordine superiore vengono convertite in cubiche,
          // che sono il nostro formato finale.
          convertToQ: false,
        },
        cleanupNumericValues: {
          floatPrecision: 2,
        },
        // NON rimuoviamo i transform "alla cieca": se SVGO ne introducesse
        // uno, eliminarlo senza applicarlo sposterebbe la geometria.
        // Qui li applichiamo noi (vedi extractPathData), quindi SVGO non
        // deve gestirli.
        convertTransform: false,
        mergePaths: false,
      },
    },
  },
  { name: 'removeViewBox', active: false },
  {
    name: 'removeAttrs',
    params: {
      attrs: '(data-name|data-.*|id|class)',
    },
  },
]

const svgoConfig: Config = {
  multipass: true,
  plugins,
}

/* ------------------------------------------------------------------ *
 * Estrazione e ricostruzione
 * ------------------------------------------------------------------ */

interface ExtractedSvg {
  viewBox: string | null
  width: string | null
  height: string | null
  paths: Array<{ d: string; attrs: string }>
  hasForbidden: string[]
}

/** Elenca elementi/costrutti che il parser di GT7 gestisce male. */
export function findGt7Hazards(svg: string): string[] {
  const hazards: string[] = []
  const patterns: Array<[RegExp, string]> = [
    [/<text[\s>]/i, 'elemento <text> (il testo deve essere convertito in tracciati)'],
    [/<image[\s>]/i, 'elemento <image> (le immagini bitmap non sono supportate)'],
    [/<use[\s>]/i, 'elemento <use>'],
    [/<defs[\s>]/i, 'elemento <defs>'],
    [/<(linear|radial)Gradient[\s>]/i, 'gradiente'],
    [/<filter[\s>]/i, 'filtro'],
    [/<clipPath[\s>]/i, 'clipPath'],
    [/<mask[\s>]/i, 'maschera'],
    [/<style[\s>]/i, 'blocco <style> (CSS interno)'],
    [/\btransform\s*=/i, 'attributo transform (GT7 lo ignora o lo applica male)'],
    [/\bstyle\s*=/i, 'attributo style inline'],
    [/\bstroke\s*=\s*"(?!none)/i, 'stroke (GT7 renderizza il decal come riempimento pieno)'],
    [/\bmix-blend-mode|\bmix-blend|\bblend-mode/i, 'modalita\' di fusione (non ammessa)'],
    [/\bopacity\s*=\s*"(?!1")/i, 'opacita\' diversa da 1'],
    [/[eE][-+]?\d+(?=[\s"'.,)])/, 'numero in notazione esponenziale'],
  ]
  for (const [re, label] of patterns) {
    if (re.test(svg)) hazards.push(label)
  }
  // Comandi path non canonici
  const ds = [...svg.matchAll(/\sd="([^"]*)"/g)].map((m) => m[1])
  const usedCommands = new Set<string>()
  for (const d of ds) {
    for (const ch of d.replace(/[^a-zA-Z]/g, '')) usedCommands.add(ch)
  }
  const nonCanonical = [...usedCommands].filter((c) => !'MLCZ'.includes(c))
  if (nonCanonical.length > 0) {
    hazards.push(`comandi path non canonici: ${nonCanonical.join(' ')}`)
  }
  return hazards
}

/**
 * Applica gli attributi transform (se presenti) alle coordinate del path.
 * Ritorna i comandi assoluti risultanti.
 */
function commandsWithTransformsApplied(d: string, transforms: string[]): PathCommand[] {
  let cmds = canonicalizePathData(d, { precision: 6 }).commands
  for (const t of transforms) {
    const m = parseTransform(t)
    if (m) cmds = transformCommands(cmds, m)
  }
  return cmds
}

/** Parser minimale di translate/scale/matrix/rotate concatenati. */
function parseTransform(value: string): { a: number; b: number; c: number; d: number; e: number; f: number } | null {
  const ops = [...value.matchAll(/(\w+)\s*\(([^)]*)\)/g)]
  if (ops.length === 0) return null
  let acc = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }
  const mul = (m: typeof acc, n: typeof acc) => ({
    a: m.a * n.a + m.c * n.b,
    b: m.b * n.a + m.d * n.b,
    c: m.a * n.c + m.c * n.d,
    d: m.b * n.c + m.d * n.d,
    e: m.a * n.e + m.c * n.f + m.e,
    f: m.b * n.e + m.d * n.f + m.f,
  })
  for (const [, name, argsRaw] of ops) {
    const args = argsRaw.split(/[\s,]+/).filter(Boolean).map(Number)
    if (args.some((n) => !Number.isFinite(n))) return null
    let m: typeof acc
    switch (name) {
      case 'translate':
        m = { a: 1, b: 0, c: 0, d: 1, e: args[0] || 0, f: args[1] || 0 }
        break
      case 'scale':
        m = { a: args[0] ?? 1, b: 0, c: 0, d: args[1] ?? args[0] ?? 1, e: 0, f: 0 }
        break
      case 'matrix':
        m = { a: args[0], b: args[1], c: args[2], d: args[3], e: args[4], f: args[5] }
        break
      case 'rotate': {
        const rad = ((args[0] || 0) * Math.PI) / 180
        const cos = Math.cos(rad), sin = Math.sin(rad)
        const cx = args[1] || 0, cy = args[2] || 0
        m = mul(
          { a: 1, b: 0, c: 0, d: 1, e: cx, f: cy },
          mul({ a: cos, b: sin, c: -sin, d: cos, e: 0, f: 0 }, { a: 1, b: 0, c: 0, d: 1, e: -cx, f: -cy })
        )
        break
      }
      default:
        return null
    }
    acc = mul(acc, m)
  }
  return acc
}

/**
 * Ricostruisce un SVG minimale, canonico e sicuro per GT7 a partire da un SVG
 * qualsiasi. La geometria viene preservata: i transform vengono applicati
 * alle coordinate invece di essere eliminati.
 */
export function rebuildGt7Svg(svg: string, precision = 2): {
  svg: string
  warnings: string[]
  commandCount: number
} {
  const warnings = findGt7Hazards(svg)

  // Ogni <path> con il suo eventuale transform.
  // Gli attributi di presentazione vengono ereditati dal primo path, cosi'
  // `fill="none" stroke="..."` non viene perso: senza questo l'outline
  // diventava un path invisibile (fill none e nessuno stroke).
  const pathRe = /<path\b([^>]*)\/?>/gi
  let m: RegExpExecArray | null
  const groups: PathCommand[] = []
  let commandCount = 0
  let inheritableAttrs: Record<string, string> = {}

  while ((m = pathRe.exec(svg)) !== null) {
    const attrs = m[1]
    const dMatch = attrs.match(/\bd\s*=\s*"([^"]*)"/i)
    if (!dMatch) continue
    const tMatch = attrs.match(/\btransform\s*=\s*"([^"]*)"/i)
    const cmds = commandsWithTransformsApplied(
      dMatch[1],
      tMatch ? [tMatch[1]] : []
    )
    if (cmds.length === 0) continue
    groups.push(...cmds)
    commandCount += cmds.length
    // Il primo path fornisce fill/stroke/fill-rule; i successivi con gli
    // stessi attributi non cambiano nulla.
    for (const name of ['fill', 'fill-rule', 'stroke', 'stroke-width', 'stroke-linejoin']) {
      if (inheritableAttrs[name] === undefined) {
        const re = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i')
        const am = attrs.match(re)
        if (am) inheritableAttrs[name] = am[1]
      }
    }
  }

  if (groups.length === 0) {
    return { svg, warnings: [...warnings, 'nessun path trovato: SVG lasciato invariato'], commandCount: 0 }
  }

  // Fallback se il path non dichiarava nulla (es. attributi su un <g>).
  if (inheritableAttrs.fill === undefined) {
    const rootFill = svg.match(/<svg\b[^>]*\bfill\s*=\s*"([^"]*)"/i)
    const groupFill = svg.match(/<g\b[^>]*\bfill\s*=\s*"([^"]*)"/i)
    const fill = rootFill?.[1] ?? groupFill?.[1] ?? '#000000'
    inheritableAttrs.fill = fill
  }
  // fill="none" senza stroke produce un decal invisibile: e' sempre un errore.
  if (inheritableAttrs.fill === 'none' && !inheritableAttrs.stroke) {
    warnings.push(
      'fill="none" senza stroke: il decal sarebbe invisibile. Il fill viene ripristinato a nero.'
    )
    inheritableAttrs.fill = '#000000'
  }

  // viewBox: la normalizziamo sempre a origine 0 0. Un'origine negativa e'
  // legale in SVG ma e' un caso che alcuni parser limitati gestiscono male.
  let viewBoxX = 0
  let viewBoxY = 0
  let vbWidth: number | undefined
  let vbHeight: number | undefined

  const vbMatch = svg.match(/viewBox\s*=\s*"([^"]*)"/i)
  if (vbMatch) {
    const parts = vbMatch[1].split(/[\s,]+/).map(Number)
    if (parts.length === 4 && parts.every((n) => Number.isFinite(n)) && parts[2] > 0 && parts[3] > 0) {
      viewBoxX = parts[0]
      viewBoxY = parts[1]
      vbWidth = parts[2]
      vbHeight = parts[3]
    } else {
      warnings.push('viewBox non valido: ricalcolato dai limiti della geometria')
    }
  }

  if (vbWidth === undefined || vbHeight === undefined) {
    const b = tightBounds(groups)
    if (b) {
      viewBoxX = 0
      viewBoxY = 0
      vbWidth = Math.max(1, b.x2)
      vbHeight = Math.max(1, b.y2)
    } else {
      viewBoxX = 0
      viewBoxY = 0
      vbWidth = 100
      vbHeight = 100
    }
  }

  // Se l'origine non e' zero, trasliamo la geometria invece di dichiararla.
  if (viewBoxX !== 0 || viewBoxY !== 0) {
    const shifted = transformCommands(groups, {
      a: 1, b: 0, c: 0, d: 1, e: -viewBoxX, f: -viewBoxY,
    })
    groups.length = 0
    groups.push(...shifted)
  }

  const pathData = serializeCommands(groups, precision)
  const vbWidthOut = round3(vbWidth)
  const vbHeightOut = round3(vbHeight)
  const viewBox = `0 0 ${vbWidthOut} ${vbHeightOut}`

  // Attributi di presentazione in ordine stabile
  const attrOrder = ['fill', 'fill-rule', 'stroke', 'stroke-width', 'stroke-linejoin']
  const attrsOut = attrOrder
    .filter((name) => inheritableAttrs[name] !== undefined)
    .map((name) => `${name}="${inheritableAttrs[name]}"`)
    .join(' ')

  const rebuilt =
    `<svg xmlns="http://www.w3.org/2000/svg" version="1.1" width="${vbWidthOut}" height="${vbHeightOut}" viewBox="${viewBox}">` +
    `<path d="${pathData}" ${attrsOut}/>` +
    `</svg>`

  return { svg: rebuilt, warnings, commandCount }
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

/* ------------------------------------------------------------------ *
 * API pubblica
 * ------------------------------------------------------------------ */

export function optimizeSVG(svgContent: string, options: { svgo?: boolean } = {}): string {
  const useSvgo = options.svgo !== false
  let optimized = svgContent
  if (useSvgo) {
    try {
      const result = optimize(svgContent, svgoConfig)
      optimized = typeof result.data === 'string' ? result.data : svgContent
    } catch (error) {
      console.error('Errore ottimizzazione SVGO, uso il file originale:', error)
    }
  }

  try {
    // Passo finale obbligatorio: ricostruzione canonica.
    // Anche con SVGO disattivato il file deve passare di qui, perche' e'
    // questo passaggio a garantire che nulla di ambiguo arrivi a GT7.
    const { svg } = rebuildGt7Svg(optimized, 2)
    return svg
  } catch (error) {
    console.error('Errore ricostruzione canonica:', error)
    return optimized
  }
}

export function optimizeSVGWithInfo(svgContent: string, options: { svgo?: boolean } = {}) {
  const isBrowser = typeof window !== 'undefined'

  const originalSize = isBrowser
    ? new Blob([svgContent], { type: 'image/svg+xml' }).size
    : byteLength(svgContent)

  const optimized = optimizeSVG(svgContent, options)

  const optimizedSize = isBrowser
    ? new Blob([optimized], { type: 'image/svg+xml' }).size
    : byteLength(optimized)

  const reduction = originalSize - optimizedSize
  const reductionPercent = originalSize > 0 ? (reduction / originalSize) * 100 : 0

  return {
    optimized,
    originalSize,
    optimizedSize,
    reduction,
    reductionPercent,
  }
}

function byteLength(s: string): number {
  // Conteggio UTF-8 corretto anche fuori dal browser
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s).length
  return Buffer.byteLength(s, 'utf8')
}

/* ------------------------------------------------------------------ *
 * Validazione
 * ------------------------------------------------------------------ */

export interface Gt7Validation {
  ok: boolean
  sizeBytes: number
  sizeKb: number
  underLimit: boolean
  errors: string[]
  warnings: string[]
  commandVocabulary: string
  pathCount: number
}

export const GT7_MAX_BYTES = 15 * 1024

/**
 * Verifica finale: elenca in modo esplicito tutto cio' che puo' far fallire
 * o rendere male il decal in gioco.
 */
export function validateGt7Svg(svg: string): Gt7Validation {
  const errors: string[] = []
  const warnings: string[] = []
  const sizeBytes = byteLength(svg)

  const hazards = findGt7Hazards(svg)
  for (const h of hazards) errors.push(h)

  const pathMatches = [...svg.matchAll(/<path\b[^>]*\bd\s*=\s*"([^"]*)"/gi)]
  const pathCount = pathMatches.length

  const vocab = new Set<string>()
  for (const pm of pathMatches) {
    for (const ch of pm[1].replace(/[^a-zA-Z]/g, '')) vocab.add(ch)
  }
  const commandVocabulary = [...vocab].join('')

  if (pathCount === 0) errors.push('nessun elemento <path> trovato')

  if (!/xmlns\s*=\s*"http:\/\/www\.w3\.org\/2000\/svg"/i.test(svg)) {
    errors.push('namespace SVG mancante')
  }
  if (!/version\s*=\s*"1\.[01]"/i.test(svg)) {
    warnings.push('attributo version 1.0/1.1 mancante')
  }
  if (!/viewBox\s*=/i.test(svg)) {
    errors.push('viewBox mancante: il ritaglio del decal dipende dal viewBox')
  } else {
    const vb = svg.match(/viewBox\s*=\s*"([^"]*)"/i)![1].split(/[\s,]+/).map(Number)
    if (vb.length !== 4 || vb.some((n) => !Number.isFinite(n))) {
      errors.push('viewBox non valido')
    } else if (vb[0] !== 0 || vb[1] !== 0) {
      warnings.push(`viewBox con origine non nulla (${vb[0]} ${vb[1]})`)
    } else if (vb[2] <= 0 || vb[3] <= 0) {
      errors.push('viewBox con larghezza o altezza non positiva')
    }
  }

  if (sizeBytes > GT7_MAX_BYTES) {
    errors.push(
      `file troppo grande: ${(sizeBytes / 1024).toFixed(2)} KB (limite ${GT7_MAX_BYTES / 1024} KB)`
    )
  }

  return {
    ok: errors.length === 0,
    sizeBytes,
    sizeKb: sizeBytes / 1024,
    underLimit: sizeBytes <= GT7_MAX_BYTES,
    errors,
    warnings,
    commandVocabulary,
    pathCount,
  }
}
