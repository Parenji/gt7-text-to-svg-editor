import opentype, { Font, Path } from 'opentype.js'
import {
  canonicalizePathData,
  serializeCommands,
  tightBounds,
  transformCommands,
  skewMatrix,
  flattenCommands,
  type PathCommand,
} from './pathCanon'

export interface FontData {
  font: Font
  name: string
}

export interface SVGOptions {
  fontSize?: number
  color?: string
  backgroundColor?: string
  skew?: number
  tracking?: number
  textAlign?: 'left' | 'center' | 'right'
  outlineMode?: boolean
  strokeWidth?: number
  fillColor?: string
  useTransparentFill?: boolean
  /**
   * Converte ogni curva in segmenti di linea. Aumenta la dimensione del file
   * ma elimina del tutto la dipendenza dal supporto dei comandi di curva.
   * Utile come modalita' di massima compatibilita' se il gioco mostra
   * ancora artefatti.
   */
  flattenCurves?: boolean
  /** Segmenti per curva quando flattenCurves e' attivo. */
  flattenSegments?: number
  /** Decimali massimi nei numeri del path. */
  precision?: number
}

/**
 * Carica un font da un URL
 */
export async function loadFontFromURL(
  url: string,
  name: string = 'URL Font'
): Promise<FontData> {
  try {
    const response = await fetch(url)
    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`)
    }
    const buffer = await response.arrayBuffer()
    return loadFontFromBuffer(buffer, name)
  } catch (error) {
    throw new Error(`Failed to load font from URL: ${error}`)
  }
}

/**
 * Carica un font da un ArrayBuffer
 */
export async function loadFontFromBuffer(
  buffer: ArrayBuffer,
  name: string = 'Custom Font'
): Promise<FontData> {
  try {
    const font = opentype.parse(buffer)
    return { font, name }
  } catch (error) {
    throw new Error('Errore nel caricamento del font. Assicurati che il file sia valido.')
  }
}

/**
 * Converte il testo in SVG path usando opentype.js
 *
 * L'output e' volutamente "canonico" per il parser di GT7:
 *   - solo comandi assoluti M / L / C / Z
 *   - un parametro per comando (nessuna ripetizione implicita)
 *   - nessun transform, nessuna notazione esponenziale
 *   - viewBox con origine a 0 0 e coordinate positive
 */
export function textToSVGPath(
  text: string,
  font: Font,
  options: SVGOptions = {}
): string {
  const {
    fontSize = 48,
    color = '#000000',
    backgroundColor = 'transparent',
    skew = 0,
    tracking = 0,
    textAlign = 'left',
    outlineMode = false,
    strokeWidth = 2,
    fillColor = '#ff0000',
    useTransparentFill = true,
    flattenCurves = false,
    flattenSegments = 4,
    precision = 2,
  } = options

  if (!text || text.length === 0) {
    return createEmptySVG(color, backgroundColor)
  }

  // Gestione testo con più righe
  const lines = text.split('\n')
  const paths: Path[] = []
  let y = fontSize // Baseline per la prima riga

  // Calcola larghezza di ogni riga (per allineamento). Usiamo la stessa logica di avanzamento
  // usata poi per generare i path.
  const lineWidths = lines.map((line) => {
    let x = 0
    for (let i = 0; i < line.length; i++) {
      const glyph = font.charToGlyph(line[i])
      const advanceWidth = glyph.advanceWidth ? glyph.advanceWidth * (fontSize / font.unitsPerEm) : fontSize * 0.6
      x += advanceWidth + tracking
    }
    return x
  })

  const maxWidth = Math.max(0, ...lineWidths)
  const shouldAlign = lines.length > 1

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex]

    let lineOffsetX = 0
    if (shouldAlign) {
      const lw = lineWidths[lineIndex] || 0
      if (textAlign === 'center') {
        lineOffsetX = (maxWidth - lw) / 2
      } else if (textAlign === 'right') {
        lineOffsetX = maxWidth - lw
      }
    }

    let x = 0
    for (let i = 0; i < line.length; i++) {
      const char = line[i]
      const glyph = font.charToGlyph(char)

      const path = glyph.getPath(lineOffsetX + x, y, fontSize)
      paths.push(path)

      const advanceWidth = glyph.advanceWidth ? glyph.advanceWidth * (fontSize / font.unitsPerEm) : fontSize * 0.6
      x += advanceWidth + tracking
    }

    // Vai alla riga successiva (se non è l'ultima)
    if (lineIndex < lines.length - 1) {
      y += fontSize * 1.2 // Spazio tra le righe (120% della dimensione del font)
    }
  }

  // --- Costruzione del path in forma canonica -------------------------
  // Ogni glifo viene canonicalizzato separatamente e i sottopath vengono
  // concatenati come comandi, non come stringhe: cosi' non esiste alcun
  // punto in cui un separatore mancante possa far slittare i parametri.
  const allCommands: PathCommand[] = []
  for (const path of paths) {
    const raw = path.toPathData(6)
    if (!raw) continue
    for (const cmd of canonicalizePathData(raw, { precision: 6 }).commands) {
      allCommands.push(cmd)
    }
  }

  // Lo skew e' una trasformazione affine: applichiamola ai punti, cosi' il
  // file esportato non contiene alcun attributo transform (che GT7 ignora).
  // CORREZIONE: la versione precedente riscriveva i parametri assumendo che
  // ogni comando fosse una coppia x,y, corrompendo H/V e le curve.
  let commands = allCommands
  if (skew !== 0) {
    commands = transformCommands(commands, skewMatrix(skew))
  }
  if (flattenCurves) {
    commands = flattenCommands(commands, flattenSegments)
  }

  // --- viewBox: origine a 0 0, coordinate positive --------------------
  let bounds = tightBounds(commands)
  if (!bounds) {
    bounds = { x1: 0, y1: 0, x2: Math.max(maxWidth, 1), y2: Math.max(y, fontSize) }
  }

  // Margine di sicurezza per tenere conto di stroke e arrotondamenti
  const strokeAllowance = outlineMode ? strokeWidth / 2 + 1 : 0
  const padding = fontSize * 0.05 + strokeAllowance

  const viewBoxX = bounds.x1 - padding
  const viewBoxY = bounds.y1 - padding
  const width = bounds.x2 - bounds.x1 + padding * 2
  const height = bounds.y2 - bounds.y1 + padding * 2

  // Trasliamo la geometria cosi' che il viewBox parta da 0 0.
  // Un viewBox con origine negativa e' legale in SVG ma e' un caso che
  // alcuni parser limitati gestiscono male.
  const translated = transformCommands(commands, {
    a: 1, b: 0, c: 0, d: 1, e: -viewBoxX, f: -viewBoxY,
  })
  const combinedPath = serializeCommands(translated, precision)

  const vbWidth = roundTo(width, 3)
  const vbHeight = roundTo(height, 3)

  let pathAttributes = ''
  if (outlineMode) {
    if (useTransparentFill) {
      pathAttributes = `fill="none" stroke="${color}" stroke-width="${strokeWidth}"`
    } else {
      pathAttributes = `fill="${fillColor}" stroke="${color}" stroke-width="${strokeWidth}"`
    }
  } else {
    pathAttributes = `fill="${color}"`
  }

  const background = backgroundColor !== 'transparent'
    ? `<rect x="0" y="0" width="${vbWidth}" height="${vbHeight}" fill="${backgroundColor}"/>`
    : ''

  return `<svg xmlns="http://www.w3.org/2000/svg" version="1.1" width="${vbWidth}" height="${vbHeight}" viewBox="0 0 ${vbWidth} ${vbHeight}">${background}<path d="${combinedPath}" ${pathAttributes}/></svg>`
}

function roundTo(n: number, decimals: number): number {
  const p = Math.pow(10, decimals)
  return Math.round(n * p) / p
}

/**
 * Crea un SVG vuoto
 */
function createEmptySVG(color: string, backgroundColor: string): string {
  const width = 200
  const height = 100
  
  return `<svg xmlns="http://www.w3.org/2000/svg" version="1.1" viewBox="0 0 ${width} ${height}">
  ${backgroundColor !== 'transparent' ? `<rect width="${width}" height="${height}" fill="${backgroundColor}"/>` : ''}
</svg>`
}

/**
 * Calcola la dimensione del SVG in bytes
 */
export function getSVGSize(svgContent: string): number {
  return new Blob([svgContent], { type: 'image/svg+xml' }).size
}

/**
 * Formatta la dimensione in formato leggibile
 */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`
  } else if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(2)} KB`
  } else {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  }
}


/**
 * Scarica il SVG come file
 */
export function downloadSVG(svgContent: string, filename: string = 'export.svg'): void {
  const blob = new Blob([svgContent], { type: 'image/svg+xml;charset=utf-8' })
  const url = URL.createObjectURL(blob)

  const link = document.createElement('a')
  link.href = url
  link.rel = 'noopener'
  link.style.display = 'none'

  const supportsDownloadAttribute = 'download' in HTMLAnchorElement.prototype
  if (supportsDownloadAttribute) {
    link.download = filename
  }

  document.body.appendChild(link)

  try {
    link.dispatchEvent(
      new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        view: window,
      })
    )
  } finally {
    document.body.removeChild(link)
    // Su Firefox mobile, revocare subito l'object URL può interrompere il download.
    setTimeout(() => URL.revokeObjectURL(url), 2000)
  }

  // Fallback: se l'attributo download non è supportato, apri il file (l'utente potrà salvarlo)
  if (!supportsDownloadAttribute) {
    window.open(url, '_blank', 'noopener,noreferrer')
  }
}

/**
 * Normalizza path data per GT7: converte comandi relativi in assoluti,
 * elimina le ripetizioni implicite e arrotonda i decimali.
 *
 * Nota: questa funzione e' ora un wrapper sottile attorno al
 * canonicalizzatore verificato in lib/pathCanon.ts. La versione precedente
 * riscriveva i parametri assumendo che ogni comando fosse una coppia x,y,
 * il che corrompeva H/V, gli archi e le curve ripetute.
 */
export function normalizePathDataForGt7(d: string, decimals: number): string {
  return canonicalizePathData(d, { precision: decimals }).d
}

/**
 * Applica uno skewX al path lavorando sui comandi assoluti.
 * Deprecata: usare transformCommands() di pathCanon.
 */
export function applySkewToPathData(d: string, skewDeg: number): string {
  const { commands } = canonicalizePathData(d, { precision: 6 })
  const skewed = transformCommands(commands, skewMatrix(skewDeg))
  return serializeCommands(skewed, 6)
}
