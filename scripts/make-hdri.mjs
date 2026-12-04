/**
 * EXR 4k → HDRI équirectangulaire RGBE (.hdr) réduite.
 *
 *   node scripts/make-hdri.mjs <source.exr> <sortie.hdr> <largeur>
 *
 * Le downsample est une moyenne de boîte faite en linéaire (jamais en sRGB),
 * puis réencodée en RGBE 8 bits par canal + exposant partagé : c'est ce que
 * three.js attend dans RGBELoader, et ça tient dans une fraction du poids.
 */
import * as fs from 'node:fs'
import * as THREE from 'three'
import { EXRLoader } from 'three/addons/loaders/EXRLoader.js'

const [src, out, widthArg] = process.argv.slice(2)
const targetW = Number(widthArg ?? 1024)
const targetH = targetW / 2

const loader = new EXRLoader()
loader.type = THREE.FloatType
const exr = loader.parse(fs.readFileSync(src).buffer)
const { width: w, height: h, data } = exr
console.log(`source ${w}x${h}, ${exr.data.constructor.name}`)

// --- Moyenne de boîte vers la résolution cible (linéaire) ---
const rgb = new Float32Array(targetW * targetH * 3)
const sx = w / targetW
const sy = h / targetH

for (let y = 0; y < targetH; y++) {
  const y0 = Math.floor(y * sy)
  const y1 = Math.min(h, Math.ceil((y + 1) * sy))
  for (let x = 0; x < targetW; x++) {
    const x0 = Math.floor(x * sx)
    const x1 = Math.min(w, Math.ceil((x + 1) * sx))
    let r = 0, g = 0, b = 0, n = 0
    for (let yy = y0; yy < y1; yy++) {
      for (let xx = x0; xx < x1; xx++) {
        const i = (yy * w + xx) * 4
        r += data[i]; g += data[i + 1]; b += data[i + 2]; n++
      }
    }
    const o = (y * targetW + x) * 3
    rgb[o] = r / n; rgb[o + 1] = g / n; rgb[o + 2] = b / n
  }
}

// --- Encodage RGBE ---
const header = Buffer.from(
  `#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${targetH} +X ${targetW}\n`,
  'ascii',
)
const pixels = Buffer.alloc(targetW * targetH * 4)
let max = 0

for (let p = 0; p < targetW * targetH; p++) {
  const r = Math.max(0, rgb[p * 3])
  const g = Math.max(0, rgb[p * 3 + 1])
  const b = Math.max(0, rgb[p * 3 + 2])
  const v = Math.max(r, g, b)
  max = Math.max(max, v)
  if (v < 1e-32) continue // noir : RGBE (0,0,0,0)
  const e = Math.ceil(Math.log2(v))
  const f = 256 / Math.pow(2, e)
  pixels[p * 4] = Math.min(255, Math.floor(r * f))
  pixels[p * 4 + 1] = Math.min(255, Math.floor(g * f))
  pixels[p * 4 + 2] = Math.min(255, Math.floor(b * f))
  pixels[p * 4 + 3] = e + 128
}

fs.writeFileSync(out, Buffer.concat([header, pixels]))
console.log(
  `→ ${out}  ${targetW}x${targetH}  ` +
    `${(fs.statSync(out).size / 1024).toFixed(0)} Ko  (luminance max ${max.toFixed(1)})`,
)
