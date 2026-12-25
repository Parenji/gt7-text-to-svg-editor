/**
 * End-to-end della pipeline corretta: textToSVGPath -> optimizeSVG -> validateGt7Svg
 * Uso: node dev/e2e-new.js ["testo"] [--skew N] [--font file.ttf] [--flatten 0|1]
 */
const path = require('path'), fs = require('fs')
const ROOT = path.join(__dirname, '..')
const { execFileSync } = require('child_process')
execFileSync(path.join(ROOT, 'node_modules', '.bin', 'tsc'),
  ['lib/fontConverter.ts', 'lib/svgOptimizer.ts', 'lib/pathCanon.ts', '--outDir', 'dev/build',
   '--module', 'commonjs', '--target', 'ES2020', '--moduleResolution', 'node',
   '--esModuleInterop', '--skipLibCheck', '--types', 'node'], { cwd: ROOT, stdio: 'inherit' })

const opentype = require(path.join(ROOT, 'node_modules', 'opentype.js'))
const { textToSVGPath } = require('./build/fontConverter.js')
const { optimizeSVG, validateGt7Svg } = require('./build/svgOptimizer.js')

const args = process.argv.slice(2)
const text = args[0] || 'RACING'
const getArg = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d }
const fontFile = getArg('--font', 'Audiowide-Regular.ttf')
const skew = Number(getArg('--skew', 0))
const flatten = getArg('--flatten', '0') === '1'

const buf = fs.readFileSync(path.join(ROOT, 'public', 'fonts', fontFile))
const font = opentype.parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength))

const opts = { fontSize: 48, color: '#000000', skew, tracking: 0, flattenCurves: flatten }
const raw = textToSVGPath(text, font, opts)
const final = optimizeSVG(raw)
const v = validateGt7Svg(final)

console.log(`testo="${text}"  font=${fontFile}  skew=${skew}  flatten=${flatten}`)
console.log(`raw=${Buffer.byteLength(raw)}B   finale=${v.sizeBytes}B (${v.sizeKb.toFixed(2)} KB)  sotto 15KB=${v.underLimit}`)
console.log(`path=${v.pathCount}  vocabolario comandi="${v.commandVocabulary}"`)
console.log(`viewBox: ${(final.match(/viewBox="([^"]*)"/) || [])[1]}`)
console.log(`validazione: ${v.ok ? 'OK' : 'PROBLEMI'}`)
for (const e of v.errors) console.log('  ERRORE  :', e)
for (const w of v.warnings) console.log('  AVVISO  :', w)
console.log('--- SVG finale ---')
console.log(final.length > 600 ? final.slice(0, 600) + ' ...[troncato]' : final)
fs.writeFileSync('/tmp/svgtest/final.svg', final)
console.log('\nscritto /tmp/svgtest/final.svg')
