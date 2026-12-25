# Vincoli SVG di Gran Turismo 7 e regole di generazione

Questa nota raccoglie cio' che il decal uploader di GT7 accetta e le regole che
il generatore applica di conseguenza. Serve a evitare che una modifica futura
reintroduca costrutti che il gioco interpreta male.

## Perche' il browser non e' un test valido

Il parser SVG di GT7 e' molto piu' fragile di quello di un browser o di un
renderer desktop. Un file che appare perfetto nel sito di GT7 (o in un
`<img>` / in un visualizzatore SVG) puo' essere reso in modo completamente
diverso sulla PS5. La preview del sito **non** e' una prova di compatibilita'.

I sintomi tipici di un file "quasi valido" sono curve impazzite e vertici
sparsi: il parser perde l'allineamento dei parametri e interpreta i numeri
come coordinate, disegnando segmenti che collegano punti lontani.

## Vincoli ufficiali (dal sito Gran Turismo)

Fonte: [Tips on How to Use the \[Decal Uploader\] Feature](https://www.gran-turismo.com/us/gtsport/news/00_4307308.html)

- Dimensione massima **15 KB**.
- Il testo deve essere **convertito in tracciati** (`<path>`), mai `<text>`.
- Modalita' di fusione (`multiply`, `adding`, ...) non ammesse.
- Il file deve essere conforme a **SVG 1.0 o 1.1**.
- Per le sfumature sono supportate solo forme semplici.
- L'area mostrata nella miniatura dipende dalle impostazioni del viewport SVG.

## Vincoli osservati dalla community

Fonte: [GT7 Livery Creator - problem with uploading decals with multiple colours](https://www.gtplanet.net/forum/threads/gt7-livery-creator-problem-with-uploading-decals-with-multiple-colours.431762/)
e [How can people upload amazing decals without get a distorted decal as I?](https://www.gtplanet.net/forum/threads/how-can-people-upload-amazing-decals-without-get-a-distorted-decal-as-i.372624/)

- I **`transform`** (inclusi i `matrix(...)` che Illustrator e Inkscape
  scrivono su singoli elementi e sui gradienti) **non funzionano**: il gioco
  li ignora o li applica male. Vanno applicati alle coordinate.
- File esportati con alcune impostazioni di export risultano corretti nel
  sito ma diversi in gioco; salvare come SVG "plain"/1.1 risolve spesso.
- Casi documentati di decal corretti nel sito ma **diversi in gioco**: e'
  esattamente la differenza fra il parser del sito e quello della PS5.

## Regole applicate dal generatore

Tutte implementate in `lib/pathCanon.ts` e `lib/svgOptimizer.ts`, e verificate
da `npm test`.

1. **Solo comandi assoluti.** Un errore di delta sui comandi relativi si
   propaga su tutto il path.
2. **Solo `M`, `L`, `C`, `Z`.** Le quadratiche (`Q`/`T`) sono convertite in
   cubiche esatte; gli archi (`A`) in cubiche; `H`/`V` in `L`. Cosi' non
   dipendiamo dal supporto dei comandi meno comuni.
3. **Un parametro per comando.** Niente ripetizioni implicite: elimina ogni
   ambiguita' nel conteggio degli argomenti.
4. **Nessun `transform`.** Lo skew viene applicato alle coordinate come
   trasformazione affine, che commuta con le curve di Bezier.
5. **`viewBox` con origine `0 0`** e coordinate positive, piu' `width` e
   `height` espliciti.
6. **Niente notazione esponenziale** e niente zeri inutili nei numeri.
7. **Un solo `<path>`** con `fill`, nessuno `stroke`, nessun `<defs>`,
   nessun gradiente, nessun CSS inline.
8. **Sotto i 15 KB**, con budget di caratteri calcolato sul font selezionato.

`validateGt7Svg()` controlla tutti questi punti sul file finale e restituisce
errori e avvisi espliciti; e' richiamabile dalla console del browser.

## Cosa NON e' verificabile senza la PS5

Le regole 1-8 eliminano tutto cio' che e' documentato come problematico, ma la
conferma finale richiede un caricamento su GT7. Se un decal dovesse ancora
apparire distorto, l'app espone in "Controlli Avanzati" la modalita'
**massima compatibilita'** (`flattenCurves`): converte ogni curva in segmenti
di linea, producendo un file con soli comandi `M`/`L`/`Z` (i piu' elementari
possibili). E' il test decisivo per capire se il problema sono i comandi di
curva o altro.

## Nota su `outlineMode`

GT7 renderizza i decal come riempimenti pieni: uno `stroke` viene di norma
ignorato o reso come forma piena. La modalita' outline resta disponibile per
l'anteprima, ma per un decal affidabile conviene esportare senza stroke.
