/**
 * Rendu alpha du foret → contour SVG.
 *
 *   node scripts/make-silhouette.mjs <rendu.png> <sortie.svg> [simplification]
 *
 * Le rendu vient de Blender, caméra orthographique de face, fond transparent :
 * son canal alpha est déjà exactement la silhouette. On le binarise, on suit
 * son contour extérieur pixel par pixel, puis on simplifie la polyligne — un
 * contour brut ferait plusieurs milliers de points pour un tracé qui en
 * demande quelques centaines.
 *
 * Dépend de `magick` (ImageMagick) pour décoder le PNG, rien d'autre.
 */
import * as fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import * as os from 'node:os'
import * as path from 'node:path'

const [src, out, epsArg] = process.argv.slice(2)
const EPSILON = Number(epsArg ?? 0.6) // tolérance de simplification, en pixels

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'silhouette-'))
const pgm = path.join(tmp, 'mask.pgm')

// Alpha → gris binaire. Le foret ressort à 255, le fond à 0.
execFileSync('magick', [src, '-alpha', 'extract', '-threshold', '50%', '-depth', '8', pgm])

/** Lecture PGM P5 (en-tête ASCII, commentaires tolérés). */
function readPGM(file) {
  const buf = fs.readFileSync(file)
  let pos = 0
  const token = () => {
    while (true) {
      while (pos < buf.length && /\s/.test(String.fromCharCode(buf[pos]))) pos++
      if (buf[pos] === 0x23) { while (buf[pos] !== 0x0a) pos++; continue } // '#'
      break
    }
    let s = ''
    while (pos < buf.length && !/\s/.test(String.fromCharCode(buf[pos]))) s += String.fromCharCode(buf[pos++])
    return s
  }
  if (token() !== 'P5') throw new Error('PGM P5 attendu')
  const w = +token(), h = +token()
  token() // maxval
  pos++
  return { w, h, data: buf.subarray(pos, pos + w * h) }
}

const { w, h, data } = readPGM(pgm)
fs.rmSync(tmp, { recursive: true, force: true })

const solid = (x, y) => x >= 0 && y >= 0 && x < w && y < h && data[y * w + x] > 127

// --- Suivi de contour de Moore ---
//
// On part du premier pixel plein rencontré en balayant, puis on longe la
// frontière en tournant toujours dans le même sens autour du pixel courant.
// La silhouette est d'un seul tenant, un seul contour suffit donc.

let startX = -1, startY = -1
outer: for (let y = 0; y < h; y++) {
  for (let x = 0; x < w; x++) {
    if (solid(x, y)) { startX = x; startY = y; break outer }
  }
}
if (startX < 0) throw new Error('aucun pixel opaque : le rendu est vide')

// Voisinage de Moore, sens horaire à partir de l'ouest.
const N8 = [[-1, 0], [-1, -1], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1]]

const contour = []
let cx = startX, cy = startY
let backDir = 0 // on arrive de l'ouest
do {
  contour.push([cx, cy])
  let found = false
  for (let k = 1; k <= 8; k++) {
    const dir = (backDir + k) % 8
    const nx = cx + N8[dir][0]
    const ny = cy + N8[dir][1]
    if (solid(nx, ny)) {
      // On repart en regardant vers le pixel qu'on vient de quitter.
      backDir = (dir + 5) % 8
      cx = nx; cy = ny
      found = true
      break
    }
  }
  if (!found) break // pixel isolé
} while ((cx !== startX || cy !== startY) && contour.length < w * h)

// --- Simplification de Ramer–Douglas–Peucker ---

function rdp(points, eps) {
  if (points.length < 3) return points
  const [ax, ay] = points[0]
  const [bx, by] = points[points.length - 1]
  const dx = bx - ax, dy = by - ay
  const norm = Math.hypot(dx, dy) || 1

  let worst = 0, index = 0
  for (let i = 1; i < points.length - 1; i++) {
    const [px, py] = points[i]
    // Distance du point à la corde (aire du parallélogramme / longueur).
    const d = Math.abs(dy * px - dx * py + bx * ay - by * ax) / norm
    if (d > worst) { worst = d; index = i }
  }
  if (worst <= eps) return [points[0], points[points.length - 1]]
  return [
    ...rdp(points.slice(0, index + 1), eps).slice(0, -1),
    ...rdp(points.slice(index), eps),
  ]
}

const simplified = rdp(contour, EPSILON)

// --- Écriture SVG ---
//
// Le tracé est recalé sur sa propre boîte englobante : la marge du rendu ne
// doit pas se retrouver dans le viewBox, sinon le trait flotterait dans son
// cadre côté page.
const xsAll = simplified.map((p) => p[0])
const ysAll = simplified.map((p) => p[1])
const x0 = Math.min(...xsAll), y0 = Math.min(...ysAll)
const vw = Math.max(...xsAll) - x0
const vh = Math.max(...ysAll) - y0

const d =
  simplified
    .map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${(x - x0).toFixed(1)} ${(y - y0).toFixed(1)}`)
    .join('') + 'Z'

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${vw} ${vh}" fill="none"><path d="${d}"/></svg>\n`
fs.writeFileSync(out, svg)

console.log(
  `→ ${out}  ${contour.length} points bruts → ${simplified.length} ` +
    `(ε=${EPSILON})  viewBox ${vw}×${vh}  ${(fs.statSync(out).size / 1024).toFixed(1)} Ko`,
)
