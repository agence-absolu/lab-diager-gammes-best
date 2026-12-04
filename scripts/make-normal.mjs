/**
 * Photo de béton → normale tangent-space.
 *
 *   node scripts/make-normal.mjs <source.jpg> <sortie.png> [taille] [force]
 *
 * La photo porte son propre éclairage (vignetage, grandes taches claires). Pris
 * tel quel comme heightmap, ce dégradé deviendrait une pente géante et la
 * surface s'inclinerait en bloc. On passe donc par un filtre passe-haut (on
 * retranche un flou large) : il ne reste que le grain, la vraie micro-géométrie.
 *
 * Dépend de `magick` (ImageMagick) uniquement pour décoder/encoder — tout le
 * calcul se fait ici, en niveaux de gris linéaires.
 */
import * as fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import * as os from 'node:os'
import * as path from 'node:path'

const [src, out, sizeArg, strengthArg] = process.argv.slice(2)
const SIZE = Number(sizeArg ?? 1024)
const STRENGTH = Number(strengthArg ?? 6) // pente appliquée au gradient
const HIGHPASS_RADIUS = Math.round(SIZE / 24) // rayon du flou retranché

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'normal-'))
const grayPath = path.join(tmp, 'gray.pgm')

// Carré central, gris, en PGM binaire (P5) : le format le plus simple à relire.
execFileSync('magick', [
  src,
  '-gravity', 'center',
  '-crop', '1700x1700+0+0',
  '+repage',
  '-colorspace', 'Gray',
  '-resize', `${SIZE}x${SIZE}!`,
  '-depth', '8',
  grayPath,
])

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
  pos++ // l'unique blanc qui suit
  return { w, h, data: buf.subarray(pos, pos + w * h) }
}

const { w, h, data } = readPGM(grayPath)
fs.rmSync(tmp, { recursive: true, force: true })

// --- Hauteur = luminance, en flottant 0..1 ---
const height = new Float32Array(w * h)
for (let i = 0; i < w * h; i++) height[i] = data[i] / 255

/** Flou boîte séparable, avec bords en miroir (pas de cassure sur les côtés). */
function boxBlur(srcArr, radius) {
  const tmpA = new Float32Array(w * h)
  const dst = new Float32Array(w * h)
  const n = radius * 2 + 1
  const mirror = (v, max) => (v < 0 ? -v - 1 : v >= max ? 2 * max - v - 1 : v)

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0
      for (let k = -radius; k <= radius; k++) s += srcArr[y * w + mirror(x + k, w)]
      tmpA[y * w + x] = s / n
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0
      for (let k = -radius; k <= radius; k++) s += tmpA[mirror(y + k, h) * w + x]
      dst[y * w + x] = s / n
    }
  }
  return dst
}

// --- Passe-haut : on ne garde que le relief fin ---
const low = boxBlur(height, HIGHPASS_RADIUS)
let min = Infinity, max = -Infinity
for (let i = 0; i < w * h; i++) {
  height[i] -= low[i]
  if (height[i] < min) min = height[i]
  if (height[i] > max) max = height[i]
}
// Renormalisation : le grain occupe toute la dynamique disponible.
const span = max - min || 1
for (let i = 0; i < w * h; i++) height[i] = (height[i] - min) / span

/**
 * Rend la hauteur raccordable : on superpose la tuile décalée d'une demi-image
 * et on fond les deux selon une fenêtre en cosinus. Les anciens bords se
 * retrouvent au centre, noyés dans le mélange ; les nouveaux bords sont, par
 * construction, les mêmes des deux côtés. Plus de ligne de couture, donc plus
 * besoin de symétriser au rendu.
 */
function makeTileable(srcArr) {
  const dst = new Float32Array(w * h)
  const hw = w >> 1
  const hh = h >> 1
  // Poids : 1 au centre de la tuile, 0 sur ses bords, transition douce.
  const wx = new Float32Array(w)
  const wy = new Float32Array(h)
  for (let x = 0; x < w; x++) wx[x] = 0.5 - 0.5 * Math.cos((2 * Math.PI * x) / w)
  for (let y = 0; y < h; y++) wy[y] = 0.5 - 0.5 * Math.cos((2 * Math.PI * y) / h)

  for (let y = 0; y < h; y++) {
    const ys = (y + hh) % h
    for (let x = 0; x < w; x++) {
      const xs = (x + hw) % w
      const a = srcArr[y * w + x] // tuile d'origine : nette au centre
      const b = srcArr[ys * w + xs] // tuile décalée : nette sur les bords
      const k = wx[x] * wy[y]
      // Mélange à variance constante : un fondu linéaire entre deux grains
      // décorrélés écraserait le contraste là où k vaut ~0.5. On divise donc
      // par la norme des poids, autour de la valeur moyenne (0.5).
      const norm = Math.hypot(k, 1 - k)
      dst[y * w + x] = 0.5 + ((a - 0.5) * k + (b - 0.5) * (1 - k)) / norm
    }
  }
  return dst
}

const tileable = makeTileable(height)
height.set(tileable)

// --- Sobel → normale tangent-space (OpenGL : +Y vers le haut) ---
const px = new Uint8Array(w * h * 3)
const at = (x, y) => height[((y + h) % h) * w + ((x + w) % w)] // wrap : tuile raccordée

for (let y = 0; y < h; y++) {
  for (let x = 0; x < w; x++) {
    const tl = at(x - 1, y - 1), t = at(x, y - 1), tr = at(x + 1, y - 1)
    const l = at(x - 1, y), r = at(x + 1, y)
    const bl = at(x - 1, y + 1), b = at(x, y + 1), br = at(x + 1, y + 1)

    const dx = (tr + 2 * r + br) - (tl + 2 * l + bl)
    const dy = (bl + 2 * b + br) - (tl + 2 * t + tr)

    let nx = -dx * STRENGTH
    let ny = dy * STRENGTH
    let nz = 1
    const len = Math.hypot(nx, ny, nz)
    nx /= len; ny /= len; nz /= len

    const o = (y * w + x) * 3
    px[o] = Math.round((nx * 0.5 + 0.5) * 255)
    px[o + 1] = Math.round((ny * 0.5 + 0.5) * 255)
    px[o + 2] = Math.round((nz * 0.5 + 0.5) * 255)
  }
}

const ppm = Buffer.concat([Buffer.from(`P6\n${w} ${h}\n255\n`, 'ascii'), Buffer.from(px)])
const ppmPath = `${out}.ppm`
fs.writeFileSync(ppmPath, ppm)
execFileSync('magick', [ppmPath, out])
fs.rmSync(ppmPath)

console.log(
  `→ ${out}  ${w}x${h}  ${(fs.statSync(out).size / 1024).toFixed(0)} Ko  ` +
    `(passe-haut r=${HIGHPASS_RADIUS}, force ${STRENGTH})`,
)
