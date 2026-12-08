import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js'
import Lenis from 'lenis'
import 'lenis/dist/lenis.css'

/* ---------- Le panneau de réglages ----------

   lil-gui est un outil d'atelier : c'est par lui qu'on cadre les forets et
   qu'on règle l'acier, et il n'a rien à faire sur le site publié.

   Il n'est donc chargé qu'en développement — l'import dynamique est tout
   entier dans la branche morte en production, et le bundle n'emporte pas la
   bibliothèque. En production, un panneau muet prend sa place.

   Muet, et non absent : le panneau n'est pas qu'une interface. Une fois tous
   les dossiers bâtis, la scène fait passer chaque contrôleur par son
   `onChange` (voir plus bas, « passe de synchro ») — c'est **ce** passage qui
   pousse les valeurs par défaut de `settings` dans les matériaux, les
   uniformes et les ombres. Retirer le panneau en retirerait la mise en route.
   Le remplaçant garde donc l'API dont ce passage a besoin, et ne construit
   simplement aucun DOM. */

class ControleurMuet {
  constructor(objet, propriete) {
    this._objet = objet
    this._propriete = propriete
    this._onChange = null
  }

  name() { return this }

  onChange(fn) {
    this._onChange = fn
    return this
  }

  // Même signature que lil-gui : la valeur courante, lue dans l'objet réglé.
  _callOnChange() { this._onChange?.(this._objet[this._propriete]) }
}

class PanneauMuet {
  constructor() {
    this._controleurs = []
    this._dossiers = []
  }

  add(objet, propriete) {
    const c = new ControleurMuet(objet, propriete)
    this._controleurs.push(c)
    return c
  }

  addColor(objet, propriete) { return this.add(objet, propriete) }

  addFolder() {
    const f = new PanneauMuet()
    this._dossiers.push(f)
    return f
  }

  close() { return this }
  open() { return this }

  controllersRecursive() {
    return this._dossiers.reduce(
      (tout, f) => tout.concat(f.controllersRecursive()),
      [...this._controleurs],
    )
  }

  foldersRecursive() {
    return this._dossiers.reduce((tout, f) => tout.concat(f.foldersRecursive()), [...this._dossiers])
  }
}

const GUI = import.meta.env.DEV ? (await import('lil-gui')).default : PanneauMuet
import {
  easeInOut,
  easeOut,
  easePow,
  markLoaded,
  mountLoader,
  onLoaded,
  tween,
  updateTweens,
  whenAllLoaded,
} from './reveal.js'
import './style.css'

const canvas = document.querySelector('#scene')

// La piste de défilement : le bloc vide qui donne sa hauteur au document.
// Relevée ici, et non dans la section du défilement plus bas : `resize()` la
// mesure dès le montage, bien avant qu'on en arrive là.
const runway = document.querySelector('.runway')
const reel = document.querySelector('.reel')

// La diagonale du reel : de combien son bord droit est plus haut que son bord
// gauche, en part de largeur d'écran. Relevé sur la maquette — 17 %, soit un
// peu moins de dix degrés. Écrit dans le CSS par layoutScroll, et relu ici
// pour savoir de combien la section recouvre l'écran.
const REEL_BEVEL = 0.17

/** Le biseau du reel, en pixels. */
function reelBevel() {
  return REEL_BEVEL * window.innerWidth
}

/* ---------- Lenis ----------

   L'inertie du défilement. Elle n'est pas qu'un confort ici : la molette
   arrive par crans de cent et quelques pixels, et une chorégraphie scrubée
   dessus avance par à-coups. Lenis lisse la position elle-même, en amont,
   donc tout ce qui lit `scrollY` en profite — la scène comme la montée du
   reel, sans un réglage de plus.

   Et c'est lui qui joue les vols : `scrollTo` avec `lock`, le temps du vol,
   reprend exactement ce que faisait l'ancienne bascule — le défilement est
   ignoré pendant que le chapitre se termine.                              */

const lenis = new Lenis({
  duration: 1.15,
  smoothWheel: true,
  // Et au doigt aussi. Sans ça, Lenis laisse le défilement tactile au
  // navigateur : il lisse la molette mais ne tient plus la position, et son
  // `scrollTo` — le vol qui termine un chapitre — se fait annuler par la
  // première inertie native venue. Le chapitre restait alors en plan, à
  // mi-course, jusqu'à ce que le doigt finisse le travail.
  //
  // `syncTouch` lui rend la main sur le tactile : le vol se joue au doigt
  // comme à la molette, et le verrou de `scrollTo` vaut pour les deux.
  syncTouch: true,
  // Le doigt parcourt une distance réelle, la molette non : au facteur 1 le
  // défilement tactile traîne derrière le doigt. 1,6 remet la page sous lui.
  touchMultiplier: 1.6,
})


// Sur un écran à forte densité, le canvas est déjà rendu à 2x puis réduit :
// c'est du suréchantillonnage, qui lisse les bords aussi bien que le MSAA. Le
// demander en plus revient à payer deux fois la même chose, pour rien de
// visible — on ne le garde donc que si le ratio est inférieur à 2.
const pixelRatio = Math.min(window.devicePixelRatio, 2)
const renderer = new THREE.WebGLRenderer({ canvas, antialias: pixelRatio < 2 })
renderer.setPixelRatio(pixelRatio)
renderer.toneMapping = THREE.ACESFilmicToneMapping
renderer.toneMappingExposure = 1.15
renderer.outputColorSpace = THREE.SRGBColorSpace
// Activée/désactivée avec le réglage « auto-ombrage » : voir setShadows().
renderer.shadowMap.enabled = false
renderer.shadowMap.type = THREE.PCFSoftShadowMap

const scene = new THREE.Scene()
// La page démarre sur le ton sombre du béton : c'est le fond du chargeur, et
// le mur vient s'y fondre une fois sa photo arrivée.
const CONCRETE_DARK = 0x232220

// Montée des lumières au chargement, de 0 à 1 (voir la section Révélation).
let lightGain = 0

// Décalage d'entrée du foret, en % de viewport : positif = hors champ à droite.
scene.background = new THREE.Color(CONCRETE_DARK)

const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 100)
camera.position.set(0, 0, 6)

/* ---------- Les fichiers de public/ ----------

   Le lab ne sert pas la démo à la racine du domaine mais sous son propre
   chemin — lab.agence-absolu.com/<slug>/. Vite réécrit bien les chemins
   absolus qu'il voit passer (ceux de l'index.html et des feuilles de style),
   mais pas ceux-ci : ce sont des chaînes lues à l'exécution, le chargeur de
   textures et GLTFLoader les prennent telles quelles. Écrits en dur, ils
   iraient chercher le fichier à la racine du domaine, où il n'est pas.

   `BASE_URL` est la base du site, barre oblique finale comprise — « / » en
   développement, « /<slug>/ » une fois publié. Les chemins ci-dessous sont
   donc relatifs à `public/`, sans barre initiale. */
const fichier = (chemin) => import.meta.env.BASE_URL + chemin

/* ---------- Le mur de béton ---------- */

const loader = new THREE.TextureLoader()

// Normale tangent-space extraite de la planche de référence.
const normalMap = loader.load(fichier('textures/concrete-normal.png'), () => markLoaded('normal'))
// Répétition franche, pas en miroir : un miroir ne retourne pas les
// composantes X/Y de la normale, la pente s'inverserait sur l'axe de pliage et
// dessinerait un filet en relief. La tuile est raccordée à la génération.
normalMap.wrapS = normalMap.wrapT = THREE.RepeatWrapping
// 4 suffit : le mur fait face à la caméra, le filtrage anisotrope n'a presque
// rien à corriger, et le maximum (16) se paie à chaque fragment plein écran.
normalMap.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy())

// La photo de béton donne les taches et l'usure lentes de la couleur de base.
const colorMap = loader.load(fichier('textures/concrete-base.jpg'), () => markLoaded('base'))
colorMap.colorSpace = THREE.SRGBColorSpace
colorMap.wrapS = colorMap.wrapT = THREE.ClampToEdgeWrapping

// Départ volontairement muet : teinte sombre et relief à plat. Chaque
// révélation ci-dessous ramène une de ces valeurs vers son réglage.
const wallMaterial = new THREE.MeshStandardMaterial({
  color: CONCRETE_DARK,
  roughness: 0.95,
  metalness: 0.0,
  normalMap,
  normalScale: new THREE.Vector2(0, 0),
  map: colorMap,
  envMapIntensity: 0.25,
})

const wall = new THREE.Mesh(new THREE.PlaneGeometry(1, 1, 1, 1), wallMaterial)
wall.receiveShadow = true

// Toile de fond, pas obstacle. Le mur est peint en premier et ne participe
// pas au tampon de profondeur : tout ce qui vient après se pose dessus, quelle
// que soit sa profondeur.
//
// Sans ça il servait de plan de coupe sans l'avoir décidé. À l'écran de
// référence, le foret de présentation est à z = −7,36 et ne dépasse du mur
// que de 3,3 unités sur 21 — 84 % de sa longueur était déjà masquée. Or sa
// taille suit `stageFit()`, donc la largeur de la fenêtre : sous un facteur
// de 0,69, ce qui dépassait ne dépassait plus et le foret disparaissait
// entièrement dans le béton. C'est le cas que montrait la capture.
//
// Reculer le mur aurait aussi marché, mais le soleil est une lumière
// ponctuelle à décroissance posée à 2,45 unités de lui : à z = −25 le béton
// recevait 29 fois moins de lumière, et la nappe rasante qui révèle le grain
// s'aplatissait. Mesuré à l'écran, le fond virait au noir uniforme. Ici le
// mur ne bouge pas d'un millimètre, son éclairage est donc intact.
wall.renderOrder = -1
wallMaterial.depthTest = false
wallMaterial.depthWrite = false

scene.add(wall)

/* ---------- Lumière ---------- */

// Nappe de soleil rasante : c'est elle qui révèle le grain.
const sun = new THREE.PointLight(0xfff1dd, 26, 0, 1.4)
sun.position.set(0, 0, 2.2)
// castShadow reste piloté par setShadows(). Sur une lumière ponctuelle la
// carte d'ombre est une cube map : la laisser active coûte six rendus de
// 2048x2048 par image, même quand plus aucun objet ne projette d'ombre.
sun.castShadow = false
sun.shadow.mapSize.set(2048, 2048)
sun.shadow.camera.near = 0.2
sun.shadow.camera.far = 12
sun.shadow.bias = -0.002
sun.shadow.radius = 4
scene.add(sun)

// Halo large et très faible, pour que les bords ne tombent pas à zéro absolu.
const fill = new THREE.PointLight(0x8fa3b8, 3.0, 0, 0.8)
fill.position.set(0, 0, 5)
scene.add(fill)

const ambient = new THREE.AmbientLight(0x4a515c, 0.45)
scene.add(ambient)

/* ---------- Environnement (HDRI) ---------- */

// La 4k d'origine (23 Mo) a été rééchantillonnée en linéaire puis réencodée en
// RGBE par scripts/make-hdri.mjs : 512 Ko en 512px, 2 Mo en 1k. Seul le PMREM
// compte ici, donc la 512 suffit presque toujours.
const pmrem = new THREE.PMREMGenerator(renderer)
pmrem.compileEquirectangularShader()

const HDRI_SOURCES = {
  '512 px (391 Ko gzip)': fichier('hdr/industrial_512.hdr'),
  '1k (2 Mo)': fichier('hdr/industrial_1k.hdr'),
}
const envCache = new Map()

function applyEnvironment(key) {
  if (key === 'aucune') {
    scene.environment = null
    markLoaded('env')
    return
  }
  const url = HDRI_SOURCES[key]
  if (envCache.has(url)) {
    scene.environment = envCache.get(url)
    return
  }
  new RGBELoader().load(url, (hdr) => {
    hdr.mapping = THREE.EquirectangularReflectionMapping
    const env = pmrem.fromEquirectangular(hdr).texture
    hdr.dispose()
    envCache.set(url, env)
    if (settings.hdri === key) scene.environment = env
    markLoaded('env')
  })
}


/* ---------- Cavité ----------

   Ce que l'occlusion en espace écran ne savait pas faire : creuser les alcôves
   du foret, et elles seules. Le terme est dérivé de la géométrie une fois pour
   toutes au chargement, stocké par sommet, puis injecté dans le matériau du
   foret. Rien par image, rien sur le béton, rien sur les lasers.

   Pour chaque sommet on moyenne, sur ses voisins, la projection de l'arête sur
   la normale lissée. Si les voisins s'élèvent du côté de la normale, la surface
   se referme : on est dans un creux. S'ils s'en écartent, c'est une arête
   saillante. C'est une courbure moyenne discrète, en un seul passage sur les
   triangles.                                                                  */

/**
 * Écrit un attribut `aCavity` (0 dans les zones plates et saillantes, 1 au
 * fond des creux) sur la géométrie.
 */
function computeCavity(geometry) {
  const pos = geometry.attributes.position
  const nor = geometry.attributes.normal
  if (!pos || !nor) return

  const count = pos.count
  const index = geometry.index

  // Les arêtes vives du modèle CAO dédoublent les sommets : même position,
  // normales différentes. Sans soudure par position, le voisinage serait
  // rompu exactement là où se trouvent les alcôves qui nous intéressent.
  const size = new THREE.Box3().setFromBufferAttribute(pos).getSize(new THREE.Vector3())
  const tol = (size.length() || 1) * 1e-5
  const byKey = new Map()
  const weld = new Int32Array(count)

  for (let i = 0; i < count; i++) {
    const key =
      `${Math.round(pos.getX(i) / tol)},` +
      `${Math.round(pos.getY(i) / tol)},` +
      `${Math.round(pos.getZ(i) / tol)}`
    let rep = byKey.get(key)
    if (rep === undefined) {
      rep = i
      byKey.set(key, i)
    }
    weld[i] = rep
  }

  // Normale lissée du sommet soudé : la moyenne des normales dédoublées.
  const snx = new Float32Array(count)
  const sny = new Float32Array(count)
  const snz = new Float32Array(count)
  for (let i = 0; i < count; i++) {
    const r = weld[i]
    snx[r] += nor.getX(i)
    sny[r] += nor.getY(i)
    snz[r] += nor.getZ(i)
  }
  for (let i = 0; i < count; i++) {
    const len = Math.hypot(snx[i], sny[i], snz[i]) || 1
    snx[i] /= len
    sny[i] /= len
    snz[i] /= len
  }

  const acc = new Float32Array(count)
  const hits = new Uint32Array(count)

  const addEdge = (ia, ib) => {
    const a = weld[ia]
    const b = weld[ib]
    if (a === b) return
    let dx = pos.getX(b) - pos.getX(a)
    let dy = pos.getY(b) - pos.getY(a)
    let dz = pos.getZ(b) - pos.getZ(a)
    const len = Math.hypot(dx, dy, dz)
    if (len === 0) return
    dx /= len
    dy /= len
    dz /= len
    acc[a] += dx * snx[a] + dy * sny[a] + dz * snz[a]
    hits[a]++
  }

  const tri = (a, b, c) => {
    addEdge(a, b); addEdge(b, a)
    addEdge(b, c); addEdge(c, b)
    addEdge(c, a); addEdge(a, c)
  }

  if (index) {
    for (let i = 0; i < index.count; i += 3) {
      tri(index.getX(i), index.getX(i + 1), index.getX(i + 2))
    }
  } else {
    for (let i = 0; i < count; i += 3) tri(i, i + 1, i + 2)
  }

  for (let i = 0; i < count; i++) if (hits[i] > 0) acc[i] /= hits[i]

  // Le zéro utile n'est pas 0 mais la médiane : sur ce maillage CAO le gros de
  // la surface se tient à une valeur constante non nulle (triangulation très
  // anisotrope), et prendre 0 pour référence saturait tout. On mesure donc
  // l'écart à la surface « typique », ce qui recale aussi le signe de lui-même.
  const sorted = []
  for (let i = 0; i < count; i++) if (hits[i] > 0) sorted.push(acc[i])
  sorted.sort((a, b) => a - b)
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0

  // Les deux côtés de l'écart à la médiane, mis à l'échelle chacun sur son 90e
  // centile : une seule arête dégénérée suffirait sinon à écraser le reste.
  // Le côté creux donne la cavité, le côté saillant donne les arêtes vives —
  // c'est-à-dire exactement les taillants.
  const deep = []
  const sharp = []
  for (let i = 0; i < count; i++) {
    if (hits[i] === 0) continue
    const d = median - acc[i]
    if (d > 0) deep.push(d)
    else if (d < 0) sharp.push(-d)
  }
  deep.sort((a, b) => a - b)
  sharp.sort((a, b) => a - b)
  const refDeep = deep.length ? deep[Math.floor(deep.length * 0.9)] || 1 : 1
  const refSharp = sharp.length ? sharp[Math.floor(sharp.length * 0.9)] || 1 : 1

  const cav = new Float32Array(count)
  const ridge = new Float32Array(count)
  for (let i = 0; i < count; i++) {
    const d = median - acc[weld[i]]
    cav[i] = Math.min(Math.max(d / refDeep, 0), 1)
    ridge[i] = Math.min(Math.max(-d / refSharp, 0), 1)
  }
  geometry.setAttribute('aCavity', new THREE.BufferAttribute(cav, 1))
  geometry.setAttribute('aRidge', new THREE.BufferAttribute(ridge, 1))
}

// Partagés par tous les matériaux du foret, pour que les curseurs agissent
// d'un bloc.
const cavityUniforms = {
  uCavity: { value: 0.85 },
  uCavityContrast: { value: 1.8 },
  uCavityRough: { value: 0.35 },
  uEdge: { value: 0.45 },
  uEdgePower: { value: 2.0 },
  uEdgeWidth: { value: 5 },
  uEdgeColor: { value: new THREE.Color(0xf0c23a) },
}

// Le grain du fût. Mêmes règles : partagés, pour que les curseurs agissent
// d'un bloc sur les trois forets.
const grainUniforms = {
  uGrain: { value: 0 },
  uGrainBump: { value: 1.15 },
  uGrainScale: { value: 1740 },
  uGrainTint: { value: 0.43 },
}

/**
 * Branche le terme de cavité sur un matériau standard.
 *
 * Le foret est métallique : sa couleur de base n'est pas une diffuse mais sa
 * réflectance. L'assombrir assombrit donc bel et bien le reflet au fond des
 * gorges — c'est ce qui donne le contraste cherché, là où une occlusion
 * ambiante classique, qui ne touche que la diffuse indirecte, restait muette.
 */

/*
 * Le grain du fût, en procédural.
 *
 * La plaquette est rectifiée, le fût ne l'est pas : il sort de forge, et sa
 * peau est mate et piquée là où la tête est polie. Le .glb ne porte aucune
 * carte — et il n'y en aura pas : trois octaves de bruit de valeur sur la
 * position **locale** du maillage suffisent, et comme la coordonnée est
 * locale, le grain reste collé au métal pendant que le foret tourne. Une
 * carte en espace monde aurait nagé sous la pièce.
 *
 * Le bruit agit sur deux termes, et pas sur la couleur :
 *
 * — la rugosité, qui est le vrai sujet. Sur un métal, c'est elle qui décide
 *   si le reflet est un miroir ou une brume ;
 * — la normale, par la pente du bruit lue en espace écran. `normal` est déjà
 *   en espace vue à cet endroit du shader, et x/y y vont comme à l'écran :
 *   la dérivée s'y ajoute directement, sans tangentes ni bitangentes à
 *   transporter. C'est ce qui donne le piqué, la rugosité seule restant
 *   plate.
 *
 * Le terme de teinte, lui, ne fait que mettre un peu d'inégalité dans la
 * réflectance — un acier brut n'a pas la même pureté partout.
 */
const GRAIN_GLSL = /* glsl */ `
  float grainHash(vec3 p) {
    return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453123);
  }

  float grainNoise(vec3 p) {
    vec3 i = floor(p);
    vec3 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(mix(grainHash(i),                    grainHash(i + vec3(1, 0, 0)), f.x),
          mix(grainHash(i + vec3(0, 1, 0)),    grainHash(i + vec3(1, 1, 0)), f.x), f.y),
      mix(mix(grainHash(i + vec3(0, 0, 1)),    grainHash(i + vec3(1, 0, 1)), f.x),
          mix(grainHash(i + vec3(0, 1, 1)),    grainHash(i + vec3(1, 1, 1)), f.x), f.y),
      f.z);
  }

  // Trois octaves, centrées : la première donne les plages, les deux autres
  // le piqué. Chacune pondérée, et chacune de moyenne nulle — c'est ce qui
  // permet d'en éteindre une sans déplacer la rugosité moyenne de la pièce.
  //
  // px est la largeur d'un pixel mesurée dans les cellules de la première
  // octave. Une octave dont la cellule tombe sous le pixel ne peut plus être
  // échantillonnée : elle ne donne plus un grain mais un moiré, et c'est
  // exactement ce qui se voyait sur les deux forets de fond — plus petits à
  // l'écran, ils en étaient déjà là. Chacune s'éteint donc d'elle-même en
  // approchant de sa limite, et la pièce redevient lisse au lieu de grésiller.
  float grainFbm(vec3 p, float px) {
    float a = (grainNoise(p)         - 0.5) * 0.55 * clamp(1.0 - px * 2.0,  0.0, 1.0);
    float b = (grainNoise(p * 2.07)  - 0.5) * 0.30 * clamp(1.0 - px * 4.14, 0.0, 1.0);
    float c = (grainNoise(p * 4.13)  - 0.5) * 0.15 * clamp(1.0 - px * 8.26, 0.0, 1.0);
    return a + b + c;
  }
`

/**
 * @param {boolean} grain  vrai pour un fût, faux pour la plaquette — qui est
 *                         rectifiée et doit rester lisse.
 * @param {number} unit    ce que vaut une unité de géométrie en longueurs
 *                         d'outil. Les trois .glb ne sont modélisés ni à la
 *                         même unité ni à la même emprise, et une fréquence
 *                         fixée en unités de maillage donnait donc un grain
 *                         bien plus fin sur les forets de fond — assez fin
 *                         pour que le motif se mette à battre. Rapportée à
 *                         l'outil, la densité est la même sur les trois :
 *                         c'est le même acier.
 */
/* ---------- La forge, côté matière ---------- */

const FORGE_BASE = new THREE.Color()

/**
 * Le noircissement de la plaquette légendée.
 *
 * Écrit après l'aspect commun, et non à sa place : `glow` dit si le foret a
 * cours — au chargement comme à l'extinction —, la forge dit dans quel état
 * il est. Les deux se multiplient, la forge partant de la couleur que `glow`
 * vient de poser. C'est pour ça que le bloc d'aspect remet `forgeAt` à -1 :
 * il vient d'écraser ce qu'on avait écrit, il faut le réécrire.
 */
function applyForge(d, f) {
  if (!d.headMaterials || d.forgeAt === f) return
  d.forgeAt = f

  const g = settings.forge
  FORGE_BASE.set(g.base)

  for (const m of d.headMaterials) {
    m.color.copy(dark).lerp(steelColor, d.glow).lerp(FORGE_BASE, f)
    m.roughness = lerp(settings.drillRoughness, g.rough, f)
    m.metalness = lerp(settings.drillMetalness, g.metal, f)
    m.envMapIntensity = lerp(targets.drillEnv * d.glow, g.env, f)
    m.iridescence = lerp(targets.drillIridescence * d.glow, 0, f)
  }
}

/* ---------- La forge ----------

   Le dernier état de la plaquette : une fois légendée, elle noircit comme un
   carbure qu'on a poussé, et ses taillants s'allument d'un fil orange qui
   part du centre et gagne les pointes.

   Deux moitiés, et elles ne vivent pas au même endroit. Le noircissement est
   une affaire de matière — couleur de base, rugosité, métallicité,
   environnement — donc il s'écrit sur le matériau, depuis la boucle. Le fil
   incandescent est une affaire de géométrie vue de près : il suit la cassure
   de normale en espace écran, et ne peut donc s'écrire que dans le shader.

   Le front de chauffe est une sphère qui grandit autour du centre de la
   pièce. C'est ce que montre l'enregistrement : le Y central s'allume
   d'abord, les quatre branches ensuite.                                    */

const forgeUniforms = {
  // Rien que des réceptacles : la passe de synchro du GUI les écrit toutes
  // au montage depuis `settings.forge`, qui est la source de vérité.
  //
  // Elles y vivaient en dur, et c'était un trou dans l'export : un uniforme
  // n'est pas dans `settings`, donc le JSON ne l'emportait pas. Tout ce qui
  // se règle ici — couleur du fil, seuil, grain du carbure — se perdait au
  // rechargement et n'apparaissait pas dans le relevé.
  uForgeEdge: { value: new THREE.Color() },
  uForgeGlow: { value: 0 },
  uForgeWidth: { value: 0 },
  uForgeSeuil: { value: 0 },
  uForgeHalo: { value: 0 },
  uForgeWarm: { value: 0 },
  uForgeGrainScale: { value: 0 },
  uForgeGrainBump: { value: 0 },
  uForgeGrainRough: { value: 0 },
}


/**
 * @param {object|null} forge  l'avancement de la forge, en uniforme propre au
 *                             matériau — null pour une pièce qui ne chauffe pas
 * @param {THREE.Sphere|null} sphere  l'emprise locale du maillage, d'où part
 *                                    le front de chauffe
 */
function applyCavity(material, grain = false, unit = 1, forge = null, sphere = null) {
  // Deux matériaux aux mêmes réglages partagent le programme compilé : la
  // clé du cache est faite des paramètres, et `onBeforeCompile` n'y entre
  // pas. La plaquette, dont le matériau est en tout point celui du fût,
  // héritait donc du shader du fût — grain compris. Relevé à l'écran : la
  // tête était piquée comme le reste, alors que son `onBeforeCompile` ne
  // posait aucun grain. La clé le dit maintenant.
  material.customProgramCacheKey = () =>
    forge ? 'drill-forge' : grain ? 'drill-grain' : 'drill-plain'

  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, cavityUniforms, grainUniforms)
    // Propre au maillage, lui : il ne va pas dans le lot commun.
    shader.uniforms.uGrainUnit = { value: unit }

    if (forge) {
      Object.assign(shader.uniforms, forgeUniforms)
      // Deux avancements, et c'est tout le propos du décalage : la pièce
      // noircit d'abord, ses taillants s'allument ensuite.
      shader.uniforms.uForge = forge.noir
      shader.uniforms.uForgeFeu = forge.feu
      // L'emprise du maillage, dans son propre repère : le front de chauffe
      // s'y mesure, donc il suit la pièce quelle que soit son échelle.
      shader.uniforms.uForgeCenter = { value: sphere?.center ?? new THREE.Vector3() }
      shader.uniforms.uForgeReach = { value: sphere?.radius || 1 }
    }

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        '#include <common>\nattribute float aCavity;\nattribute float aRidge;\n' +
          'varying float vCavity;\nvarying float vRidge;\nvarying vec3 vLocal;',
      )
      .replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\nvCavity = aCavity;\nvRidge = aRidge;\nvLocal = position;',
      )

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        '#include <common>\nuniform float uCavity;\nuniform float uCavityContrast;\n' +
          'uniform float uCavityRough;\nuniform float uEdge;\nuniform float uEdgePower;\n' +
          'uniform float uEdgeWidth;\nuniform vec3 uEdgeColor;\n' +
          'uniform float uGrain;\nuniform float uGrainBump;\nuniform float uGrainScale;\n' +
          'uniform float uGrainTint;\nuniform float uGrainUnit;\n' +
          'varying float vCavity;\nvarying float vRidge;\nvarying vec3 vLocal;\n' +
          (forge
            ? 'uniform float uForge;\nuniform float uForgeFeu;\n' +
              'uniform vec3 uForgeCenter;\nuniform float uForgeReach;\n' +
              'uniform float uForgeGrainScale;\nuniform float uForgeGrainBump;\n' +
              'uniform float uForgeGrainRough;\n' +
              'uniform vec3 uForgeEdge;\nuniform float uForgeGlow;\nuniform float uForgeWidth;\n' +
              'uniform float uForgeHalo;\nuniform float uForgeWarm;\nuniform float uForgeSeuil;\n'
            : '') +
          (grain ? GRAIN_GLSL : ''),
      )
      .replace(
        '#include <map_fragment>',
        `#include <map_fragment>
        float cav = pow(clamp(vCavity, 0.0, 1.0), uCavityContrast);
        diffuseColor.rgb *= 1.0 - cav * uCavity;
        ${grain ? `
        // La position, en longueurs d'outil puis en cellules de bruit. Et la
        // largeur d'un pixel dans ces mêmes cellules, prise sur place : elle
        // suit la taille de la pièce à l'écran, donc la distance comme
        // l'échelle du chapitre.
        //
        // Le max des deux dérivées, et non fwidth : fwidth additionne déjà
        // les deux, et la norme d'un vec3 de sommes comptait deux fois le
        // même pas. L'empreinte sortait trois à quatre fois trop grande, et
        // l'extinction emportait un grain qui tenait encore largement le
        // pixel — à la bonne densité, il ne restait plus rien à l'écran.
        vec3 gp = vLocal * uGrainUnit * ${forge ? 'uForgeGrainScale' : 'uGrainScale'};
        float gpx = max(length(dFdx(gp)), length(dFdy(gp)));
        float grain = grainFbm(gp, gpx);
        diffuseColor.rgb *= 1.0 + grain * uGrainTint${forge ? ' * uForge' : ''};` : ''}`,
      )
      // Un fond de gorge est moins poli qu'une arête : le reflet s'y étale,
      // ce qui creuse le contraste au lieu de simplement tout noircir.
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        roughnessFactor = clamp(roughnessFactor + cav * uCavityRough, 0.0, 1.0);
        ${grain ? `
        roughnessFactor = clamp(roughnessFactor + grain * ${forge ? 'uForgeGrainRough * uForge' : 'uGrain'}, 0.0, 1.0);` : ''}`,
      )
      // Le piqué : la pente du grain, lue en espace écran, inclinée dans la
      // normale. Posé après `normal_fragment_begin`, qui est l'endroit où
      // `normal` existe et où rien ne l'a encore consommée.
      .replace(
        '#include <normal_fragment_begin>',
        `#include <normal_fragment_begin>
        ${grain ? `
        float bump = grainFbm(gp, gpx);
        normal = normalize(normal + vec3(dFdx(bump), dFdy(bump), 0.0) * ${forge ? 'uForgeGrainBump * uForge' : 'uGrainBump'});` : ''}`,
      )
      // Liseré des taillants.
      //
      // Un terme par sommet serait trop grossier : sur ce maillage CAO les
      // facettes de la tête font des dizaines de pixels, et l'arête baverait
      // sur toute la facette. On détecte donc la cassure de normale en espace
      // écran — fwidth donne un trait d'un ou deux pixels, quelle que soit la
      // densité du maillage, exactement comme sur l'enregistrement.
      //
      // vRidge ne sert plus qu'à distinguer les arêtes saillantes des coutures
      // rentrantes, qui ne s'allument pas sur la référence. Et le terme de
      // Fresnel fait que le fil s'allume surtout de biais : comme il dépend de
      // l'angle de vue, l'effet s'anime tout seul pendant que le foret tourne.
      .replace(
        '#include <opaque_fragment>',
        `vec3 edgeN = normalize(vNormal);
        float breakN = clamp(length(fwidth(edgeN)) * uEdgeWidth, 0.0, 1.0);
        float convex = mix(0.25, 1.0, clamp(vRidge * 2.0, 0.0, 1.0));
        float fres = pow(1.0 - clamp(dot(edgeN, normalize(vViewPosition)), 0.0, 1.0), uEdgePower);
        outgoingLight += uEdgeColor * (breakN * convex * mix(0.35, 1.0, fres) * uEdge);
        ${forge ? `
        // ---- La forge ----
        //
        // Le front de chauffe : une sphère qui grandit autour du centre de la
        // pièce, et qu'on dépasse d'un quart pour que les pointes finissent
        // par s'allumer elles aussi. Les deux bornes du smoothstep sont dans
        // l'ordre croissant — l'inverse est indéfini en GLSL, et c'est le
        // genre de chose qui marche sur une carte et pas sur l'autre.
        float fdist = length(vLocal - uForgeCenter) / max(uForgeReach, 1e-4);
        float fmax = uForgeFeu * 1.3;
        // La bande de transition est étroite — un quart du rayon —, et c'est
        // ce qui donne au remplissage un bord qu'on peut suivre des yeux.
        // Large, le fil s'allumait partout à la fois en montant simplement en
        // intensité : on voyait un fondu, pas une coulée.
        float front = 1.0 - smoothstep(fmax - 0.26, fmax, fdist);

        // Le fil, et ce qu'il diffuse.
        //
        // Un seuil, et non une simple puissance. La cassure de normale est
        // forte sur une arête vive, mais elle l'est aussi — en moins — sur
        // toute la courbure d'une goulotte : une puissance les éclaire
        // toutes les deux et le fil devient une large bande peinte sur le
        // flanc. Le seuil ne garde que les cassures franches, c'est-à-dire
        // les taillants, et le halo reste là pour que le trait ne soit pas
        // découpé au ciseau.
        float forgeN = clamp(length(fwidth(edgeN)) * uForgeWidth, 0.0, 1.0);
        float fil = smoothstep(uForgeSeuil, 1.0, forgeN);
        // Le halo se prend **sous** le seuil, et non sur la cassure brute :
        // il ne déborde donc que de part et d'autre du fil, au lieu de
        // s'étaler sur toute la courbure des goulottes. C'est ce terme-là qui
        // peignait les flancs en orange et faisait virer le carbure au marron.
        float halo = smoothstep(uForgeSeuil * 0.55, uForgeSeuil, forgeN);
        float braise = fil + fil * fil * 0.6 + halo * uForgeHalo;

        // Et la chauffe d'ensemble, par-dessus : la pièce rayonne derrière
        // son fil, davantage de biais que de face.
        outgoingLight += uForgeEdge * front * uForgeFeu *
          (braise * convex * uForgeGlow + uForgeWarm * mix(0.25, 1.0, fres));` : ''}
        #include <opaque_fragment>`,
      )
  }
  material.needsUpdate = true
}

/* ---------- Le foret ---------- */

// Acier poli : le .glb ne porte aucune texture, le PBR est réglé à la main.
//
// L'irisation réglée dans Blender (Layer Weight → rampe) ne traverse pas le
// glTF, qui ne transporte que des constantes PBR. On la refait ici avec
// l'irisation en couche mince de MeshPhysicalMaterial : physiquement juste, et
// comme elle est pilotée par l'angle de vue elle se concentre d'elle-même sur
// les tranches et les arêtes des hélices.
const steel = {
  color: 0x8d9298,
  metalness: 0.96,
  roughness: 0.27,
  envMapIntensity: 2.55,
  iridescence: 0.17,
  iridescenceIOR: 1.8,
  filmThickness: 160, // nm — teinte de l'irisation
}

// Deux niveaux, et pas un seul : le pivot porte la pose (position et
// inclinaison), le « spinner » la rotation du foret sur son propre axe.
// Empilés sur un même objet, les angles d'Euler feraient tourner le foret
// autour de l'axe Y du monde une fois qu'il est couché — ici l'axe reste
// celui de l'outil.
//
// Trois forets : celui de la maquette, et deux autres. Ils partagent l'acier
// — ce sont les mêmes outils — et tout le reste leur est propre : place dans
// le cadre, profondeur, échelle, pose et régime de rotation. Le foret avant
// est le plus en avant sur Z (3, contre 1,96 et 1,55) et le plus petit à
// l'échelle : c'est la perspective qui le grossit, et c'est ce qui ne laisse
// voir que sa tête. Les deux autres, plus en retrait, passent donc derrière.

// Cinq chapitres, mais quatre fiches : le héros, une section par foret, puis
// un dernier temps qui n'amène pas de texte — il en enlève.
//
// Le quatrième est la plaquette carbure : le 6 taillants sort par la gauche,
// les faisceaux reviennent au centre, et une seconde instance du 4 taillants
// entre par le coin bas-droite, où sa tête se détache du fût.
//
// Le cinquième ne présente rien de neuf, il recadre : la fiche s'en va, le
// fût quitte l'écran par la droite, la tête vient au centre, et c'est là
// seulement que les annotations se posent dessus. Deux gestes qui tenaient
// dans le même chapitre — on ouvrait la pièce et on la légendait du même
// mouvement —, et aucun des deux n'avait la place de se lire.
//
// La dernière section n'en est pas un. L'aplat jaune et sa vidéo ne sont pas
// une chorégraphie mais un bloc de page : il est dans le flux, après la
// piste de défilement, et c'est le défilement lui-même qui le fait monter
// par-dessus la scène épinglée. Rien à animer, donc rien à chapitrer.
const CHAPTERS = 5

// Combien d'entre eux portent une fiche produit. Les deux nombres étaient
// confondus tant qu'ils étaient égaux ; le dernier chapitre les sépare, et
// sans ça le relais des fiches en cherchait une cinquième.
const SPEC_SECTIONS = 4

const drills = []
const drillMaterials = [] // tous forets confondus : le GUI règle l'acier d'un bloc
const drillMeshes = []

// Ce qui n'est pas réglable : le fichier, et lequel cadence la chorégraphie.
//
// Deux entrées peuvent viser le même fichier : `carbure` est une seconde
// instance du foret 4 taillants, posée ailleurs et à une autre échelle. Elle
// ne coûte ni téléchargement ni géométrie supplémentaires — voir loadModel.
const DRILL_MODELS = {
  avant: { url: fichier('models/foret-335M2000-340.glb'), primary: true },
  fond1: { url: fichier('models/foret-335M3000.glb') },
  fond2: { url: fichier('models/foret-335M3200-540.glb') },
  carbure: { url: fichier('models/foret-335M2000-340.glb') },
}

/**
 * Le .glb, chargé une seule fois par fichier.
 *
 * Deux forets peuvent partager un modèle sans partager leur scène : le
 * clonage ne duplique que les nœuds, la géométrie restant la même mémoire
 * GPU. Ce qui se duplique, ce sont les matériaux — et c'est voulu : chaque
 * foret s'allume et s'éteint pour son propre compte.
 */
const modelCache = new Map()

function loadModel(url) {
  if (!modelCache.has(url)) {
    modelCache.set(url, new Promise((resolve) => new GLTFLoader().load(url, resolve)))
  }
  return modelCache.get(url)
}

/**
 * @param {string} key  clé dans settings.drills — c'est là que vivent tous
 *                      les réglages propres au foret, et c'est de là qu'ils
 *                      partent à l'export JSON.
 * @returns {object} l'entrée, utilisable avant même la fin du chargement
 */
function createDrill(key) {
  const cfg = settings.drills[key]
  const { url, primary = false } = DRILL_MODELS[key]

  const pivot = new THREE.Group()
  pivot.position.z = cfg.z
  scene.add(pivot)

  const spinner = new THREE.Group()
  pivot.add(spinner)

  // Masqué tant que son étape n'est pas révélée : voir la section Révélation.
  pivot.visible = false

  // `enter` est la course d'entrée au chargement, en % de viewport. Elle vit
  // sur l'entrée et non dans cfg : c'est de l'animation, elle n'a rien à faire
  // dans les réglages exportés.
  // Il n'y a pas de pendant à la sortie : les forets décoratifs ne quittent
  // plus le cadre en bougeant, ils s'éteignent sur place.
  const entry = {
    key, url, primary, cfg, pivot, spinner,
    // Celui du premier chapitre : déjà en place au repos, c'est lui qui joue
    // les trois temps de la bascule. `primary` ci-dessus cadence le
    // chargement — deux rôles différents, deux noms.
    hero: cfg.chapter === 1,
    materials: [], spin: 0, enter: 0, flat: 0, glide: 0, top: 0,
    // `reveal` est la montée du chargement, `dim` l'extinction au changement
    // de section. L'aspect du foret est leur produit : deux horloges qui ne
    // se connaissent pas, et qu'une seule écriture par image réconcilie.
    reveal: 0, dim: 1, glow: -1, gone: false, wasGone: false,
    pass: 0, axial: 0, leave: 0,
    poseRoll: 0, posePitch: 0,
    // L'éclaté : avancement, et l'angle propre de la tête — qui s'intègre
    // image par image comme `spin`, la tête tournant plus vite que le fût.
    split: 0, headSpin: 0, details: 0, final: 0, noir: 0, feu: 0,
    // L'horloge du bercement de la tête posée, en tours.
    idle: 0,
    // La forge : les matériaux de la seule plaquette, l'avancement tel que le
    // shader le lit, et la dernière valeur écrite sur la matière — pour ne
    // pas réécrire cinq propriétés à chaque image pour rien.
    headMaterials: null, forgeAt: -1,
    forge: { noir: { value: 0 }, feu: { value: 0 } },
  }
  drills.push(entry)

  loadModel(url).then((gltf) => {
    // Le clone, jamais l'original : la suite le redresse et le recentre, et
    // deux forets bâtis sur le même fichier se marcheraient dessus.
    const model = gltf.scene.clone(true)

    model.traverse((o) => {
      if (!o.isMesh) return
      o.castShadow = settings.shadows // re-synchronisé par setShadows au besoin
      o.receiveShadow = true
      drillMeshes.push(o)

      // Le loader produit du MeshStandardMaterial ; l'irisation n'existe que
      // sur MeshPhysicalMaterial, d'où la conversion.
      const m = new THREE.MeshPhysicalMaterial({
        color: steel.color,
        metalness: steel.metalness,
        roughness: steel.roughness,
        envMapIntensity: steel.envMapIntensity,
        iridescence: steel.iridescence,
        iridescenceIOR: steel.iridescenceIOR,
        iridescenceThicknessMinimum: 100,
        iridescenceThicknessMaximum: steel.filmThickness,
      })
      // La géométrie est partagée entre clones : le terme de cavité y est
      // déjà, et le recalculer coûterait pour rien.
      if (!o.geometry.getAttribute('aCavity')) computeCavity(o.geometry)
      // Le grain ne va pas sur toute la pièce : c'est le repérage de la tête,
      // plus bas, qui dira à quels matériaux le brancher. On attend donc de
      // savoir — compiler deux fois le même shader coûterait pour rien.
      // Départ au noir : sur un métal la couleur de base est la réflectance,
      // donc un foret noir ne renvoie rien. Il émerge en se rallumant, sans
      // passer par la transparence — qui ferait un très mauvais effet sur une
      // pièce chromée.
      m.color.setHex(0x000000)
      m.envMapIntensity = 0
      // L'irisation est une couche mince : elle colore même une base noire, et
      // le foret virerait au bleu-violet le temps de la montée. Elle monte avec
      // le reste.
      m.iridescence = 0
      o.material.dispose()
      o.material = m
      entry.materials.push(m)
      drillMaterials.push(m)
    })

    // Debout : on redresse selon l'axe le plus long du modèle brut.
    const raw = new THREE.Box3().setFromObject(model).getSize(new THREE.Vector3())
    if (raw.x > raw.y && raw.x >= raw.z) model.rotation.z = -Math.PI / 2
    else if (raw.z > raw.y) model.rotation.x = Math.PI / 2

    const box = new THREE.Box3().setFromObject(model)
    const size = box.getSize(new THREE.Vector3())
    model.position.sub(box.getCenter(new THREE.Vector3()))

    // Le modèle est redressé le long de l'axe Y local : c'est donc autour de
    // Y, à l'intérieur du spinner, que « fraise » le foret.
    spinner.add(model)
    spinner.scale.setScalar(1 / Math.max(size.x, size.y, size.z))
    applyDrillScale(entry)

    // Qui est la tête, et qui est le fût. Repéré pour tous les forets, pas
    // seulement pour celui qui s'ouvre : c'est de là que vient le partage des
    // matières — la plaquette est un carbure rectifié, le fût un acier brut
    // de forge, et les deux n'ont pas le même grain.
    const parts = splitParts(entry, model)
    for (const m of parts.fut) applyCavity(m.material, true, m.unit)

    // La forge ne va que sur la pièce qu'on légende : elle coûte un second
    // programme, et les trois forets du décor n'en ont aucun usage.
    entry.headMaterials = parts.tete.map((m) => m.material)
    for (const m of parts.tete) {
      // La géométrie est partagée entre les deux instances du même fichier :
      // la sphère englobante est calculée une fois pour les deux.
      if (!m.mesh.geometry.boundingSphere) m.mesh.geometry.computeBoundingSphere()
      // Le grain n'est compilé que sur la pièce qui forge : ailleurs la
      // plaquette est un carbure rectifié, et elle doit le rester.
      applyCavity(
        m.material, !!cfg.eclate, m.unit,
        cfg.eclate ? entry.forge : null,
        m.mesh.geometry.boundingSphere,
      )
    }

    // L'éclaté : la tête se détache du fût. Monté seulement pour le foret
    // qui en a l'usage — c'est un remaniement de la hiérarchie, et il n'y a
    // aucune raison de l'imposer aux trois autres.
    if (cfg.eclate) rigSplit(entry, parts, size.y)

    // Le premier foret cadence la chorégraphie ; les suivants, plus lourds,
    // ne doivent pas la retenir — ils s'allument à leur arrivée, à leur tour.
    if (primary) markLoaded('model')
    onLoaded('model', () => igniteDrill(entry))
  })

  return entry
}

/* ---------- La tête et le fût ----------

   Le .glb vient de l'assemblage CAO et en garde les pièces : le corps
   hélicoïdal, la queue, et la plaquette carbure à son bout. Des maillages
   distincts, donc des objets qu'on peut traiter séparément — rien à
   découper, il suffit de les reprendre par le bon bout.

   La tête n'est pas nommée en dur : on prend le maillage le plus avancé sur
   l'axe de l'outil. C'est la définition de la tête, et elle vaut pour les
   trois fichiers — qui nomment la leur chacun à sa façon.

   Ce partage sert deux fois : la matière, parce que la plaquette est un
   carbure rectifié et le fût un acier brut de forge, et — pour le seul foret
   qui s'ouvre — l'éclaté.                                                   */

const SPLIT_CENTER = new THREE.Vector3()
const SPLIT_BOX = new THREE.Box3()
const SPLIT_MAT = new THREE.Matrix4()
const SPLIT_POS = new THREE.Vector3()
const SPLIT_QUAT = new THREE.Quaternion()
const SPLIT_SCALE = new THREE.Vector3()

/**
 * Les maillages du foret, rangés en tête et fût.
 *
 * Les mesures sont prises dans le repère du spinner, où l'axe de l'outil est
 * Y : c'est le seul endroit où « le plus avancé » a un sens.
 */
function splitParts(entry, model) {
  const { spinner } = entry
  spinner.updateWorldMatrix(true, true)

  const { pivot } = entry
  pivot.updateWorldMatrix(true, true)
  SPLIT_MAT.copy(pivot.matrixWorld).invert()

  const meshes = []
  model.traverse((o) => {
    if (!o.isMesh) return
    SPLIT_BOX.setFromObject(o)

    // Combien vaut une unité de géométrie, en longueurs d'outil — le pivot
    // étant le repère où le foret mesure 1.
    //
    // Ça ne se déduit pas de l'échelle du spinner : entre l'attribut de
    // position et le modèle il y a toute la chaîne des nœuds de l'assemblage
    // CAO, et l'un des trois fichiers y porte un facteur 0,01. Pris sur la
    // seule échelle du spinner, le grain partait quarante fois trop fin sur
    // ce foret-là — sous le pixel, donc invisible après extinction. On lit
    // donc la chaîne entière, telle qu'elle est.
    SPLIT_SCALE.setScalar(1)
    o.updateWorldMatrix(true, false)
    SPLIT_MAT.clone().multiply(o.matrixWorld).decompose(SPLIT_POS, SPLIT_QUAT, SPLIT_SCALE)

    meshes.push({
      mesh: o,
      material: o.material,
      unit: SPLIT_SCALE.x,
      bout: spinner.worldToLocal(SPLIT_BOX.max.clone()).y,
      centre: spinner.worldToLocal(SPLIT_BOX.getCenter(SPLIT_CENTER).clone()).y,
    })
  })

  const tete = meshes.reduce((a, b) => (b.centre > a.centre ? b : a), meshes[0])
  return { tete: [tete], fut: meshes.filter((m) => m !== tete) }
}

/* ---------- L'éclaté ----------

   Trois groupes, et l'origine de chacun choisie pour ce qu'il a à faire :

   — celle de la tête est posée sur **sa pointe**, pas sur son centre. Le
     grossissement la creuse donc vers l'arrière au lieu de la pousser vers
     l'œil : la pointe, elle, ne bouge pas d'un pixel, et c'est elle que
     toute la chorégraphie cadre depuis le début. Centrée, une tête cinq fois
     plus grosse serait venue traverser le plan rapproché de la caméra ;
   — celle du fût reste à l'origine du modèle : il n'a qu'à reculer.

   Et surtout, la tête sort du spinner. Elle est désormais accrochée au pivot,
   par un groupe de visée posé sur ce même point : il peut ainsi l'incliner
   vers le curseur sans que cette inclinaison parte en vrille avec la rotation
   de l'outil. Le régime propre de la tête redescend d'un cran, sur le groupe
   intérieur, où il reprend exactement celui du spinner augmenté du sien —
   tête rattachée ou non, l'outil tourne d'un seul tenant tant qu'il est
   fermé.                                                                    */

function rigSplit(entry, parts, length) {
  const { pivot, spinner } = entry
  if (!parts.fut.length) return // un seul bloc : rien à séparer

  const tete = parts.tete[0]

  // Le groupe de visée reprend l'échelle du spinner, qu'il ne traverse plus,
  // et se pose sur la pointe de la tête — ramenée dans le repère du pivot.
  const headAim = new THREE.Group()
  headAim.scale.copy(spinner.scale)
  headAim.position.set(0, tete.bout * spinner.scale.y, 0)
  pivot.add(headAim)

  const headPivot = new THREE.Group()
  headPivot.rotation.y = spinner.rotation.y
  headAim.add(headPivot)
  // `attach`, pas `add` : la tête garde la place qu'elle occupe, et ce sont
  // les groupes qui s'interposent. Son parent CAO porte une rotation et une
  // échelle propres — les reprendre à la main serait les recalculer pour rien.
  headPivot.attach(tete.mesh)

  // Le fût sort du spinner lui aussi, et pour la même raison que la tête :
  // au dernier chapitre il quitte l'écran par la droite, et « la droite » ne
  // veut rien dire à l'intérieur d'un groupe qui tourne — l'écart décrirait
  // un cône. Son groupe de sortie est donc sous le pivot, et la rotation
  // propre redescend d'un cran, où elle reprend celle du spinner.
  const shaftAim = new THREE.Group()
  shaftAim.scale.copy(spinner.scale)
  pivot.add(shaftAim)

  const shaftPivot = new THREE.Group()
  shaftPivot.rotation.y = spinner.rotation.y
  shaftAim.add(shaftPivot)
  for (const m of parts.fut) shaftPivot.attach(m.mesh)

  // L'emprise de la tête dans son propre repère : c'est l'unité dans
  // laquelle les points d'annotation sont donnés — ±1, ses bords.
  //
  // Prise sur les sommets, et non sur l'emprise monde ramenée ici. Le nœud
  // CAO de la plaquette porte sa propre rotation : l'emprise monde est déjà
  // une majoration, et la rebasculer dans le repère de la tête la majore une
  // seconde fois. Mesuré, ±1 tombait à 520 px du centre pour une pièce qui en
  // fait 205 — les points donnés en coordonnées normalisées atterrissaient
  // deux fois trop loin, hors de la pièce.
  headPivot.updateWorldMatrix(true, true)
  tete.mesh.updateWorldMatrix(true, false)
  SPLIT_MAT.copy(headPivot.matrixWorld).invert().multiply(tete.mesh.matrixWorld)

  const pos = tete.mesh.geometry.getAttribute('position')
  SPLIT_BOX.makeEmpty()
  for (let i = 0; i < pos.count; i++) {
    SPLIT_BOX.expandByPoint(SPLIT_POS.fromBufferAttribute(pos, i).applyMatrix4(SPLIT_MAT))
  }
  entry.headBox = {
    centre: SPLIT_BOX.getCenter(new THREE.Vector3()),
    demi: SPLIT_BOX.getSize(new THREE.Vector3()).multiplyScalar(0.5),
  }

  entry.headAim = headAim
  entry.headPivot = headPivot
  entry.shaftAim = shaftAim
  entry.shaftPivot = shaftPivot
  // La longueur de l'outil dans ce repère : l'écart du fût s'exprime en
  // longueurs de foret, pas en unités de modèle, pour rester lisible dans le
  // réglage comme d'un fichier à l'autre.
  entry.splitLength = length
  applySplit(entry)
}

const SHAFT_DIR = new THREE.Vector3()
const SHAFT_QUAT = new THREE.Quaternion()
const LOOK_TARGET = new THREE.Vector3()
const LOOK_RAY = new THREE.Vector3()
const LOOK_QUAT = new THREE.Quaternion()
const LOOK_PARENT = new THREE.Quaternion()
const LOOK_HEAD = new THREE.Vector3()

// Le bercement de la tête posée : voir la fin d'applySplit.
const TAU = Math.PI * 2
const IDLE_EULER = new THREE.Euler()
const IDLE_QUAT = new THREE.Quaternion()

/**
 * L'éclaté à l'instant t. `entry.split` va de 0 — l'outil d'un seul tenant —
 * à 1, la tête seule en gros plan, le fût parti derrière elle.
 */
function applySplit(d) {
  if (!d.headPivot) return
  const e = d.cfg.eclate
  const t = d.split

  // La tête grossit sur place, autour de sa pointe, et tourne un peu plus
  // vite que le reste : c'est ce décalage de régime qui dit qu'elle s'est
  // détachée. Fermée, elle reprend le régime du spinner à l'identique.
  d.headPivot.scale.setScalar(lerp(1, e.echelle, t))
  d.shaftPivot.rotation.y = d.spinner.rotation.y

  // La tête s'arrête sur un angle **choisi**, pas sur celui où le
  // ralentissement l'a laissée.
  //
  // Sans ça la pose finale dépendait de la vitesse à laquelle on avait
  // scrollé : les cinq points atterrissaient chaque fois ailleurs, et aucune
  // disposition d'étiquettes ne pouvait éviter les croisements. Un plan
  // d'annotation se compose, il ne se tire pas au sort. Par le plus court
  // chemin, donc sans retour en arrière visible.
  //
  // Et une fois posée, elle respire : un très lent aller-retour autour de cet
  // angle d'arrêt. Une pièce parfaitement immobile se lit comme une image —
  // le relief ne se donne que quand la lumière glisse dessus.
  //
  // Borné, et c'est une contrainte et non une précaution : chacun des cinq
  // points est projeté depuis la géométrie, image par image. Trop d'amplitude
  // et ils passent derrière la pièce l'un après l'autre, filets au travers.
  // Quelques degrés suffisent à faire courir les reflets sur les taillants.
  d.headPivot.rotation.y =
    lerpAngle(d.spinner.rotation.y + d.headSpin, e.arret, d.final) +
    Math.sin(d.idle * TAU) * e.berceau * d.details

  // Le fût recule le long de l'axe — la visée venue avec l'éclaté ayant
  // couché cet axe sur le rayon visuel, c'est droit vers le fond. L'écart
  // est en longueurs d'outil, et dans le repère du pivot l'outil mesure 1 :
  // il s'écrit donc tel quel.
  d.shaftAim.position.set(0, -t * e.ecart, 0)

  // Puis, au dernier chapitre, il s'en va par la droite de l'écran. La
  // direction est prise dans le monde et ramenée dans le repère du pivot :
  // celui-ci porte la pose de l'outil, et « à droite » n'y est pas une
  // direction d'axe.
  if (d.final > 0) {
    d.pivot.getWorldQuaternion(SHAFT_QUAT)
    SHAFT_DIR.set(1, 0, 0).applyQuaternion(SHAFT_QUAT.invert())
    d.shaftAim.position.addScaledVector(SHAFT_DIR, d.final * e.sortie)
  }

  // ---- La tête regarde le curseur ----
  //
  // Le reste de la scène suit le curseur en s'inclinant un peu : c'est une
  // respiration, et elle s'éteint justement quand on se met à regarder une
  // pièce de près. Ici c'est l'inverse — la tête est seule à l'écran, face à
  // nous, et c'est elle qu'on manipule du regard.
  //
  // Le point visé est l'œil, décalé de ce que le curseur a parcouru : au
  // centre la tête pointe droit sur l'utilisateur, et elle s'en écarte du
  // côté où va le curseur. `suivi` est le bras de levier de ce décalage, en
  // demi-largeurs de cadre.
  //
  // La visée est portée par un groupe **hors du spinner** : posée à
  // l'intérieur, elle aurait tourné avec l'outil, et la tête aurait décrit un
  // cône au lieu de se tenir inclinée.
  LOOK_TARGET.set(
    camera.position.x + current.x * viewWidth * 0.5 * e.suivi,
    camera.position.y + current.y * viewHeight * 0.5 * e.suivi,
    camera.position.z,
  )

  d.headAim.getWorldPosition(LOOK_HEAD)
  LOOK_RAY.subVectors(LOOK_TARGET, LOOK_HEAD).normalize()
  LOOK_QUAT.setFromUnitVectors(AIM_UP, LOOK_RAY)
  // Du monde au repère du pivot : c'est là que vit la rotation du groupe.
  d.pivot.getWorldQuaternion(LOOK_PARENT)
  LOOK_QUAT.premultiply(LOOK_PARENT.invert())

  // Fermé, la tête ne vise rien : elle est dans l'axe de son fût. Elle ne
  // prend la visée qu'en s'ouvrant.
  d.headAim.quaternion.identity().slerp(LOOK_QUAT, t)

  // Le second terme du bercement : une inclinaison, en quadrature avec le
  // roulis ci-dessus. Les deux ensemble décrivent une ellipse très lente
  // plutôt qu'un va-et-vient sur une seule ligne — c'est ce qui distingue
  // une pièce qu'on tient d'un mécanisme qui oscille. Toujours borné : les
  // deux amplitudes sont de quelques degrés.
  //
  // Posé après la visée, et en la multipliant : la visée dit où la tête
  // regarde, le bercement l'en écarte un peu. L'ordre inverse aurait fait
  // osciller le point visé, donc bercé le curseur plutôt que la pièce.
  if (d.details > 0.001) {
    const k = d.details * e.balance
    IDLE_EULER.set(Math.cos(d.idle * TAU) * k, 0, Math.sin(d.idle * TAU + 1.7) * k)
    d.headAim.quaternion.multiply(IDLE_QUAT.setFromEuler(IDLE_EULER))
  }
}

/* ---------- Lasers ----------

   Dans la maquette, les traits néon jaunes sont un SVG plat. Ici ce sont de
   vrais objets de la scène, peints juste après le béton et avant les forets :
   ils passent donc toujours derrière l'outil, qui les occulte.

   L'ordre ne vient plus de leur profondeur. Posés à z = 0,6, ils étaient
   devant le béton mais le foret de présentation, lui, s'étend de z = −18 à
   z = +3 : les faisceaux lui passaient donc devant sur toute la part de son
   corps située au-delà de 0,6. On les voyait couper l'outil en travers.

   D'où `transparent: false` : ce drapeau ne décide pas du mélange — c'est
   `blending` qui s'en charge, et l'additif reste entier — mais de la liste
   de rendu. Hors de la passe transparente, qui vient après tous les opaques,
   les faisceaux retrouvent un `renderOrder` qui compte, et se placent entre
   le mur et les forets. Sans écrire la profondeur, pour ne rien occulter.

   Chaque faisceau est un quad en mélange additif. La coupe transversale est
   une somme de trois gaussiennes, qui reprend les trois flous empilés du SVG
   (σ 5, 20 et 30) : un cœur net presque blanc et deux halos ambrés.         */

const LASER_Z = 0.6

// Entre le mur et les forets, dans l'ordre de peinture.
const LASER_ORDER = -0.5

// La pose de repos des faisceaux, quand aucune transition n'est engagée.
const LASER_REST = { x: 0, y: 0, flip: 0, rot: 0 }

// Extrémités reprises du SVG de la maquette, ramenées en coordonnées
// normalisées (-1..1) dans le cadre du héros — c'est ce cadre, et non la
// fenêtre, qui sert de référence, exactement comme dans Figma.
const LASER_LINES = [
  { a: [0.134, -1.062], b: [1.292, 1.568] }, // « Line 11 »
  { a: [0.431, -1.328], b: [1.213, 1.254] }, // « Line 12 »
]

// Les traits sortent du cadre dans la maquette : on prolonge chaque segment
// pour qu'aucune extrémité ne soit visible à l'écran.
const LASER_OVERSHOOT = 0.8

const laserUniforms = {
  uCore: { value: new THREE.Color(0xf8ff99) },
  uGlow: { value: new THREE.Color(0xffe77a) },
  uIntensity: { value: 0 }, // rallumé par la révélation
  uCoreWidth: { value: 0.018 },
}

const laserMaterial = new THREE.ShaderMaterial({
  uniforms: laserUniforms,
  transparent: false, // voir plus haut : c'est la liste de rendu qui est en jeu
  blending: THREE.AdditiveBlending,
  depthTest: false, // peints sur le béton, quoi qu'il arrive
  depthWrite: false, // additif : deux faisceaux qui se croisent s'additionnent
  side: THREE.DoubleSide,
  toneMapped: false, // un néon doit saturer, pas être ramené par l'ACES
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform vec3 uCore;
    uniform vec3 uGlow;
    uniform float uIntensity;
    uniform float uCoreWidth;
    varying vec2 vUv;

    float gauss(float d, float w) { return exp(-(d * d) / (w * w)); }

    void main() {
      // d : distance à l'axe du faisceau, en demi-largeurs du quad.
      float d = (vUv.y - 0.5) * 2.0;

      // Les trois rayons reprennent le rapport des flous du SVG (σ 5, 20, 30)
      // rapporté à l'épaisseur du trait lui-même.
      float core  = gauss(d, uCoreWidth);
      float halo  = gauss(d, uCoreWidth * 9.0);
      float bloom = gauss(d, uCoreWidth * 15.0);

      vec3 col = uCore * core + uGlow * (halo * 0.38 + bloom * 0.13);
      float alpha = clamp(core + halo * 0.38 + bloom * 0.13, 0.0, 1.0);

      // Fondu aux deux bouts, pour que le quad n'ait pas de fin franche.
      float ends = smoothstep(0.0, 0.12, vUv.x) * smoothstep(1.0, 0.88, vUv.x);

      gl_FragColor = vec4(col * uIntensity * ends, alpha * ends);
    }
  `,
})

const laserGroup = new THREE.Group()
laserGroup.position.z = LASER_Z
scene.add(laserGroup)

const lasers = LASER_LINES.map(() => {
  const m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), laserMaterial)
  // Entre le mur (-1) et les forets (0). L'ordre ne s'hérite pas du groupe :
  // three.js lit celui de chaque objet rendu.
  m.renderOrder = LASER_ORDER
  laserGroup.add(m)
  return m
})

/**
 * Un point du cadre du héros (normalisé -1..1) vers les unités du monde, dans
 * le plan z = depth. Passer par le rectangle réel du cadre DOM plutôt que par
 * la fenêtre garantit que les lasers restent calés sur la maquette quelle que
 * soit la largeur disponible.
 */
function frameToWorld(nx, ny, rect, depth) {
  const px = rect.left + ((nx + 1) / 2) * rect.width
  const py = rect.top + ((1 - ny) / 2) * rect.height

  const ndcX = (px / window.innerWidth) * 2 - 1
  const ndcY = -((py / window.innerHeight) * 2 - 1)

  // La perspective resserre le champ à mesure qu'on s'approche de l'œil.
  const halfH = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2) * (camera.position.z - depth)
  const halfW = halfH * camera.aspect

  return new THREE.Vector2(ndcX * halfW, ndcY * halfH)
}

// Étirement courant des faisceaux, lissé image par image dans la boucle.
let laserSweep = 0

// Le rectangle du cadre, recalculé au resize seulement : layoutLasers tourne
// à chaque image, et un getBoundingClientRect par image forcerait un recalcul
// de mise en page à chaque fois.
//
// Il est déduit du repère homothétique (voir readStage) et non mesuré sur le
// DOM : les lasers appartiennent à la même composition que les forets, ils
// doivent donc suivre le même cadrage. En mise en page empilée, le cadre DOM
// devient une colonne haute et étroite — les faisceaux s'y redresseraient à
// la verticale et quitteraient les forets.
let frameRect = null

// Le cadre de la maquette dans le viewport de référence.
const REF_FRAME = { x: 57, y: 81, w: 1398, h: 638 }

function readFrameRect() {
  frameRect = {
    left: stage.left + REF_FRAME.x * stage.scale,
    top: stage.top + REF_FRAME.y * stage.scale,
    width: REF_FRAME.w * stage.scale,
    height: REF_FRAME.h * stage.scale,
  }
}

/**
 * Repositionne les faisceaux.
 *
 * `pose` est leur place du moment : glissement dans le cadre, et sens de la
 * diagonale. `flip` retourne les ordonnées — la diagonale montante devient
 * descendante, et les faisceaux prennent le cadre à contre-sens. Entre les
 * deux, le mélange les fait basculer d'un sens à l'autre.
 */
function layoutLasers(sweep = 0, pose = LASER_REST) {
  if (!frameRect) return

  const { x: dx, y: dy, flip, rot = 0 } = pose

  // Le pivot de la rotation : le centre du cadre, décalé comme les faisceaux
  // — c'est la paire entière qui tourne, d'un bloc, sans se déformer.
  //
  // La rotation se fait ici et pas dans les coordonnées du cadre : celles-ci
  // ne sont pas isotropes — une unité en x vaut 699 px de la maquette, une
  // unité en y seulement 319 —, et un angle n'y voudrait rien dire.
  const pivot = frameToWorld(dx, dy, frameRect, LASER_Z)
  const cos = Math.cos(rot)
  const sin = Math.sin(rot)
  const turn = (p) => {
    const ux = p.x - pivot.x
    const uy = p.y - pivot.y
    return p.set(pivot.x + ux * cos - uy * sin, pivot.y + ux * sin + uy * cos)
  }

  LASER_LINES.forEach((line, i) => {
    const ay = lerp(line.a[1], -line.a[1], flip)
    const by = lerp(line.b[1], -line.b[1], flip)
    const a = turn(frameToWorld(line.a[0] - sweep + dx, ay + dy, frameRect, LASER_Z))
    const b = turn(frameToWorld(line.b[0] + dx, by + dy, frameRect, LASER_Z)) // ancre

    const dir = b.clone().sub(a)
    const len = dir.length() * (1 + LASER_OVERSHOOT * 2)
    const mid = a.clone().add(b).multiplyScalar(0.5)

    const mesh = lasers[i]
    mesh.position.set(mid.x, mid.y, 0)
    mesh.rotation.z = Math.atan2(dir.y, dir.x)
    // Largeur exprimée en fraction de la hauteur du champ, corrigée par
    // l'homothétie : le halo s'épaissit et s'affine avec la composition au
    // lieu de garder une épaisseur fixe à l'écran.
    mesh.scale.set(len, settings.laserWidth * viewHeight * stageFit(), 1)
  })
}


/* ---------- Réglages ---------- */

const settings = {
  // Rendu
  exposure: 1.15,
  pixelRatio: Math.min(window.devicePixelRatio, 2),
  // HDRI
  hdri: '512 px (391 Ko gzip)',
  envIntensity: 1.0,
  envRotation: 0,
  // Soleil
  sunIntensity: 26,
  sunColor: '#fff1dd',
  sunDistance: 2.2,
  sunDecay: 1.4,
  laziness: 0.034,
  ambientIntensity: 1.08,
  shadows: false,
  wallShadow: false,
  // Béton
  concreteColor: '#9a9a9e',
  roughness: 0.91,
  normalScale: 0.35,
  grain: 0.52,
  wallEnv: 0,
  // Le groupe : ce qui déplace, met à l'échelle et entraîne les trois forets
  // ensemble. Chaque foret y ajoute ensuite son propre écart.
  drillVisible: true,
  groupX: 147.4, // en % du viewport, voir placeDrill
  groupY: 143.3,
  groupScale: 12.32,
  // Rapprochement du centre au passage de la souris, en % de viewport. Le
  // déplacement se fait le long de la droite qui joint le foret au centre du
  // cadre : il est donc diagonal, et chaque foret a sa propre amplitude.
  parallax: 7,
  // L'acier, commun aux trois : ce sont les mêmes outils.
  drillMetalness: steel.metalness,
  drillRoughness: steel.roughness,
  drillEnv: steel.envMapIntensity,
  drillIridescence: steel.iridescence,
  drillFilmThickness: steel.filmThickness,
  // Au repos le foret fraise très doucement — c'est une respiration, pas une
  // perceuse. La vitesse vient du scroll : le geste de l'utilisateur est ce
  // qui met l'outil en charge.
  //
  // Le gain était à 26, soit vingt-sept fois la base en butée. À ce régime
  // l'hélice ne se lisait plus, elle clignotait : un geste franc la faisait
  // tourner plus vite que l'œil ne suit une arête, et la mise en charge se
  // confondait avec du bruit. Divisé par deux, le foret accélère encore
  // nettement sous le doigt, mais on voit toujours tourner un outil.
  //
  // Un seul réglage pour toute la scène : `cfg.spin` ne fait que doser foret
  // par foret autour de cette consigne commune.
  spinSpeed: 0.3,
  spinScrollBoost: 13,
  tilt: 0.04,
  // Cavité
  cavity: 0.45,
  cavityContrast: 1.8,
  cavityRough: 0.35,
  edge: 0.45,
  edgePower: 2.0,
  edgeWidth: 5,
  edgeColor: '#f0c23a',
  // Grain du fût — l'acier brut de forge, par opposition au carbure
  // rectifié de la plaquette. Voir GRAIN_GLSL.
  //
  // Préfixés `drill`, comme les autres réglages de l'acier : `grain` tout
  // court appartient déjà au béton, quelques lignes plus haut. Les deux
  // entrées se sont écrasées l'une l'autre le temps d'une version — même
  // clé, donc même valeur —, et les deux curseurs bougeaient ensemble : le
  // grain du fût ramené à zéro emportait celui du mur avec lui.
  //
  // L'équilibre des trois termes a changé — relevé à l'écran, puis reporté
  // ici depuis l'export.
  //
  // La rugosité était à zéro : sur un métal elle étale le reflet, et un fût
  // piqué mais encore brillant se lisait mieux qu'un fût dépoli. Tout
  // reposait alors sur le relief. C'est l'inverse maintenant — la rugosité
  // porte le grain, le relief n'en fait plus que la moitié. Un fût de forge
  // n'est pas une pièce bosselée, c'est une pièce dont le poli est inégal :
  // c'est bien à la rugosité de le dire, et au relief de l'appuyer.
  drillGrain: 0.83,
  drillGrainBump: 0.53,
  // Finesse, en cellules de bruit par longueur d'outil — et non plus par
  // unité de maillage, qui n'est pas la même d'un fichier à l'autre. Plus
  // bas, le bruit ne fait plus un grain mais des plaques, et l'acier a l'air
  // sali plutôt que brut. Resserré d'autant que le grain mord davantage.
  drillGrainScale: 2850,
  // L'inégalité de réflectance : un acier de forge n'a pas la même pureté
  // d'un point à l'autre.
  drillGrainTint: 0.43,

  // ---- La forge de la plaquette légendée ----
  //
  // La matière d'un carbure qu'on a poussé : noircie, dépolie, et moins
  // métallique — un dépôt de suie ne réfléchit plus comme un carbure
  // rectifié. Le fil incandescent, lui, est dans forgeUniforms : il vit dans
  // le shader, pas dans le matériau.
  forge: {
    // Noir franc, et non un gris sombre : la plaquette doit se découper sur
    // le béton, pas s'y fondre.
    base: '#050506',
    // Diélectrique, et poli. Un noir métallique n'a pas de reflet blanc — sur
    // un métal la couleur de base *est* la réflectance, donc un métal noir ne
    // renvoie rien du tout. Ramenée à zéro, la métallicité rend au carbure
    // son éclat spéculaire, qui reste blanc quelle que soit la couleur de
    // base. C'est ce qui donne la brillance de la référence.
    metal: 0,
    rough: 0.34,
    env: 0.85,
    // Part du temps de la forge que prend le noircissement. Au-delà, les
    // taillants s'allument. Un peu moins de la moitié : le noir doit être
    // posé quand le premier fil paraît, sinon les deux se confondent.
    decalage: 0.45,
    // Constante de temps du noircissement, en secondes.
    noircissement: 0.3,
    // Constante de temps du remplissage des arêtes, en secondes : le temps
    // que met la coulée à rejoindre la consigne du défilement. Voir la
    // boucle — c'est un amortissement, pas une animation autonome.
    remplissage: 0.9,

    // ---- Le fil incandescent ----
    //
    // Il vit dans le shader, mais ses réglages vivent ici : un uniforme
    // n'est pas dans `settings`, donc il ne partirait pas à l'export.
    filColor: '#ffc21a',
    // Au-delà de 1 le fil sature, et c'est voulu : une arête chauffée est
    // plus lumineuse que tout ce qui l'entoure.
    filGlow: 2.2,
    // Largeur, en multiples de la cassure de normale par pixel. Plus large
    // que le liseré des taillants : ce n'est plus un reflet sur une arête,
    // c'est de la matière qui rayonne.
    filWidth: 7,
    // Au-delà de quelle cassure c'est un taillant, et en deçà une simple
    // courbure. Sans ce seuil, le fil devient une large bande peinte sur le
    // flanc des goulottes, et le carbure vire au marron.
    filSeuil: 0.55,
    filHalo: 0.3,
    // La chauffe d'ensemble, à zéro : même faible, elle teinte toute la
    // pièce et le noir profond devient un marron tiède. Le réglage reste là
    // pour qui voudrait la braise d'ensemble de la référence.
    chauffe: 0,

    // ---- Le grain du carbure noirci ----
    //
    // Même bruit que celui des fûts, mais des valeurs **absolues** et non un
    // facteur sur les leurs. Elles s'en déduisaient, et c'était un piège :
    // retoucher la finesse du fût dans le GUI déplaçait silencieusement
    // celle de la plaquette, qui n'a aucune raison de suivre.
    //
    // Plus large que le fût (1566 contre 2850 cellules par longueur d'outil),
    // et ce n'est pas une erreur : la plaquette est vue bien plus près, donc
    // à densité égale ses cellules tombent sous le pixel et l'atténuation par
    // octave les emporte. Pour la même taille apparente, le grain doit être
    // plus large sur la pièce.
    grainScale: 1566,
    grainBump: 1.15,
    // L'essentiel du grain passe par la rugosité, et non par la teinte : sur
    // une base presque noire, moduler la couleur diffuse ne se voit pas.
    // C'est le reflet qu'il faut casser.
    grainRough: 0.45,
  },

  // Les trois forets, chacun indépendant de l'autre. x et y sont des écarts
  // au groupe, en % du viewport ; scale un facteur sur l'échelle du groupe ;
  // spin et parallax des facteurs sur la rotation et le rapprochement
  // communs. Les poses ne sont plus identiques : trois outils réellement
  // posés se lisent mieux que trois copies d'un seul.
  // `chapter` est la section où le foret tient la vedette : il y arrive
  // pendant ce chapitre, et s'en va pendant le suivant. Celui du chapitre 1
  // est à part — c'est lui qui est déjà là au repos, et qui joue les trois
  // temps de la bascule ; les autres arrivent par la droite, déjà dans l'axe.
  //
  // `vue` est sa place une fois de face, dans le même vocabulaire que les
  // stations : pointe en % du repère, profondeur du pivot, échelle relative.
  //
  // `stacked` est la pose de rechange des appareils verticaux : sous 900px la
  // diagonale de la maquette n'a plus la place de se déployer, les trois
  // outils se redressent et s'étalent en éventail au bas de l'écran, pointes
  // en l'air. x, y et scale s'y lisent dans le même repère de référence.
  drills: {
    avant: {
      visible: true, chapter: 1,
      x: 3.5, y: 9, z: 3, scale: 0.65,
      pitch: 0.418407346410207, roll: 1.00840734641021, yaw: 0.738407346410207,
      spin: 1, parallax: 1,
      stacked: { x: 89, y: 142.5, scale: 0.4, pitch: 0.1, roll: 0.08 },
      vue: { x: 33.012, y: 47.973, z: -0.46, scale: 0.8, pitch: -1.586, roll: -2.971 },
      vueStacked: { x: 78, y: 65, z: -0.46, scale: 1.09, pitch: -1.586, roll: -2.971 },
    },
    fond1: {
      visible: true, chapter: 2,
      x: -17, y: -4.5, z: 1.96, scale: 0.64,
      pitch: 0.468407346410207, roll: 1.14840734641021, yaw: 1.94,
      spin: 1.76, parallax: 0.62,
      stacked: { x: 76.5, y: 143.5, scale: 0.5, pitch: 0.12, roll: 0.2 },
      vue: { x: 69, y: 48.25, z: -7.36, scale: 1.73, pitch: -1.586, roll: 2.919 },
      vueStacked: { x: 75, y: 65, z: -2.5, scale: 1.38, pitch: -1.586, roll: 2.919 },
    },
    fond2: {
      visible: true, chapter: 3,
      x: -14.5, y: -24.5, z: 1.55, scale: 0.68,
      pitch: 0.408407346410207, roll: 0.868407346410207, yaw: 3.41,
      spin: 1.56, parallax: 1.8,
      stacked: { x: 73.5, y: 130.5, scale: 0.45, pitch: 0.15, roll: 0.34 },
      // Le texte de cette section est à droite : le foret repasse donc à
      // gauche, et son axe vise la caméra depuis ce côté-là — d'où le roll
      // de signe opposé à celui de la section précédente.
      vue: { x: 33, y: 48.25, z: -7.36, scale: 1.73, pitch: -1.586, roll: -2.909 },
      vueStacked: { x: 30, y: 65, z: -2.5, scale: 1.40, pitch: -1.586, roll: -2.909 },
    },
    // La plaquette carbure. Seconde instance du 4 taillants — même fichier,
    // autre rôle : il revient en gros plan, de biais, pour qu'on lise la
    // plaquette elle-même et non la silhouette de l'outil.
    //
    // `decor: false` : il n'appartient pas au visuel d'accueil. Les trois
    // autres y sont posés en fond perdu et s'éteignent en le quittant ; lui
    // n'existe qu'à partir de son chapitre. Sa pose ci-dessous n'est donc
    // qu'un point de départ hors cadre, pas une place dans la composition.
    //
    // `aim: false` : les forets du rail alignent leur axe sur le rayon visuel
    // pour ne montrer que leur tête pendant la traversée. Celui-ci arrive de
    // biais et c'est tout le propos — la visée lui redresserait l'axe vers
    // l'œil et effacerait l'inclinaison de la maquette. Il entre par le coin,
    // en diagonale : sa trajectoire ne traverse pas le cadre, elle y entre.
    carbure: {
      visible: true, chapter: 4, decor: false, aim: false, settle: true,
      x: 150, y: 150, z: 1.55, scale: 0.6,
      pitch: 0.441, roll: 0.919, yaw: 0.9,
      spin: 1.2, parallax: 0,
      stacked: { x: 150, y: 150, scale: 0.6, pitch: 0.441, roll: 0.919 },
      // Le coin supérieur droit, hors cadre : il descend vers sa place au
      // lieu de monter dessus. Le corps traîne en bas à droite de la pointe —
      // c'est le sens de son axe —, donc il suit la pointe par l'extérieur du
      // cadre au lieu de le balayer.
      entree: { x: 158, y: -62 },
      entreeStacked: { x: 170, y: -75 },
      // La pointe sort de l'écran de 15°, le corps fuit derrière : on voit
      // l'outil presque de profil, mais pointé vers nous. C'est ce qui
      // distingue le gros plan du passage en travers.
      //
      // L'angle ne peut pas monter beaucoup plus. La longueur se traduit
      // alors en profondeur, et à cette échelle la queue repasse derrière
      // l'œil : mesuré à 30° de fuite, elle atteignait z = +5,7 pour une
      // caméra à z = 6, et la projection explosait. Ici la queue reste à
      // z = −9, la pointe à z = −3.
      vue: { x: 57, y: 52.1, z: -6, scale: 2.6, pitch: 0.441, roll: 0.919 },
      vueStacked: { x: 50, y: 58, z: -6, scale: 2.98, pitch: 0.441, roll: 0.919 },
      // L'éclaté, dernier temps de la section — et de la page. Le foret
      // arrive de biais, puis sa tête se détache, se retourne vers l'œil et
      // grossit : on finit sur la plaquette elle-même, qui est le sujet.
      //
      // `depuis` est aussi la fin de l'arrivée : les deux temps se suivent
      // dans la même course de défilement, sans station intermédiaire — la
      // section 4 est la dernière, il n'y a plus de chapitre à lui donner.
      // Le reste de la course lui sert donc de second temps.
      eclate: {
        // L'ouverture prend un peu moins de la moitié de la course du
        // chapitre. Sur une fenêtre plus courte elle était juste : elle
        // tenait dans le défilement, mais on la voyait s'ouvrir d'un coup au
        // lieu de s'ouvrir.
        depuis: 0.52,
        // Écart du fût, en longueurs de foret. Il ne s'agit pas de l'envoyer
        // au loin : il lui suffit de dégager la tête, et de rester assez près
        // pour qu'on lise les deux pièces d'un même outil. Plus loin, relevé
        // à l'écran, il se réduisait à une vis posée dans le coin.
        ecart: 0.33,
        echelle: 1.35,
        // Part de visée : 1 alignerait l'axe pile sur le rayon visuel, et le
        // fût disparaîtrait **exactement** derrière la tête — l'éclaté ne se
        // lirait plus, on verrait une tête seule. Un peu en deçà, l'outil
        // reste pointé sur nous mais de trois quarts : le fût s'échappe sur
        // le côté, et c'est l'écart entre les deux pièces qu'on voit.
        visee: 0.82,
        // La place de la pointe une fois la tête ouverte. Elle descend et
        // passe à droite : la tête s'étalant vers l'arrière de l'outil, elle
        // débordait du cadre par le haut si la pointe restait où l'arrivée
        // l'avait posée.
        cadre: { x: 60, y: 66 },
        // Les deux recadrages ont leur pendant empilé, comme `vueStacked` :
        // la bande du bas est plus étroite et plus haute que la colonne de
        // droite, la pièce y vient au milieu et y prend plus de place.
        cadreStacked: { x: 47, y: 78 },
        // Bras de levier du suivi du curseur, en demi-largeurs de cadre :
        // c'est de combien le point visé s'écarte de l'œil quand le curseur
        // va au bord. À 0 la tête pointe droit sur l'utilisateur et ne bouge
        // plus.
        suivi: 0.5,
        // ---- Le dernier temps : la pièce seule ----
        //
        // La place de la pointe et l'échelle une fois la fiche partie et le
        // fût sorti. Mêmes mesures que `vue` et `cadre`, mêmes unités.
        plein: { x: 50.7, y: 72, z: -6, scale: 2.25 },
        pleinStacked: { x: 49.5, y: 67.5, z: -6, scale: 2.95 },
        // De combien le fût s'en va vers la droite de l'écran, en longueurs
        // d'outil. Assez pour qu'il ait entièrement quitté le cadre avant que
        // les annotations ne paraissent.
        sortie: 2.6,
        // L'angle sur lequel la tête se pose pour être légendée : c'est lui
        // qui fixe où tombent les cinq points, donc la composition entière
        // des annotations. Relevé en cherchant la pose où les quatre bras
        // s'écartent le mieux autour du centre.
        arret: 1.05,
        // Tours par seconde que la tête prend **en plus** du spinner, à
        // pleine ouverture.
        tours: 0.06,
        // Ce qu'il reste du régime de l'outil une fois la tête ouverte.
        frein: 0.25,
        // ---- Le bercement de la pièce posée ----
        //
        // Une fois légendée, la tête ne s'immobilise pas tout à fait : elle
        // décrit très lentement une ellipse autour de sa pose d'arrêt. Le
        // relief d'une pièce chromée ne se donne que quand la lumière glisse
        // dessus — à l'arrêt complet, on regarde une image.
        //
        // Les deux amplitudes sont en radians, et elles sont petites par
        // nécessité : les cinq points d'annotation sont projetés depuis la
        // géométrie à chaque image, et une pièce qui tourne trop les fait
        // passer derrière elle l'un après l'autre.
        berceau: 0.075, // roulis, autour de l'axe de l'outil — 4,3°
        balance: 0.035, // inclinaison, en quadrature — 2°
        berceauDuree: 11, // secondes par aller-retour complet

      },
    },
  },


  // Transition au scroll. Le fond et les lasers ne bougent pas : seuls les
  // forets de fond se redressent (pitch et roll ramenés à zéro) puis montent
  // hors du cadre, le long de leur propre axe une fois debout.
  // Pixels de défilement par chapitre. La course en compte deux : le héros
  // vers la section 2, puis la section 2 vers la section 3.
  // Doublé et quelques au passage au défilement réel. À 900 px, un seul
  // geste de trackpad traversait un chapitre entier : la chorégraphie était
  // juste, mais on ne la voyait pas — elle défilait. Le nombre ne décrit pas
  // une durée mais une distance de geste, et c'est de cela qu'il s'agit.
  transitionRange: 2000,
  // Pixels de pause au début de chaque chapitre : après une station, le
  // défilement ne fait d'abord rien avancer. Avec la part scrubée avant
  // bascule (`transitionCommit`), c'est ce qui fixe la course morte entre
  // deux sections : 320 + 0,3 × 900 = 590 px, contre 770 auparavant. Chaque section a ainsi son temps
  // de lecture au lieu d'être survolée en passant, et le foret monte quand
  // même en régime sous le doigt — spinBoost consomme le défilement dès le
  // premier pixel. Cette pause s'ajoute à la course, elle ne la raccourcit pas.
  transitionHold: 400,
  // Part du chapitre que l'utilisateur scrube avant que la page ne bascule
  // et ne s'envole d'elle-même jusqu'à la station suivante.
  transitionCommit: 0.25,
  // Durée du vol, en secondes : c'est Lenis qui le joue, en déplaçant
  // réellement la page. Généreuse — c'est là que la chorégraphie se lit, le
  // scrub n'en montrant que le premier quart.
  transitionFlight: 2.6,
  // Nerf de la courbe du vol : la pente qu'elle atteint en son milieu, en
  // multiples de sa pente moyenne. 3 est la cubique, et c'est ce qu'elle
  // valait — une courbe en S qui part de rien, se jette au milieu, puis
  // s'arrête net. Le vol reprend un geste déjà lancé : cette relance au
  // centre est ce qui se lisait comme de la nervosité. 1,6 est à peu près la
  // sinusoïdale, la plus douce des courbes en S qui tienne encore debout.
  //
  // Puis 1,3, et la raison est dans la composition : la courbe du vol n'est
  // pas seule, elle se multiplie par celle du chapitre (`transitionPunch`) et,
  // sur la plaquette, par celle de l'éclaté. Trois S en cascade, et chacune
  // raidit le milieu de la précédente. Celle-ci est la plus en amont des
  // trois : c'est là que l'adoucissement coûte le moins cher en lisibilité.
  transitionPunchFlight: 1.3,
  // Souplesse de l'approche : part de l'écart restant rattrapée à chaque
  // image. Plus c'est bas, plus la transition se pose longuement sur sa
  // station au lieu d'y arriver franchement.
  //
  // Léger, maintenant que l'inertie vient de Lenis : ce lissage-ci ne sert
  // plus qu'à ne pas sauter d'une image à l'autre. Empilé sur celui de
  // Lenis, un lissage appuyé se lirait comme un retard — la page a bougé, la
  // scène suit.
  transitionEase: 0.2,
  // Nerf de la courbe : la pente qu'elle atteint en son milieu. Bas, le
  // mouvement est égal et posé ; haut, il s'élance au centre et se pose plus
  // doucement aux deux bouts. 3 retrouve la cubique d'origine.
  transitionPunch: 2.4,
  // Nerf des trois temps de l'éclaté — voir eclateEase. Plus doux que la
  // chorégraphie commune : ouvrir une pièce n'est pas la faire glisser.
  eclatePunch: 1.5,
  // Fenêtre d'extinction des forets décoratifs, en part du premier chapitre.
  // Tôt et court : ils libèrent le cadre pour la bascule du héros.
  decorFadeFrom: 0.06,
  decorFadeTo: 0.42,

  // Les deux stations de la chorégraphie, relevées à l'écran avec le bouton
  // « copier la transform du moment » plutôt que calculées : c'est l'œil qui
  // décide d'un cadrage, pas une formule.
  //
  // `x` et `y` sont la place de la **pointe** dans le viewport de référence —
  // c'est elle qu'on suit du regard, pas le centre de l'outil. `z` est la
  // profondeur du pivot, et `scale` son échelle relative au groupe, dans le
  // même vocabulaire que les poses.
  //
  // Les valeurs empilées sont dérivées des larges, faute de relevé sur un
  // écran haut : même pose, recentrée dans la bande du bas.
  // Ce qui est commun à tous les chapitres : la station couchée du foret du
  // héros, et les deux abscisses par lesquelles on sort et on entre. La place
  // d'arrivée, elle, est propre à chaque foret — voir `vue` ci-dessus.
  stations: {
    large: {
      couche: { x: 37.766, y: 50.831, z: 1, scale: 0.8, pitch: -1.615, roll: 1.566 },
      sortieX: -160,
      entreeX: 145,
    },
    empile: {
      couche: { x: 85, y: 65, z: 1, scale: 0.5, pitch: -1.615, roll: 1.566 },
      sortieX: -60,
      entreeX: 180,
    },
  },
  // Fenêtre de la course de défilement où la bascule se joue. Elle démarre
  // après les forets de fond, et finit avec la course : la fiche produit a
  // besoin d'un foret déjà posé pour venir s'y accrocher.
  topFrom: 0.15,
  topTo: 1,

  // Lasers
  laserVisible: true,
  laserWidth: 0.225,
  laserIntensity: 0.76,
  laserCore: '#f8ff99',
  laserGlow: '#ffe77a',
  laserSweep: 0.3,
  // La pose des faisceaux section par section — l'indice est celui de la
  // section, 0 pour le héros. `x` et `y` les glissent dans le cadre, en
  // unités de celui-ci (2 = sa largeur) ; `flip` retourne la diagonale, qui
  // de montante devient descendante. La section 3 les prend ainsi à
  // contre-sens de la 2 : à gauche, plongeant vers la droite.
  laserPoses: [
    { x: 0, y: 0, flip: 0 },
    { x: 0.3, y: -0.42, flip: 0 },
    { x: -1.3, y: -1.15, flip: 1 },
    // Celle-ci les ramène au centre du cadre : les deux faisceaux, qui se
    // resserrent vers le haut, y dessinent un triangle.
    { x: -0.95, y: -0.1, flip: 0 },
    // Plaquette carbure : la paire se redresse et descend entre la fiche et
    // la pièce, resserrée en haut, ouverte en bas.
    //
    // Le décalage seul n'y suffisait pas. Les deux droites de la maquette
    // tombent à 44° et 34° de la verticale ; la référence les veut à 21° et
    // 8°. C'est un quart de tour de trop — d'où `rot`. Ajusté sur les quatre
    // points relevés (haut et bas de chaque faisceau), la paire tombe à 8 px
    // près de la référence, et son resserrement — 66 px en haut contre 258
    // en bas — était déjà le bon.
    { x: -0.63, y: -0.6, rot: 0.428, flip: 0 },
    // Dernier temps : la pièce prend le centre, les faisceaux lui cèdent la
    // place et se retirent dans le coin haut-gauche — là où la maquette des
    // détails les montre, en deux courtes diagonales.
    //
    // La rotation revient à zéro : à 45°, les droites de la maquette sont
    // justement celles de cette référence-là, et c'est le redressement de la
    // section précédente qu'il faut défaire. Le mouvement se joue pendant que
    // le cadre se recompose — la fiche part, le fût sort, la pièce vient au
    // centre —, donc il passe avec le reste au lieu de se voir seul.
    { x: -1.983, y: 0, rot: 0, flip: 0 },
  ],

  // ---- Les détails de la tête ----
  //
  // Le dernier temps de la quatrième section. La pièce est ouverte, elle
  // s'immobilise, et les annotations viennent s'y poser.
  //
  // Deux repères par point, et ils ne parlent pas de la même chose :
  //
  // — `point` est sur la **pièce**, en demi-emprises de la tête : (0, 0, 0)
  //   son centre, ±1 ses bords, +y vers la pointe. Il suit donc la tête quand
  //   elle grossit et quand elle se penche vers le curseur — un point posé
  //   sur un taillant y reste ;
  // — `label` est dans le **cadre**, en unités du repère de référence
  //   (1512 × 800), comme les fiches. Le texte ne bouge pas avec la pièce :
  //   il se lit, donc il tient en place.
  //
  // `cote` dit par quel coin le filet quitte l'étiquette, et de quel côté
  // celle-ci s'aligne. À droite le texte est ferré à gauche et posé par son
  // coin gauche ; à gauche, l'inverse. Une seule paire de coordonnées décrit
  // ainsi les deux cas.
  // Part du **dernier** chapitre après laquelle les annotations arrivent. Le
  // reste de sa course sert au recadrage, qui doit être fini : on ne légende
  // pas une pièce encore en mouvement.
  detailsFrom: 0.6,
  // L'ordre compte, et c'est le seul moyen d'éviter que les filets se
  // croisent : si les étiquettes font le tour du cadre dans le même ordre que
  // leurs points font le tour de la pièce, deux filets ne peuvent pas se
  // rencontrer. Relevés à l'arrêt choisi, les cinq points tournent dans cet
  // ordre — taillant au nord-nord-ouest, dégagement à l'est, usure au
  // sud-sud-est, stabilisateurs au sud-ouest, et la pointe de centrage, qui
  // est au milieu de la pièce, prend la seule ouverture qui reste, à l'ouest.
  hotspots: [
    {
      titre: 'Pointe de centrage',
      texte: 'Proéminente pour un amorçage facile du trou sans risque de dérapage et sans surchauffe.',
      point: { x: 0.085, y: 0.903, z: -0.035 },
      label: { x: 520, y: 270, w: 260 },
      cote: 'gauche',
    },
    {
      titre: 'Taillant en forme de S',
      texte: 'Permettant de couper efficacement les fers à béton au lieu de ripper ou de bloquer.',
      point: { x: 0.576, y: 0.416, z: -0.585 },
      label: { x: 560, y: 70, w: 260 },
      cote: 'gauche',
    },
    {
      titre: '3 stabilisateurs latéraux',
      texte: 'Avec un positionnement à 120° assurant un forage stable et une restitution parfaite de la puissance du perforateur.',
      point: { x: -0.692, y: 0.364, z: -0.364 },
      label: { x: 520, y: 505, w: 260 },
      cote: 'gauche',
    },
    {
      titre: 'Zone de dégagement',
      texte: 'Importante entre la tête et le corps pour assurer une évacuation rapide de la poussière.',
      point: { x: 0.218, y: 0.189, z: 0.57 },
      label: { x: 1010, y: 300, w: 270 },
      cote: 'droite',
    },
    {
      titre: 'Indicateur d’usure',
      texte: 'Garantissant un trou parfaitement rond et calibré pour une résistance optimale de l’ancrage.',
      point: { x: -0.528, y: 0.464, z: 0.578 },
      label: { x: 1010, y: 550, w: 270 },
      cote: 'droite',
    },
  ],
}

// Créés ici, après `settings` : c'est lui qui porte leurs réglages.
createDrill('avant')
createDrill('fond1')
createDrill('fond2')
createDrill('carbure')

/* ---------- Les détails de la tête ----------

   Cinq annotations posées sur la plaquette, au dernier temps de la section.

   Deux couches, et le partage n'est pas décoratif : le texte est en HTML,
   posé dans le repère de référence par `--u` comme les fiches ; les pastilles
   et les filets sont en SVG, en pixels d'écran, parce qu'eux seuls suivent un
   point de la scène 3D et sont réécrits à chaque image. Tout mettre en SVG
   reviendrait à refaire la typographie soixante fois par seconde ; tout
   mettre en HTML demanderait un filet en pointillé entre deux points
   quelconques, ce que le CSS ne sait pas tracer.

   L'étiquette, elle, ne bouge jamais : seul le filet s'allonge. C'est ce qui
   permet de lire pendant que la pièce respire sous le curseur.             */

const DETAILS_NS = 'http://www.w3.org/2000/svg'

// L'écart entre le bord du texte et sa pastille, en unités du repère. De quoi
// que le filet ne vienne pas toucher la dernière lettre.
const DETAIL_MARGE = 14

// Réutilisé à chaque mesure : il ne sert qu'à lire les boîtes de ligne.
const DETAIL_RANGE = document.createRange()

const detailsRoot = document.createElement('div')
detailsRoot.className = 'details'
detailsRoot.setAttribute('aria-hidden', 'true')

const detailsSvg = document.createElementNS(DETAILS_NS, 'svg')
detailsSvg.setAttribute('class', 'details__links')
// Le viewBox est la fenêtre elle-même, au pixel près : pas de mise à
// l'échelle à faire, et surtout pas de lettrage le temps d'un redimensionnement.
detailsSvg.setAttribute('preserveAspectRatio', 'none')
detailsRoot.append(detailsSvg)

/** Un point : son étiquette en HTML, son filet et ses deux pastilles en SVG. */
const hotspots = settings.hotspots.map((cfg) => {
  const label = document.createElement('figure')
  label.className = `detail detail--${cfg.cote}`

  const titre = document.createElement('h3')
  titre.className = 'detail__titre'

  const texte = document.createElement('p')
  texte.className = 'detail__texte'

  label.append(titre, texte)
  detailsRoot.append(label)

  const line = document.createElementNS(DETAILS_NS, 'line')
  line.setAttribute('class', 'details__line')

  const start = document.createElementNS(DETAILS_NS, 'circle')
  start.setAttribute('class', 'details__dot')

  const end = document.createElementNS(DETAILS_NS, 'circle')
  end.setAttribute('class', 'details__dot')

  const ring = document.createElementNS(DETAILS_NS, 'circle')
  ring.setAttribute('class', 'details__ring')

  // Le filet d'abord : les pastilles le recouvrent à ses deux bouts, et le
  // pointillé ne vient donc pas mordre dessus.
  detailsSvg.append(line, start, end, ring)

  return { cfg, label, titre, texte, line, start, end, ring, anchor: { x: 0, y: 0 } }
})

document.body.append(detailsRoot)

// Les filets partent du coin de l'étiquette, donc d'une boîte mesurée. Tant
// que Poppins n'est pas là, cette boîte est celle de la police de secours :
// on remesure à son arrivée, sinon les cinq filets gardent toute la session
// l'écart d'une substitution de police.
document.fonts?.ready.then(() => layoutDetails())

/**
 * Ce qui ne dépend que de la mise en page : le texte, la place de
 * l'étiquette, et le coin d'où part son filet.
 *
 * Appelé au redimensionnement et sur changement de réglage, pas par image :
 * lire la boîte d'un élément force le navigateur à calculer la mise en page,
 * et le faire soixante fois par seconde pour cinq étiquettes qui ne bougent
 * pas serait payer très cher une valeur constante.
 */
function layoutDetails() {
  const u = Math.min(window.innerWidth / REF_VIEW.w, window.innerHeight / REF_VIEW.h)

  for (const h of hotspots) {
    const { cfg } = h
    h.titre.textContent = cfg.titre
    h.texte.textContent = cfg.texte
    h.label.className = `detail detail--${cfg.cote}`
    h.label.style.setProperty('--x', cfg.label.x)
    h.label.style.setProperty('--y', cfg.label.y)
    h.label.style.setProperty('--w', cfg.label.w)

    // L'ancre : le bord de l'étiquette qui est **du côté de la pièce**, à la
    // hauteur de la première ligne de l'argument.
    //
    // En x, le bord près — pas le bord loin. Pris à l'envers, chaque filet
    // partait du bord extérieur du cadre et traversait toute son étiquette
    // avant de rejoindre son point : relevé à l'écran, 270 unités de
    // pointillé sous le texte, sur les cinq. C'est aussi le bord sur lequel
    // le texte est ferré, donc les cinq départs s'alignent au lieu de suivre
    // la dentelure des fins de ligne.
    //
    // En y, la première ligne de l'argument et non le bas du bloc : le filet
    // part alors d'en face de ce qu'on lit, pas de sous le paragraphe. La
    // ligne se mesure sur le texte lui-même — un `Range` rend une boîte par
    // ligne —, parce que sa hauteur dépend de la police chargée et du
    // nombre de lignes, que ni le réglage ni la boîte du bloc ne connaissent.
    const r = h.label.getBoundingClientRect()
    DETAIL_RANGE.selectNodeContents(h.texte)
    const ligne = DETAIL_RANGE.getClientRects()[0]

    h.anchor.x = cfg.cote === 'gauche' ? r.right + DETAIL_MARGE * u : r.left - DETAIL_MARGE * u
    h.anchor.y = ligne ? ligne.top + ligne.height / 2 : r.bottom

    h.start.setAttribute('r', 5 * u)
    h.end.setAttribute('r', 5 * u)
    h.ring.setAttribute('r', 15 * u)
    h.start.setAttribute('cx', h.anchor.x)
    h.start.setAttribute('cy', h.anchor.y)
    h.line.setAttribute('x1', h.anchor.x)
    h.line.setAttribute('y1', h.anchor.y)
  }
}

const DETAIL_POINT = new THREE.Vector3()

/**
 * La seule part qui bouge : le bout du filet, posé sur la pièce.
 *
 * Le point est donné en demi-emprises de la tête ; on le ramène dans le
 * repère de celle-ci, puis à l'écran. Passer par la tête et non par le monde
 * est ce qui fait qu'il reste sur son taillant quand elle grossit ou se
 * penche.
 */
function placeDetails(d) {
  if (!d?.headPivot || !d.headBox) return

  const { centre, demi } = d.headBox

  for (const h of hotspots) {
    const p = h.cfg.point
    DETAIL_POINT.set(
      centre.x + demi.x * p.x,
      centre.y + demi.y * p.y,
      centre.z + demi.z * p.z,
    )
    d.headPivot.localToWorld(DETAIL_POINT).project(camera)

    const sx = (DETAIL_POINT.x * 0.5 + 0.5) * window.innerWidth
    const sy = (-DETAIL_POINT.y * 0.5 + 0.5) * window.innerHeight

    h.line.setAttribute('x2', sx)
    h.line.setAttribute('y2', sy)
    h.end.setAttribute('cx', sx)
    h.end.setAttribute('cy', sy)
    h.ring.setAttribute('cx', sx)
    h.ring.setAttribute('cy', sy)
  }
}



/* ---------- Suivi paresseux du curseur ----------

   Déclaré ici, avant la mise en page : placeDrill lit `current` pour le
   rapprochement du centre, et il tourne dès le premier rendu.              */

const target = new THREE.Vector2(0, 0)
const current = new THREE.Vector2(0, 0)
let hasPointer = false

window.addEventListener('pointermove', (e) => {
  hasPointer = true
  target.set(
    (e.clientX / window.innerWidth - 0.5) * 2,
    -(e.clientY / window.innerHeight - 0.5) * 2,
  )
})

// Replié au chargement : la maquette doit se voir d'abord. Le titre reste
// cliquable pour tout rouvrir.
const gui = new GUI({ title: 'Béton & foret', width: 268 })
gui.close()

const gRender = gui.addFolder('Rendu')
gRender.add(settings, 'exposure', 0.4, 2.5, 0.01).name('exposition')
  .onChange((v) => (renderer.toneMappingExposure = v))
// Le seul vrai levier de charge : la surface à ombrer varie avec le carré de
// ce nombre. 2 donne le piqué d'un écran à forte densité, 1.5 économise près
// de la moitié des pixels pour une perte à peine perceptible.
gRender.add(settings, 'pixelRatio', 1, 2, 0.25).name('densité de pixels')
  .onChange((v) => {
    renderer.setPixelRatio(v)
    resize()
  })

const gEnv = gui.addFolder('HDRI (réflexions)')
gEnv.add(settings, 'hdri', ['aucune', ...Object.keys(HDRI_SOURCES)])
  .name('source').onChange(applyEnvironment)
gEnv.add(settings, 'envIntensity', 0, 4, 0.01).name('intensité')
  .onChange((v) => (scene.environmentIntensity = v))
gEnv.add(settings, 'envRotation', 0, Math.PI * 2, 0.01).name('rotation')
  .onChange((v) => scene.environmentRotation.set(0, v, 0))

const gSun = gui.addFolder('Soleil')
gSun.add(settings, 'sunIntensity', 0, 120, 0.5).name('intensité')
gSun.addColor(settings, 'sunColor').name('couleur')
  .onChange((v) => sun.color.set(v))
gSun.add(settings, 'sunDistance', 0.4, 6, 0.05).name('éloignement')
gSun.add(settings, 'sunDecay', 0.5, 3, 0.01).name('atténuation')
  .onChange((v) => (sun.decay = v))
gSun.add(settings, 'laziness', 0.002, 0.2, 0.001).name('paresse (lerp)')
// Le foret reçoit ses propres ombres : c'est cette passe qui creuse les
// hélices. Que le béton les reçoive ou non est une décision séparée — l'ombre
// portée au mur est large et molle, le soleil étant proche et ponctuel.
gSun.add(settings, 'shadows').name('auto-ombrage du foret').onChange(setShadows)
gSun.add(settings, 'wallShadow').name('ombre portée sur le béton')
  .onChange((v) => {
    wall.receiveShadow = v
    wallMaterial.needsUpdate = true
    renderer.shadowMap.needsUpdate = true
  })
gSun.add(settings, 'ambientIntensity', 0, 2, 0.01).name('ambiante')
  .onChange((v) => (ambient.intensity = v))

const gWall = gui.addFolder('Béton')
gWall.addColor(settings, 'concreteColor').name('teinte')
  .onChange((v) => wallMaterial.color.set(v))
gWall.add(settings, 'roughness', 0.2, 1, 0.01).name('rugosité')
  .onChange((v) => (wallMaterial.roughness = v))
gWall.add(settings, 'normalScale', 0, 3, 0.01).name('relief')
  .onChange((v) => wallMaterial.normalScale.set(v, v))
gWall.add(settings, 'grain', 0.1, 1.5, 0.01).name('densité du grain')
  .onChange(resize)
gWall.add(settings, 'wallEnv', 0, 2, 0.01).name('réflexion HDRI')
  .onChange((v) => (wallMaterial.envMapIntensity = v))

/* ---------- Le groupe ----------

   Trois dossiers plutôt qu'un : ce qui entraîne les trois forets ensemble,
   l'acier qui leur est commun, puis un dossier par foret pour tout ce qui
   les sépare.                                                              */

const gGroup = gui.addFolder('Forets — groupe')
gGroup.add(settings, 'drillVisible').name('visibles')
  .onChange((v) => drills.forEach((d) => (d.pivot.visible = v && d.cfg.visible)))
gGroup.add(settings, 'groupX', -100, 300, 0.1).name('position X (% viewport)')
gGroup.add(settings, 'groupY', -100, 300, 0.1).name('position Y (% viewport)')
gGroup.add(settings, 'groupScale', 0.5, 20, 0.01).name('échelle')
  .onChange(() => drills.forEach(applyDrillScale))
gGroup.add(settings, 'spinSpeed', 0, 2, 0.01).name('rotation (base)')
gGroup.add(settings, 'spinScrollBoost', 0, 40, 0.5).name('accélération au scroll')
gGroup.add(settings, 'transitionRange', 200, 3000, 50).name('course de transition (px)')
  .onChange(layoutScroll)
gGroup.add(settings, 'transitionHold', 0, 2000, 25).name('pause par section (px)')
  .onChange(layoutScroll)
gGroup.add(settings, 'transitionCommit', 0.05, 0.9, 0.01).name('part scrubée avant bascule')
gGroup.add(settings, 'transitionFlight', 0.3, 5, 0.1).name('durée du vol (s)')
gGroup.add(settings, 'transitionPunchFlight', 1, 4, 0.1).name('nerf du vol')
gGroup.add(settings, 'transitionEase', 0.01, 0.6, 0.005).name('souplesse de l’approche')
gGroup.add(lenis.options, 'duration', 0.3, 3, 0.05).name('inertie du défilement (s)')
gGroup.add(settings, 'transitionPunch', 1.5, 4, 0.1).name('nerf de la chorégraphie')
gGroup.add(settings, 'eclatePunch', 1, 4, 0.1).name('nerf de l’éclaté')
gGroup.add(settings, 'decorFadeFrom', 0, 0.9, 0.01).name('décor : début extinction')
gGroup.add(settings, 'decorFadeTo', 0.05, 1, 0.01).name('décor : fin extinction')

// L'écran d'arrivée. Les curseurs ne montrent leur effet qu'une fois la
// course de défilement engagée — à l'arrêt, le foret est encore dans sa pose.
const gTop = gui.addFolder('Transition — stations')
gTop.add(settings, 'topFrom', 0, 1, 0.01).name('début (0..1)')
gTop.add(settings, 'topTo', 0, 1, 0.01).name('fin (0..1)')

// Un dossier par station : les mêmes six mesures que le relevé du bouton
// « copier la transform du moment », pour qu'on puisse y reverser ce qu'on
// vient de cadrer à l'écran sans traduction.
const STATION_LABELS = {
  'large.couche': 'couché (large)',
  'empile.couche': 'couché (empilé)',
}

for (const [path, label] of Object.entries(STATION_LABELS)) {
  const [layout, step] = path.split('.')
  const st = settings.stations[layout][step]
  const gS = gTop.addFolder(label)
  gS.add(st, 'x', -50, 150, 0.1).name('pointe X (%)')
  gS.add(st, 'y', -50, 150, 0.1).name('pointe Y (%)')
  gS.add(st, 'z', -6, 5, 0.01).name('profondeur du pivot')
  gS.add(st, 'scale', 0.05, 4, 0.01).name('échelle relative')
  gS.add(st, 'pitch', -Math.PI, Math.PI, 0.001).name('axe X (bascule)')
  gS.add(st, 'roll', -Math.PI, Math.PI, 0.001).name('axe Z (rotation)')
}

// Les deux abscisses du second chapitre : par où l'un sort, par où l'autre
// entre. Le reste de leur pose est celui de la station « axe ».
for (const layout of ['large', 'empile']) {
  const st = settings.stations[layout]
  const gX = gTop.addFolder(`entrées / sorties (${layout})`)
  gX.add(st, 'sortieX', -200, 50, 1).name('sortie du premier (%)')
  gX.add(st, 'entreeX', 50, 250, 1).name('entrée du second (%)')
}
gGroup.add(settings, 'tilt', 0, 0.6, 0.01).name('inclinaison / souris')
gGroup.add(settings, 'parallax', 0, 40, 0.5).name('rapprochement / souris')

const gSteel = gui.addFolder('Acier (commun)')
gSteel.add(settings, 'drillMetalness', 0, 1, 0.01).name('métal')
  .onChange((v) => drillMaterials.forEach((m) => (m.metalness = v)))
gSteel.add(settings, 'drillRoughness', 0, 1, 0.01).name('rugosité')
  .onChange((v) => drillMaterials.forEach((m) => (m.roughness = v)))
gSteel.add(settings, 'drillEnv', 0, 4, 0.01).name('réflexion HDRI')
  .onChange((v) => drillMaterials.forEach((m) => (m.envMapIntensity = v)))
gSteel.add(settings, 'drillIridescence', 0, 1, 0.01).name('irisation')
  .onChange((v) => drillMaterials.forEach((m) => (m.iridescence = v)))
gSteel.add(settings, 'drillFilmThickness', 100, 1200, 10).name('teinte de l’irisation')
  .onChange((v) => drillMaterials.forEach((m) => (m.iridescenceThicknessMaximum = v)))
gSteel.add(settings, 'cavity', 0, 1, 0.01).name('creux (intensité)')
  .onChange((v) => (cavityUniforms.uCavity.value = v))
gSteel.add(settings, 'cavityContrast', 0.2, 6, 0.05).name('creux (contraste)')
  .onChange((v) => (cavityUniforms.uCavityContrast.value = v))
gSteel.add(settings, 'cavityRough', 0, 1, 0.01).name('creux (rugosité)')
  .onChange((v) => (cavityUniforms.uCavityRough.value = v))
gSteel.add(settings, 'edge', 0, 3, 0.01).name('taillants (intensité)')
  .onChange((v) => (cavityUniforms.uEdge.value = v))
gSteel.add(settings, 'edgeWidth', 1, 60, 0.5).name('taillants (sensibilité)')
  .onChange((v) => (cavityUniforms.uEdgeWidth.value = v))
gSteel.add(settings, 'edgePower', 0.5, 8, 0.1).name('taillants (incidence)')
  .onChange((v) => (cavityUniforms.uEdgePower.value = v))
gSteel.addColor(settings, 'edgeColor').name('taillants (teinte)')
  .onChange((v) => cavityUniforms.uEdgeColor.value.set(v))
// Le grain du brut de forge. Il ne touche que les fûts : la plaquette est
// rectifiée, et le curseur n'a pas prise dessus.
gSteel.add(settings, 'drillGrain', 0, 1, 0.01).name('grain du fût (rugosité)')
  .onChange((v) => (grainUniforms.uGrain.value = v))
gSteel.add(settings, 'drillGrainBump', 0, 2, 0.01).name('grain du fût (piqué)')
  .onChange((v) => (grainUniforms.uGrainBump.value = v))
gSteel.add(settings, 'drillGrainScale', 100, 3000, 10).name('grain du fût (finesse)')
  .onChange((v) => (grainUniforms.uGrainScale.value = v))
gSteel.add(settings, 'drillGrainTint', 0, 0.6, 0.01).name('grain du fût (inégalité)')
  .onChange((v) => (grainUniforms.uGrainTint.value = v))

// Un dossier par foret : position, pose, échelle, vitesse et amplitude de
// rapprochement sont propres à chacun. Rien n'est partagé que ce qui est
// au-dessus.
const DRILL_LABELS = {
  avant: 'Foret avant',
  fond1: 'Foret de fond 1',
  fond2: 'Foret de fond 2',
  carbure: 'Foret plaquette carbure',
}

for (const d of drills) {
  const g = gui.addFolder(DRILL_LABELS[d.key] ?? d.key)

  g.add(d.cfg, 'visible').name('visible')
    .onChange((v) => (d.pivot.visible = settings.drillVisible && v))
  g.add(d.cfg, 'chapter', 1, SPEC_SECTIONS, 1).name('section où il paraît')
  g.add(d.cfg, 'x', -250, 150, 0.5).name('écart X (% viewport)')
  g.add(d.cfg, 'y', -250, 150, 0.5).name('écart Y (% viewport)')
  g.add(d.cfg, 'z', -0.5, 3, 0.01).name('profondeur')
    .onChange((v) => (d.pivot.position.z = v))
  g.add(d.cfg, 'scale', 0.05, 4, 0.01).name('échelle relative')
    .onChange(() => applyDrillScale(d))
  // Les trois axes de la pose. Y est porté par le spinner, donc c'est l'axe
  // propre du foret ; X et Z par le pivot, dans le repère de la scène.
  g.add(d.cfg, 'pitch', -Math.PI, Math.PI, 0.01).name('axe X (bascule)')
  g.add(d.cfg, 'yaw', -Math.PI, Math.PI, 0.01).name('axe Y (sur son axe)')
  g.add(d.cfg, 'roll', -Math.PI, Math.PI, 0.01).name('axe Z (diagonale)')
  g.add(d.cfg, 'spin', 0, 3, 0.01).name('rotation (facteur)')
  g.add(d.cfg, 'parallax', 0, 3, 0.01).name('rapprochement (facteur)')

  // La pose des écrans hauts. Elle remplace les réglages ci-dessus sous
  // 900px ; profondeur, axe Y et facteurs restent communs aux deux poses.
  // Les curseurs ne bougent rien tant que la fenêtre est large — réduire la
  // fenêtre sous le point de bascule est la seule façon de les voir agir.
  // Relève la transform telle qu'elle est à l'instant, animation comprise :
  // c'est de quoi décrire une étape de la chorégraphie à partir de ce qu'on
  // voit, au lieu de la déduire des réglages.
  const label = 'copier la transform du moment'
  const relever = {
    copier() {
      copyToClipboard(relever.__ctrl, label, JSON.stringify(readTransform(d), null, 2))
    },
  }
  relever.__ctrl = g.add(relever, 'copier').name(label)

  // Sa place une fois de face, les deux mises en page. Mêmes six mesures que
  // le relevé du bouton ci-dessus.
  for (const [field, label] of [['vue', 'vue de face (large)'], ['vueStacked', 'vue de face (empilé)']]) {
    const v = d.cfg[field]
    const gv = g.addFolder(label)
    gv.add(v, 'x', -50, 200, 0.1).name('pointe X (%)')
    gv.add(v, 'y', -50, 150, 0.1).name('pointe Y (%)')
    gv.add(v, 'z', -14, 5, 0.01).name('profondeur du pivot')
    gv.add(v, 'scale', 0.05, 4, 0.01).name('échelle relative')
    gv.add(v, 'pitch', -Math.PI, Math.PI, 0.001).name('axe X (bascule)')
    gv.add(v, 'roll', -Math.PI, Math.PI, 0.001).name('axe Z (rotation)')
  }

  // Le point d'entrée propre, quand le foret en a un : les trois du rail
  // partent de la station commune, réglée plus haut, et n'en ont pas.
  for (const [field, label] of [['entree', 'entrée (large)'], ['entreeStacked', 'entrée (empilé)']]) {
    const e = d.cfg[field]
    if (!e) continue
    const ge = g.addFolder(label)
    ge.add(e, 'x', -100, 300, 0.5).name('pointe X (%)')
    ge.add(e, 'y', -100, 300, 0.5).name('pointe Y (%)')
  }

  // L'éclaté, quand le foret en joue un.
  if (d.cfg.eclate) {
    const ge = g.addFolder('éclaté (tête / fût)')
    ge.add(d.cfg.eclate, 'depuis', 0.2, 0.95, 0.01).name('départ (part de la section)')
    ge.add(d.cfg.eclate, 'ecart', 0, 2, 0.01).name('recul du fût (longueurs)')
    ge.add(d.cfg.eclate, 'echelle', 1, 12, 0.1).name('grossissement de la tête')
    ge.add(d.cfg.eclate, 'visee', 0, 1, 0.01).name('visée (pointe vers l’œil)')
    ge.add(d.cfg.eclate.cadre, 'x', -50, 200, 0.5).name('pointe X ouverte (%)')
    ge.add(d.cfg.eclate.cadre, 'y', -50, 150, 0.5).name('pointe Y ouverte (%)')
    ge.add(d.cfg.eclate, 'tours', 0, 2, 0.01).name('tours/s en plus (tête)')
    ge.add(d.cfg.eclate, 'frein', 0, 1, 0.01).name('régime restant (ouvert)')
    ge.add(d.cfg.eclate, 'berceau', 0, 0.4, 0.005).name('bercement — roulis (rad)')
    ge.add(d.cfg.eclate, 'balance', 0, 0.2, 0.005).name('bercement — inclinaison (rad)')
    ge.add(d.cfg.eclate, 'berceauDuree', 2, 30, 0.5).name('bercement — période (s)')
    ge.add(d.cfg.eclate, 'suivi', 0, 2, 0.01).name('suivi du curseur (tête)')
    ge.add(d.cfg.eclate, 'sortie', 0, 6, 0.05).name('sortie du fût (longueurs)')
    ge.add(d.cfg.eclate, 'arret', -Math.PI, Math.PI, 0.01).name('angle d’arrêt (tête)')
    ge.add(d.cfg.eclate.plein, 'x', -50, 150, 0.1).name('plein cadre — pointe X (%)')
    ge.add(d.cfg.eclate.plein, 'y', -50, 150, 0.1).name('plein cadre — pointe Y (%)')
    ge.add(d.cfg.eclate.plein, 'z', -14, 5, 0.01).name('plein cadre — profondeur')
    ge.add(d.cfg.eclate.plein, 'scale', 0.05, 8, 0.01).name('plein cadre — échelle')
  }

  const gs = g.addFolder('pose empilée (< 900px)')
  gs.add(d.cfg.stacked, 'x', -50, 150, 0.5).name('position X (%)')
  gs.add(d.cfg.stacked, 'y', -50, 150, 0.5).name('position Y (%)')
  gs.add(d.cfg.stacked, 'scale', 0.05, 4, 0.01).name('échelle relative')
    .onChange(() => applyDrillScale(d))
  gs.add(d.cfg.stacked, 'pitch', -Math.PI, Math.PI, 0.01).name('axe X (bascule)')
  gs.add(d.cfg.stacked, 'roll', -Math.PI, Math.PI, 0.01).name('axe Z (inclinaison)')
}

/* Les détails de la tête : un dossier par annotation.

   Deux blocs de trois, parce que ce sont deux repères différents — le point
   est sur la pièce, l'étiquette est dans le cadre. Les mélanger dans une
   seule liste de six curseurs ferait croire qu'ils se répondent. */
const gDetails = gui.addFolder('Détails de la tête')
gDetails.add(settings, 'detailsFrom', 0.1, 0.98, 0.01).name('départ (part du dernier temps)')

hotspots.forEach((h, i) => {
  const g = gDetails.addFolder(`${i + 1}. ${h.cfg.titre}`)

  g.add(h.cfg, 'titre').name('titre').onChange(layoutDetails)
  g.add(h.cfg, 'texte').name('texte').onChange(layoutDetails)

  // Sur la pièce : en demi-emprises de la tête, +y vers la pointe.
  g.add(h.cfg.point, 'x', -1.5, 1.5, 0.01).name('point X (travers)')
  g.add(h.cfg.point, 'y', -1.5, 1.5, 0.01).name('point Y (vers la pointe)')
  g.add(h.cfg.point, 'z', -1.5, 1.5, 0.01).name('point Z (profondeur)')

  // Dans le cadre : en unités du repère de référence, 1512 × 800.
  g.add(h.cfg.label, 'x', 0, 1512, 1).name('étiquette X (repère)').onChange(layoutDetails)
  g.add(h.cfg.label, 'y', 0, 800, 1).name('étiquette Y (repère)').onChange(layoutDetails)
  g.add(h.cfg.label, 'w', 120, 500, 1).name('largeur du texte').onChange(layoutDetails)
  g.add(h.cfg, 'cote', ['gauche', 'droite']).name('côté du filet').onChange(layoutDetails)
})

/* La forge : ce que devient la plaquette une fois légendée. Deux moitiés,
   et le dossier le dit — la matière d'abord, le fil ensuite. */
const gForge = gui.addFolder('Forge de la plaquette')
const redessineForge = () => drills.forEach((d) => (d.forgeAt = -1))
gForge.addColor(settings.forge, 'base').name('noir du carbure').onChange(redessineForge)
gForge.add(settings.forge, 'rough', 0, 1, 0.01).name('rugosité').onChange(redessineForge)
gForge.add(settings.forge, 'metal', 0, 1, 0.01).name('métallicité').onChange(redessineForge)
gForge.add(settings.forge, 'env', 0, 2, 0.01).name('réflexion HDRI').onChange(redessineForge)
gForge.add(settings.forge, 'decalage', 0.05, 0.95, 0.01).name('part du noircissement')
gForge.add(settings.forge, 'noircissement', 0.02, 2, 0.02).name('noircissement (s)')
gForge.add(settings.forge, 'remplissage', 0.05, 4, 0.05).name('remplissage des arêtes (s)')
gForge.addColor(settings.forge, 'filColor').name('couleur du fil')
  .onChange((v) => forgeUniforms.uForgeEdge.value.set(v))
gForge.add(settings.forge, 'filGlow', 0, 8, 0.05).name('intensité du fil')
  .onChange((v) => (forgeUniforms.uForgeGlow.value = v))
gForge.add(settings.forge, 'filWidth', 1, 40, 0.5).name('largeur du fil')
  .onChange((v) => (forgeUniforms.uForgeWidth.value = v))
gForge.add(settings.forge, 'filSeuil', 0, 1, 0.01).name('seuil du fil')
  .onChange((v) => (forgeUniforms.uForgeSeuil.value = v))
gForge.add(settings.forge, 'filHalo', 0, 2, 0.01).name('halo autour du fil')
  .onChange((v) => (forgeUniforms.uForgeHalo.value = v))
gForge.add(settings.forge, 'chauffe', 0, 2, 0.01).name('chauffe d’ensemble')
  .onChange((v) => (forgeUniforms.uForgeWarm.value = v))
gForge.add(settings.forge, 'grainScale', 200, 6000, 10).name('grain — finesse')
  .onChange((v) => (forgeUniforms.uForgeGrainScale.value = v))
gForge.add(settings.forge, 'grainBump', 0, 3, 0.01).name('grain — relief')
  .onChange((v) => (forgeUniforms.uForgeGrainBump.value = v))
gForge.add(settings.forge, 'grainRough', 0, 1, 0.01).name('grain — rugosité')
  .onChange((v) => (forgeUniforms.uForgeGrainRough.value = v))

const gLaser = gui.addFolder('Lasers')
gLaser.add(settings, 'laserVisible').name('visibles')
  .onChange((v) => (laserGroup.visible = v))
gLaser.add(settings, 'laserWidth', 0.02, 0.6, 0.005).name('largeur du halo')
  .onChange(layoutLasers)
gLaser.add(settings, 'laserIntensity', 0, 4, 0.01).name('intensité')
  .onChange((v) => (laserUniforms.uIntensity.value = v))
gLaser.addColor(settings, 'laserCore').name('cœur')
  .onChange((v) => laserUniforms.uCore.value.set(v))
gLaser.addColor(settings, 'laserGlow').name('halo')
  .onChange((v) => laserUniforms.uGlow.value.set(v))
gLaser.add(settings, 'laserSweep', 0, 1.5, 0.01).name('étirement / souris')
settings.laserPoses.forEach((pose, k) => {
  const g = gLaser.addFolder(k === 0 ? 'pose — héros' : `pose — section ${k + 1}`)
  // Toutes les poses portent une rotation, même celles qui valent zéro :
  // sans la clé, le curseur n'aurait rien à régler et l'interpolation la
  // lirait `undefined` en passant d'une section à l'autre.
  if (pose.rot === undefined) pose.rot = 0
  g.add(pose, 'x', -3, 3, 0.01).name('glissement X')
  g.add(pose, 'y', -3, 3, 0.01).name('glissement Y')
  g.add(pose, 'rot', -Math.PI / 2, Math.PI / 2, 0.001).name('rotation de la paire')
  g.add(pose, 'flip', 0, 1, 1).name('diagonale retournée')
})

/**
 * Export JSON : l'objet `settings` est la source de vérité (chaque contrôleur
 * écrit dedans puis répercute sur la scène), donc un simple stringify suffit.
 */
/**
 * Copie un texte, et dit sur le bouton lui-même ce qui s'est passé : le
 * presse-papiers échoue en contexte non sécurisé, et un bouton qui ne répond
 * rien laisse croire que la copie a eu lieu.
 */
function copyToClipboard(ctrl, label, text) {
  const say = (msg) => {
    ctrl.name(msg)
    setTimeout(() => ctrl.name(label), 1800)
  }
  navigator.clipboard?.writeText(text).then(
    () => say('copié ✓'),
    () => {
      console.log(text) // contexte non sécurisé ou refus
      say('copie refusée → voir console')
    },
  )
}

const EXPORT_LABEL = 'copier les réglages (JSON)'

const actions = {
  copyJSON() {
    copyToClipboard(actions.__ctrl, EXPORT_LABEL, JSON.stringify(settings, null, 2))
  },
}
actions.__ctrl = gui.add(actions, 'copyJSON').name(EXPORT_LABEL)

applyEnvironment(settings.hdri)
scene.environmentIntensity = settings.envIntensity

/* ---------- Redimensionnement ---------- */

// Le plan est dimensionné pour couvrir exactement le cadre à z = 0.
let viewHeight = 1
let viewWidth = 1

function resize() {
  const w = window.innerWidth
  const h = window.innerHeight

  // Avant tout le reste : c'est lui qui donne l'échelle de la composition.
  readStage()

  renderer.setSize(w, h)
  camera.aspect = w / h
  camera.updateProjectionMatrix()

  viewHeight = 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2) * camera.position.z
  viewWidth = viewHeight * camera.aspect
  wall.scale.set(viewWidth * 1.05, viewHeight * 1.05, 1)

  // Le grain suit l'homothétie comme le reste : diviser le nombre de
  // répétitions par le facteur revient à grossir la tuile d'autant.
  const fit = stageFit()
  normalMap.repeat.set(
    (viewWidth * settings.grain) / fit,
    (viewHeight * settings.grain) / fit,
  )

  readFrameRect()
  layoutScroll()
  drills.forEach(applyDrillScale)
  placeDrill()
  layoutLasers(laserSweep)
  // Le SVG des filets travaille en pixels d'écran : il lui faut la fenêtre.
  detailsSvg.setAttribute('viewBox', `0 0 ${w} ${h}`)
  layoutDetails()
}

/**
 * Bascule complète des ombres : la passe d'ombre n'est rendue que si le
 * rendeur, la lumière et au moins un objet la demandent tous les trois.
 */
function setShadows(on) {
  renderer.shadowMap.enabled = on
  sun.castShadow = on
  drillMeshes.forEach((o) => (o.castShadow = on))
  renderer.shadowMap.needsUpdate = true
}

/* ---------- Repère homothétique ----------

   Toute la composition est réglée pour une fenêtre Chrome plein écran :
   1512 × 800, dans laquelle la colonne de droite (`.hero__stage`, celle qui
   réserve la place des forets) occupe 699 × 638 à partir de (756, 81). Les
   pourcentages de pose ci-dessous se lisent dans ce viewport de référence,
   pas dans la fenêtre réelle.

   On ne recalcule pas la règle du CSS : on la relit sur `.hero__stage`. Le
   rapport entre sa largeur mesurée et ses 699 unités de référence donne
   l'homothétie, et sa position donne l'origine. Les forets suivent donc le
   texte au pixel près, y compris quand la mise en page empilée descend la
   colonne en bas de l'écran — il n'y a rien à synchroniser à la main. */

const lerp = (a, b, k) => a + (b - a) * k

/**
 * Écart entre deux angles, ramené dans [-π, π] : le chemin le plus court.
 *
 * Sans ça, aller de 1,57 à -2,97 radians se fait en -260° alors que les deux
 * poses ne sont séparées que de 100° — le foret ferait presque un tour
 * complet, dans le mauvais sens, pour arriver au même endroit.
 */
const angleDelta = (a, b) => {
  const d = (b - a) % (Math.PI * 2)
  if (d > Math.PI) return d - Math.PI * 2
  if (d < -Math.PI) return d + Math.PI * 2
  return d
}

/** Interpolation d'angles, par le plus court chemin. */
const lerpAngle = (a, b, k) => a + angleDelta(a, b) * k

/** Le même angle, ramené dans [-π, π] — lisible, et comparable d'un relevé à l'autre. */
const normalizeAngle = (a) => angleDelta(0, a)

// Tampon réutilisé par placeDrill : un Vector3 par image et par foret ne
// servirait qu'à nourrir le ramasse-miettes.
const HEAD_AXIS = new THREE.Vector3()
const TIP_POS = new THREE.Vector3()
const POSE_EULER = new THREE.Euler()
const REST_TIP = new THREE.Vector3()
const AIM_RAY = new THREE.Vector3()
const AIM_PIVOT = new THREE.Vector3()
const AIM_QUAT = new THREE.Quaternion()
const AIM_UP = new THREE.Vector3(0, 1, 0)
const REF_POINT = { x: 0, y: 0 }
const clamp01 = (v) => Math.min(Math.max(v, 0), 1)

/** La courbe de la chorégraphie, dosée par le réglage. */
const choreoEase = (t) => easePow(t, settings.transitionPunch)

/**
 * La courbe des trois temps de l'éclaté : ouverture, recadrage, annotations.
 *
 * Elle était cubique — la même `easeInOut` que partout ailleurs —, et c'est
 * ce qui faisait claquer le décrochage de la tête. Trois pentes s'y
 * multiplient : celle du vol, celle du chapitre, puis celle-ci. Une cubique
 * au bout de la chaîne atteint trois fois sa pente moyenne en son milieu, et
 * ces trois-là se cumulent — la tête ne se détachait pas, elle sautait.
 *
 * Plus douce que la chorégraphie elle-même, et c'est voulu : les autres
 * sections font glisser un foret d'un bout du cadre à l'autre, celle-ci
 * ouvre une pièce. Ce n'est pas le même geste, il n'a pas à avoir le même
 * nerf.
 */
const eclateEase = (t) => easePow(t, settings.eclatePunch)

/** Avancement d'un temps de la chorégraphie, adouci, entre deux bornes. */
const phase = (v, a, b) => choreoEase(clamp01((v - a) / (b - a)))

const REF_VIEW = { w: 1512, h: 800 }
const REF_STAGE = { x: 756, y: 81, w: 699 }

// Le même point de bascule que la media query du CSS : au-delà, le cadre
// s'empile et les forets passent sur leur pose `stacked`.
const stackedQuery = window.matchMedia('(max-width: 900px), (max-aspect-ratio: 13/10)')
let isStacked = stackedQuery.matches
stackedQuery.addEventListener('change', (e) => {
  isStacked = e.matches
  resize()
})

/** La pose active du foret : celle de la maquette, ou celle des écrans hauts. */
function pose(d) {
  return isStacked ? d.cfg.stacked : d.cfg
}

/** Ce qui est commun aux chapitres, pour la mise en page du moment. */
function stations() {
  return isStacked ? settings.stations.empile : settings.stations.large
}

/* ---------- La place du foret de face, dans la bande empilée ----------

   Les `vueStacked` sont écrites en pourcentage du repère de référence, comme
   tout le reste. Ça tient tant que le repère et la bande gardent le même
   rapport — ce qui n'est jamais le cas empilé : la bande est large et basse
   sur un écran carré, étroite et haute sur un téléphone, et un y de 65 %
   tombait tantôt au milieu, tantôt sous le bord de l'écran. Sur une tablette
   en portrait, le foret de face sortait du cadre par le bas.

   On ne garde donc des valeurs d'origine que leur *écart* entre elles — la
   plaquette carbure est plus haute que les autres, et elle doit le rester —,
   et on cale l'ensemble sur le milieu de la bande, mesuré à chaque
   redimensionnement. */
const STACK_VUE_REF = 65
let stackedVueDY = 0

/* Et le même problème en abscisse, en pire. Le repère reste accroché au bord
   gauche de la bande, mais sa largeur de référence (1512) est plus du double
   de celle de la bande (699 unités) : la fenêtre ne montre donc jamais que
   la tranche 50 %–96 % du repère, quelle que soit la taille de l'écran. Les
   x des `vueStacked` allaient de 30 à 78 — autrement dit, le foret du
   troisième chapitre tombait toujours hors champ à gauche, et la plaquette
   carbure sur le bord même.

   Empilé, il n'y a plus de colonne de texte à côté de laquelle se ranger :
   la fiche est au-dessus, et la bande n'a qu'un centre. C'est donc là qu'on
   pose les forets de face, et l'éclaté garde son recadrage en écart à cette
   place. */
let stackedVueX = 73

/**
 * Une ordonnée de chapitre, recalée sur la bande empilée.
 *
 * Toutes les stations de la chorégraphie — la place de face, la station
 * couchée, les deux recadrages de l'éclaté — sont écrites autour de 65 % du
 * repère. C'est le même décalage pour toutes : elles gardent donc leurs
 * écarts, et c'est le groupe qui vient au milieu de la bande.
 */
const stackY = (y) => (isStacked ? y + stackedVueDY : y)

/* ---------- La taille de la tête, d'une bande à l'autre ----------

   Les `scale` des vues de face sont relevées sur une bande de référence —
   celle d'une tablette en portrait. Elles ne s'y transposent pas telles
   quelles : la tête est posée par sa pointe, et elle grossit *vers l'œil*.
   La perspective la magnifie donc plus qu'une homothétie ne le ferait, et
   d'autant plus que la pièce est grosse. Sur un téléphone, où la bande est
   deux fois plus étroite, la même valeur rendait une tête deux fois et demie
   plus petite au lieu de deux fois.

   La compensation est volontairement douce — une racine, pas un rapport : il
   ne s'agit pas d'annuler l'effet de taille, mais de rattraper ce que la
   perspective prend en plus. L'exposant est relevé à l'écran, sur les deux
   bouts de la gamme (téléphone et tablette), et le résultat est borné : une
   bande très large ne doit pas se mettre à rétrécir les têtes. */
const STACK_SCALE_REF = 1.08
const stackedZoom = () =>
  isStacked ? Math.min(Math.max((STACK_SCALE_REF / stage.scale) ** 0.28, 1), 1.3) : 1

// Un objet par foret, réécrit sur place : vueOf est appelée plusieurs fois
// par image, et en rendre un neuf ne nourrirait que le ramasse-miettes.
const VUE_STACKED = new Map()

/** La place du foret une fois de face, selon la mise en page. */
function vueOf(d) {
  if (!isStacked) return d.cfg.vue
  let v = VUE_STACKED.get(d.cfg)
  if (!v) VUE_STACKED.set(d.cfg, (v = {}))
  Object.assign(v, d.cfg.vueStacked)
  v.x = stackedVueX
  v.y = d.cfg.vueStacked.y + stackedVueDY
  v.scale = d.cfg.vueStacked.scale * stackedZoom()
  return v
}

/* Les deux recadrages de l'éclaté, selon la mise en page — même partage que
   `vueOf` : la pose large est celle de la maquette, la pose empilée celle de
   la bande du bas. */
const cadreOf = (d) =>
  (isStacked && d.cfg.eclate?.cadreStacked) || d.cfg.eclate?.cadre
const pleinOf = (d) =>
  (isStacked && d.cfg.eclate?.pleinStacked) || d.cfg.eclate?.plein

/** Une abscisse de recadrage, en écart à la place de face du foret. */
const stackX = (d, x) =>
  isStacked ? stackedVueX + (x - d.cfg.vueStacked.x) : x

/**
 * D'où le foret entre, pointe en % du repère.
 *
 * Par défaut c'est le rail : la station d'entrée commune, à la hauteur de la
 * place d'arrivée — une translation horizontale, de la droite vers le centre.
 * Un foret peut avoir le sien, et c'est ce qui permet une entrée par un coin
 * plutôt que par le côté.
 */
function entreeOf(d) {
  const own = isStacked ? d.cfg.entreeStacked : d.cfg.entree
  if (own) return own
  return { x: stations().entreeX, y: vueOf(d).y }
}

// scale = 1 et origine (0, 0) à la taille de référence.
let stage = { scale: 1, left: 0, top: 0 }

/* ---------- Le cadrage de la bande empilée ----------

   En mise en page large, le repère se cale sur la colonne de droite et c'est
   tout : sa largeur donne l'homothétie, sa position l'origine, et la pose de
   la maquette fait le reste.

   Empilé, ça ne suffit plus. La bande du bas ne ressemble à rien de connu —
   elle est large et basse sur un écran carré, étroite et haute sur un
   téléphone —, et une homothétie réglée sur la seule largeur y posait les
   têtes au petit bonheur : trop haut, hors de la bande, ou si grosses
   qu'elles en sortaient par le côté.

   On cadre donc sur ce qu'on veut voir — en hauteur seulement. En abscisse,
   rien ne change : le repère reste accroché au bord gauche de la bande, et
   c'est ce qui permet aux stations des chapitres de garder leurs x.

   STACK_ANCHOR_REF_Y est l'ordonnée du centre du bouquet de têtes dans le
   repère de référence — relevée sur la pose empilée, qui est fixe —, et
   c'est elle qu'on pose dans la bande, à STACK_ANCHOR_Y de son haut.

   Un quart, et non la moitié : les fûts descendent sous les têtes et sortent
   par le bas, rien ne monte au-dessus. Un bouquet centré laissait donc un
   grand vide entre le bouton et la première tête, et toute la masse des
   forets dans le tiers bas. À 25 %, la plus haute des trois têtes tombe un
   dixième de bande sous son bord — elle est ce qu'on voit en premier, et les
   fûts remplissent tout ce qui suit. */
const STACK_ANCHOR_REF_Y = 164
const STACK_ANCHOR_Y = 0.25

/* Seconde borne de l'homothétie, et c'est la tête vue de face qui la dicte :
   c'est la plus grosse chose que la bande ait à tenir, et le sujet de toutes
   les sections. Elle mesure 416 unités de haut, et on ne la laisse pas
   prendre plus de 60 % de la bande.

   Sans cette borne, une bande large et basse — celle d'un écran carré — se
   réglait sur sa seule largeur : la tête y faisait une fois et demie la
   hauteur disponible, et on ne voyait plus qu'un morceau d'acier flou. */
const STACK_BAND_H = 416 / 0.6

function readStage() {
  const rect = document.querySelector('.hero__stage')?.getBoundingClientRect()
  if (!rect?.width) return // colonne absente : on garde le repère précédent

  if (isStacked) {
    const scale = Math.min(rect.width / REF_STAGE.w, rect.height / STACK_BAND_H)
    stage = {
      scale,
      left: rect.left - REF_STAGE.x * scale,
      top: rect.top + rect.height * STACK_ANCHOR_Y - STACK_ANCHOR_REF_Y * scale,
    }
    // Le milieu de la bande, relu dans le repère : c'est là que les forets
    // de face viennent se poser (voir vueOf).
    const milieu = rect.top + rect.height / 2
    stackedVueDY =
      ((milieu - stage.top) / (REF_VIEW.h * scale)) * 100 - STACK_VUE_REF
    stackedVueX =
      ((rect.left + rect.width / 2 - stage.left) / (REF_VIEW.w * scale)) * 100
    return
  }

  const scale = rect.width / REF_STAGE.w
  stage = {
    scale,
    left: rect.left - REF_STAGE.x * scale,
    top: rect.top - REF_STAGE.y * scale,
  }
}

/**
 * Facteur à appliquer aux tailles exprimées en unités du monde pour qu'elles
 * gardent la même taille apparente *relative* à la composition.
 *
 * Un objet du monde se projette en `monde / viewHeight * innerHeight` pixels.
 * viewHeight ne dépend que de la caméra, donc à monde constant la taille à
 * l'écran suit la hauteur de la fenêtre et non l'homothétie. Ce rapport
 * corrige exactement cet écart, et vaut 1 à la taille de référence.
 */
function stageFit() {
  return (stage.scale * REF_VIEW.h) / window.innerHeight
}

const tanFov = () => Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2)

/** De la place d'un point dans le monde, à la sienne en % du repère. */
function toRef(v, out) {
  const halfH = tanFov() * (camera.position.z - v.z)
  const sx = ((v.x / (halfH * camera.aspect) + 1) / 2) * window.innerWidth
  const sy = ((1 - v.y / halfH) / 2) * window.innerHeight
  out.x = ((sx - stage.left) / (REF_VIEW.w * stage.scale)) * 100
  out.y = ((sy - stage.top) / (REF_VIEW.h * stage.scale)) * 100
  return out
}

/** D'un point en % du repère de référence, à sa place dans le monde. */
function toWorld(px, py, depth, out) {
  const sx = stage.left + (px / 100) * REF_VIEW.w * stage.scale
  const sy = stage.top + (py / 100) * REF_VIEW.h * stage.scale
  const ndcX = (sx / window.innerWidth) * 2 - 1
  const ndcY = -((sy / window.innerHeight) * 2 - 1)

  // La perspective resserre le champ à mesure qu'on s'approche de l'œil,
  // d'où la profondeur dans le calcul de la demi-hauteur visible.
  const halfH = tanFov() * (camera.position.z - depth)
  return out.set(ndcX * halfH * camera.aspect, ndcY * halfH, depth)
}

/**
 * Relève la transform d'un foret telle qu'elle est à l'instant — animation
 * de transition comprise —, dans le vocabulaire des réglages : pourcentages
 * du viewport de référence, échelle relative au groupe, angles en radians.
 *
 * La pointe et le centre y figurent tous les deux : la pose se cadre sur le
 * centre, la transition sur la pointe, et c'est selon l'étape qu'on décrit
 * l'un ou l'autre.
 */
function readTransform(d) {
  const centre = toRef(d.pivot.position, { x: 0, y: 0 })
  const pointe = toRef(drillTip(d, TIP_POS), { x: 0, y: 0 })
  const r = (v) => Math.round(v * 1000) / 1000

  return {
    foret: d.key,
    empile: isStacked,
    viewport: { w: window.innerWidth, h: window.innerHeight },
    // Où en est la chorégraphie au moment du relevé.
    transition: {
      couche: r(d.flat),
      glissement: r(d.glide),
      redressement: r(d.top),
    },
    pointe: { x: r(pointe.x), y: r(pointe.y) },
    centre: { x: r(centre.x), y: r(centre.y) },
    z: r(d.pivot.position.z),
    // Échelle relative, comme `scale` dans les réglages : l'échelle du groupe
    // et l'homothétie de la fenêtre en sont retirées.
    scale: r(d.pivot.scale.x / (settings.groupScale * stageFit())),
    pitch: r(normalizeAngle(d.pivot.rotation.x)),
    roll: r(normalizeAngle(d.pivot.rotation.z)),
    yaw: r(d.cfg.yaw),
  }
}

/** La pointe du foret, dans le monde, telle que sa pose du moment la place. */
function drillTip(d, out) {
  return out
    .copy(d.pivot.position)
    .addScaledVector(
      HEAD_AXIS.set(0, 1, 0).applyEuler(d.pivot.rotation),
      drillHalfLength(d),
    )
}

function applyDrillScale(d) {
  // Trois tailles pour trois temps : celle de la pose, celle du foret couché,
  // celle de l'arrivée. Les deux mélanges s'enchaînent sur la même valeur.
  const st = stations()
  const vue = vueOf(d)
  let scale = lerp(pose(d).scale, st.couche.scale, d.flat)
  scale = lerp(scale, vue.scale, d.top)
  scale = lerp(scale, vue.scale, d.axial)
  // Le gros plan final : la pièce seule au centre peut prendre plus de place
  // qu'elle n'en avait à côté d'une fiche.
  const plein = pleinOf(d)
  if (plein) scale = lerp(scale, plein.scale * stackedZoom(), d.final)
  d.pivot.scale.setScalar(settings.groupScale * scale * stageFit())
}

/** Demi-longueur du foret dans les unités du monde, une fois mis à l'échelle. */
function drillHalfLength(d) {
  return 0.5 * d.pivot.scale.x
}

/**
 * Pose du foret, en pourcentage du viewport de référence : 0 % à gauche / en
 * haut, 100 % à droite / en bas, 50 % au centre. Les valeurs sortent largement
 * de 0..100, le foret étant en fond perdu — son centre tombe hors de l'écran.
 */
/* ---------- La dernière section : le reel ----------

   Un bloc de page, et non un plan de la scène : un aplat et une vidéo ne
   demandent aucun rendu 3D, et une vidéo passée en texture coûterait un
   transfert GPU par image pour exactement la même image.

   Sa montée n'est pas écrite ici. Il est dans le flux, après la piste, et
   c'est le défilement du document qui le fait passer par-dessus la scène
   épinglée — le navigateur compose, il n'y a rien à synchroniser. Ne reste
   donc que la lecture, qui est un interrupteur : d'où la garde sur
   `reelPlaying`, un play() à chaque image rendant la promesse soixante fois
   par seconde, pour rien.                                                 */

const reelVideo = document.querySelector('.reel__video')

// Trois états, et il en faut bien trois. `reelWanted` est ce que le
// défilement demande, `reelAwake` si la fenêtre est devant nous, et
// `reelActual` ce que l'élément fait réellement. Les deux premiers se
// décident séparément — l'un au scroll, l'autre au focus — et c'est leur
// produit qui pilote le troisième.
//
// Un seul drapeau ne suffisait pas : mettre la vidéo en pause au départ du
// focus aurait menti au suiveur du défilement, qui l'aurait crue toujours en
// lecture et n'aurait plus jamais rien relancé au retour.
let reelWanted = false
let reelAwake = !document.hidden
let reelActual = false

function syncReel() {
  if (!reelVideo) return
  const play = reelWanted && reelAwake
  if (play === reelActual) return
  reelActual = play
  if (play) {
    // La lecture automatique peut être refusée — c'est une promesse, et elle
    // est rejetée sans bruit si le navigateur n'en veut pas. On ne la laisse
    // pas remonter en erreur non capturée pour autant.
    reelVideo.play().catch(() => {})
  } else {
    // En pause, et sans retour au début : une vidéo d'une minute vingt ne se
    // regarde pas en trois fois depuis le générique.
    reelVideo.pause()
  }
}

/**
 * @param {number} t  part de l'écran que le reel recouvre, de 0 à 1
 */
function driveReel(t) {
  // La vidéo part une fois la section posée, pas pendant qu'elle monte :
  // c'est le propos de la section, pas un décor de sa transition.
  reelWanted = t > 0.98
  syncReel()
}

function placeDrill() {
  // Rapprochement du centre : 0 quand la souris est en bas à droite, 1 quand
  // elle est en haut à gauche — la même convention que l'étirement des
  // lasers, pour que la scène réagisse d'un seul tenant.
  //
  // current.y est déjà orienté vers le haut, d'où le signe opposé à X : les
  // additionner tels quels ferait s'annuler les deux moitiés sur la
  // diagonale, et le rapprochement ne bougerait plus.
  const drive = (1 - current.x + (1 + current.y)) / 4
  const pull = drive * settings.parallax
  for (const d of drills) {
    const c = d.cfg
    const p = pose(d)

    // d.enter est la course d'entrée au chargement : les forets arrivent de
    // la droite et viennent se poser sur leur position de réglage. Hors
    // chargement il vaut 0.
    //
    // En pose empilée les forets sont déjà posés dans le bas de l'écran :
    // leur place ne se compte plus depuis le groupe, qui cadre la diagonale
    // de la maquette, mais directement dans le repère de référence.
    let px = (isStacked ? 0 : settings.groupX) + p.x + d.enter
    let py = (isStacked ? 0 : settings.groupY) + p.y

    // Le déplacement se fait vers le centre du cadre, donc en diagonale pour
    // des forets posés en bas à droite. Chaque foret a son amplitude : le
    // plus proche bouge le plus, ce qui creuse la profondeur au lieu de
    // translater le décor en bloc.
    //
    // Il continue de jouer pendant la bascule, et c'est volontaire. La pose
    // sert de station de départ à la chorégraphie, donc l'éteindre déplacerait
    // cette station de toute son amplitude — j'ai mesuré le saut, il vaut une
    // bonne soixantaine de pixels. Le laisser vivre ne coûte que la
    // respiration elle-même, de l'ordre du pixel sur la durée d'une bascule.
    const dx = 50 - px
    const dy = 50 - py
    const len = Math.hypot(dx, dy) || 1
    px += (dx / len) * pull * c.parallax
    py += (dy / len) * pull * c.parallax

    // La pose : c'est le centre du foret qui porte le cadrage, le foret étant
    // en fond perdu — sa pointe tombe où elle tombe.
    toWorld(px, py, c.z, d.pivot.position)

    // Les forets qui n'ont pas encore de rôle à jouer s'arrêtent là : leur
    // pose suffit.
    if (!d.hero && d.axial <= 0) continue

    // La transition, elle, est cadrée de bout en bout sur la pointe : c'est
    // elle qu'on suit du regard, et un cadrage qui passerait du centre à la
    // pointe en cours de route ferait repartir le foret en arrière.
    const st = stations()

    // Le foret se couche là où sa pointe se trouve déjà : sa place de départ
    // n'est pas un réglage, elle se lit sur la pose. Sans ça la pointe
    // rejoignait d'abord une station arbitraire — vers la droite, puis vers
    // le bas — avant de repartir : des déplacements que rien ne justifie à
    // l'écran, et qui brouillent la lecture du mouvement.
    //
    // L'orientation et la demi-longueur sont celles de la **pose**, pas celles
    // du moment : c'est ce qui tient la pointe immobile pendant que le foret
    // se couche et se réduit.
    const poseHalf = 0.5 * settings.groupScale * p.scale * stageFit()
    REST_TIP.copy(d.pivot.position).addScaledVector(
      HEAD_AXIS.set(0, 1, 0).applyEuler(POSE_EULER.set(d.posePitch, 0, d.poseRoll)),
      poseHalf,
    )
    const rest = toRef(REST_TIP, REF_POINT)

    // Le premier temps ne fait donc que coucher le foret, sur place ; le
    // second mène la pointe à la station couchée, le troisième à l'axe. Le
    // chapitre suivant la fait sortir par la gauche.
    //
    // Le second foret, lui, n'a ni temps couché ni redressement : il arrive
    // de la droite, déjà dans l'axe, et ne fait que rejoindre sa place.
    const vue = vueOf(d)
    let tipX
    let tipY
    let pivotZ
    let blend

    if (d.hero) {
      tipX = lerp(lerp(lerp(rest.x, st.couche.x, d.glide), vue.x, d.top), st.sortieX, d.leave)
      tipY = lerp(lerp(rest.y, stackY(st.couche.y), d.glide), vue.y, d.top)
      pivotZ = lerp(lerp(c.z, st.couche.z, d.glide), vue.z, d.top)
      blend = d.flat
    } else {
      // L'entrée se fait en deux dimensions, pas seulement en abscisse : les
      // trois premiers forets viennent du côté droit, à hauteur d'arrivée, et
      // celui de la plaquette monte du coin. Une seule interpolation, et la
      // trajectoire est simplement la droite qui joint les deux points.
      const ent = entreeOf(d)
      // L'éclaté recadre : la tête grossit autour de sa pointe, donc elle
      // s'étale vers l'arrière de l'outil et déborde du cadre si la pointe
      // reste là où l'arrivée l'avait posée. `cadre` est la place de cette
      // pointe une fois la tête ouverte — relevée à l'œil, comme les autres
      // stations.
      //
      // Et le dernier temps recadre une seconde fois : le fût parti, la tête
      // reste seule et vient au centre du cadre. `plein` est la place de la
      // pointe à ce moment-là.
      // `vue` sort déjà de vueOf recalée ; les deux recadrages de l'éclaté,
      // eux, sont écrits dans le repère et demandent le même décalage.
      const cad = cadreOf(d)
      const fin = pleinOf(d)
      const cadY = cad ? stackY(cad.y) : vue.y
      const finY = fin ? stackY(fin.y) : cadY
      const cadX = cad ? stackX(d, cad.x) : vue.x
      const finX = fin ? stackX(d, fin.x) : cadX
      tipX = lerp(
        lerp(lerp(lerp(ent.x, vue.x, d.pass), cadX, d.split), finX, d.final),
        st.sortieX, d.leave,
      )
      tipY = lerp(
        lerp(lerp(ent.y, vue.y, d.pass), cadY, d.split),
        finY,
        d.final,
      )
      pivotZ = lerp(vue.z, fin ? fin.z : vue.z, d.final)
      blend = d.axial
    }

    // De la pointe au pivot : l'axe du foret tel que sa pose courante
    // l'oriente, multiplié par sa demi-longueur du moment. Il donne aussi la
    // profondeur à laquelle la pointe se trouve — pointée vers l'œil, elle
    // est loin devant le pivot, et c'est à cette distance-là que la
    // perspective doit être calculée.
    const off = HEAD_AXIS.set(0, 1, 0)
      .applyEuler(d.pivot.rotation)
      .multiplyScalar(drillHalfLength(d))

    toWorld(tipX, tipY, pivotZ + off.z, TIP_POS)

    // C'est la pointe qu'on interpole, et le pivot qui s'en déduit — et non
    // l'inverse. Mélanger les deux positions de pivot laisserait la pointe
    // dériver pendant que le foret tourne et se réduit : le pivot irait bien
    // d'un point à l'autre, mais le bout du foret, lui, décrirait sa propre
    // courbe. Ici la pointe suit exactement le chemin qu'on lui donne.
    // À l'arrêt comme en transition, la place du foret se déduit toujours de
    // sa pointe — il n'y a pas de branche qui le poserait autrement. Une
    // bascule à `flat === 0` le replaçait par son centre alors que sa
    // rotation, lissée, était encore à mi-chemin : la tête partait hors champ
    // le temps que l'angle rattrape. Ici tout converge ensemble.
    TIP_POS.lerpVectors(REST_TIP, TIP_POS, blend)

    d.pivot.position.subVectors(TIP_POS, off)

    // ---- Visée ----
    //
    // En pose de présentation le foret pointe vers l'œil : mesuré, les angles
    // relevés à la main valent la direction pivot→caméra à 0,6° près. Mais
    // cette orientation n'est juste qu'à la place d'arrivée. Ailleurs sur le
    // rail, le même angle n'est plus aligné sur le rayon visuel et le corps
    // s'étale vers le point de fuite — c'est-à-dire vers le centre de
    // l'écran. Relevé à l'allumage : pointe à 145 %, mais emprise [56 %,
    // 171 %]. Le foret « apparaissait » au milieu du cadre.
    //
    // Reculer la station d'entrée ne soigne pas ça : le corps converge vers
    // le point de fuite, donc repousser la pointe à 350 % ne gagne que
    // quelques points — et rend la traversée interminable.
    //
    // Ici l'axe suit le rayon pendant tout le trajet. Pivot, pointe et œil
    // alignés : l'emprise écran se réduit à la tête, où que le foret soit.
    // À l'arrivée la visée retombe sur la pose relevée, au demi-degré près —
    // le cadrage final ne bouge donc pas.
    // Seulement sur le rail. Le héros joue sa bascule avec les angles
    // relevés à la main, intacts : sa visée n'entre qu'à la sortie, et comme
    // les deux coïncident à l'arrivée, le raccord ne se voit pas. Les autres
    // ne font que glisser, donc ils visent tout du long.
    //
    // `aim: false` la coupe pour un foret qu'on veut voir de biais : sa pose
    // d'arrivée n'est pas alignée sur le rayon, et la visée l'y ramènerait.
    // Il entre alors par un coin, hors cadre — c'est sa trajectoire qui tient
    // l'emprise écran, là où les autres comptent sur l'alignement.
    // `aim: false` ne vaut que pour l'arrivée de biais. L'éclaté, lui, a
    // justement besoin de la visée : c'est elle qui couche l'axe de l'outil
    // sur le rayon visuel, et c'est ce qui donne à la fois la tête pointée
    // vers l'utilisateur et un fût qui recule droit vers le fond — sur le
    // même mouvement, puisque les deux suivent le même axe.
    const aim = d.cfg.aim === false ? d.split * (d.cfg.eclate?.visee ?? 1) : d.hero ? d.leave : d.axial
    if (aim > 0) {
      AIM_RAY.subVectors(TIP_POS, camera.position).normalize()
      AIM_PIVOT.copy(TIP_POS).addScaledVector(AIM_RAY, drillHalfLength(d))
      d.pivot.position.lerp(AIM_PIVOT, aim)
      // L'axe du modèle regarde l'œil, soit l'opposé du rayon.
      AIM_QUAT.setFromUnitVectors(AIM_UP, AIM_RAY.negate())
      d.pivot.quaternion.slerp(AIM_QUAT, aim)
    }
  }
}

window.addEventListener('resize', resize)

// La pose de repos est posée directement : `resize()` appelle `placeDrill`
// avant le premier tour de boucle, et celui-ci lit `poseRoll`/`posePitch`
// pour situer la pointe. Sans ça le foret partait d'un angle nul.
for (const d of drills) {
  d.pivot.rotation.z = d.poseRoll = pose(d).roll
  d.pivot.rotation.x = d.posePitch = pose(d).pitch
}

resize()

// Une passe de synchro : chaque contrôleur pousse sa valeur par défaut dans la
// scène, pour que `settings` soit vraiment l'unique source de vérité.
gui.controllersRecursive().forEach((c) => c._onChange && c._callOnChange())

// Tout replié, et d'un seul endroit. Le panneau a grossi dossier après
// dossier, chacun décidant pour lui-même s'il s'ouvrait ou non : à l'arrivée
// il fallait dérouler pour voir ce qu'il contenait. Une règle, une ligne —
// on ouvre ce sur quoi on travaille.
gui.foldersRecursive().forEach((f) => f.close())

/* ---------- Révélation ----------

   Le passage de synchro ci-dessus vient de pousser tous les réglages dans la
   scène. On remet donc à zéro ce qui doit apparaître, puis on branche chaque
   remontée sur l'arrivée de son fichier. L'ordre n'est pas imposé : si le
   foret arrive avant l'HDRI, il se rallume avant, c'est tout.               */

const DRILL_ENTER_FROM = 70

const targets = {
  concrete: new THREE.Color(settings.concreteColor),
  normalScale: settings.normalScale,
  env: settings.envIntensity,
  laser: settings.laserIntensity,
  drillEnv: settings.drillEnv,
  drillIridescence: settings.drillIridescence,
}

const dark = new THREE.Color(CONCRETE_DARK)
const steelColor = new THREE.Color(steel.color)

wallMaterial.color.copy(dark)
wallMaterial.normalScale.set(0, 0)
scene.environmentIntensity = 0
laserUniforms.uIntensity.value = 0
drills.forEach((d) => (d.pivot.visible = false)) // la synchro vient de les rallumer

// Le soleil est la seule source au départ : sans lui le mur resterait noir
// même une fois sa photo chargée. Il monte avec elle.
onLoaded('base', () => {
  tween(1.4, (k) => {
    wallMaterial.color.copy(dark).lerp(targets.concrete, k)
    lightGain = k
  })
})

// « Gonflement » du relief : la normale n'existait pas, elle prend son épaisseur.
onLoaded('normal', () => {
  tween(1.6, (k) => wallMaterial.normalScale.set(targets.normalScale * k, targets.normalScale * k), {
    ease: easeInOut,
    delay: 0.2,
  })
})

onLoaded('env', () => {
  tween(1.5, (k) => (scene.environmentIntensity = targets.env * k))
})

// Les forets se rallument, puis les lasers s'amorcent derrière eux.
//
// Chaque foret s'allume à l'arrivée de son fichier : les deux du fond sont
// nettement plus lourds que celui de devant et les attendre retarderait toute
// la scène. Ils entrent donc un peu après, ce qui se lit comme un
// échelonnement voulu plutôt que comme un retard.
const DRILL_ENTER_DURATION = 1.6

function igniteDrill(entry) {
  entry.pivot.visible =
    settings.drillVisible && entry.cfg.visible && entry.cfg.decor !== false

  // Entrée par la droite. Les forets sont déjà en fond perdu à l'arrêt : 70 %
  // de viewport suffisent à les sortir entièrement du cadre. La décélération
  // fait qu'ils arrivent vite puis se posent, au lieu de glisser à vitesse
  // égale.
  entry.enter = DRILL_ENTER_FROM
  placeDrill()
  tween(DRILL_ENTER_DURATION, (k) => {
    entry.enter = DRILL_ENTER_FROM * (1 - k)
    placeDrill()
  })

  // Il se rallume un peu plus vite qu'il n'avance, pour entrer déjà éclairé
  // plutôt que de s'allumer une fois immobile.
  //
  // Le tween ne touche plus aux matériaux : il ne fait qu'avancer `reveal`.
  // C'est la boucle qui écrit l'aspect, une seule fois par image, à partir de
  // `reveal × dim` — sans quoi les deux se recouvriraient, la dernière
  // écriture de l'image gagnant au hasard de l'ordre.
  tween(1.4, (k) => (entry.reveal = k))
}

onLoaded('model', () => {
  tween(1.2, (k) => (laserUniforms.uIntensity.value = targets.laser * k), {
    delay: 0.5,
    ease: easeInOut,
  })
})

// Typographie : une classe suffit, l'échelonnement est en CSS.
onLoaded('fonts', () => document.body.classList.add('fonts-ready'))

// Les images du DOM (lettrage, filet, dégradé du bouton) et les polices sont
// suivies ici : le chargeur « écoute le chargement des images », pas seulement
// celui des textures 3D.
document.fonts.ready.then(() => markLoaded('fonts'))

Promise.all(
  [...document.images].map((img) =>
    img.complete ? Promise.resolve() : new Promise((res) => {
      img.addEventListener('load', res, { once: true })
      img.addEventListener('error', res, { once: true }) // une image manquante
    }),                                                   // ne doit pas bloquer
  ),
).then(() => markLoaded('images'))

let loaderUI = null
mountLoader(document.querySelector('#loader')).then((ui) => (loaderUI = ui))

// La barre, elle, se retire toute seule au dernier octet reçu : voir reveal.js.
whenAllLoaded(() => {
  document.body.classList.add('is-ready')
  document.querySelector('.hero').removeAttribute('aria-busy')
})



/* ---------- Fraisage piloté par le défilement ----------

   Le défilement est celui du document, et rien d'autre : la page est haute
   pour de bon, `html` ne masque plus son débordement, et la molette comme le
   doigt sont rendus au navigateur. Ce qui se lisait ici n'est donc plus un
   compteur que l'on nourrissait d'événements, mais `scrollY`.

   Le lissage du régime de l'outil est volontairement dissymétrique : attaque
   rapide pour que le foret accélère sous le doigt, retombée lente pour qu'il
   redescende en roue libre. C'est ce décalage qui donne l'inertie.        */

// Vitesse de référence, en pixels par seconde, à laquelle le gain est atteint.
const SCROLL_REF = 2600

let scrollPixels = 0 // pixels accumulés depuis la dernière image
let scrollSpeed = 0 // px/s, lissé
let lastScrollY = window.scrollY

/* ---------- Pilotage de la transition ----------

   Deux régimes, et c'est volontaire. Au début d'un chapitre le défilement
   pilote l'animation au pixel : l'utilisateur sent qu'il la tient, il en est
   l'auteur. Passé un seuil, le chapitre « bascule » — et c'est la **page**
   qui s'envole jusqu'à la station suivante.

   C'est la différence avec la première version de cette bascule. Elle
   déplaçait l'animation sans déplacer la page, ce qui demandait de simuler
   le défilement : la barre ne disait plus où l'on était. Ici le vol est un
   `scrollTo` de Lenis — la page va réellement là où la station se trouve, et
   l'animation suit, puisqu'elle ne lit que `scrollY`. Rien à synchroniser,
   et la barre reste honnête.

   Sans cette bascule on peut lâcher la molette au milieu d'une chorégraphie
   et rester planté dans un entre-deux que personne n'a dessiné : un foret à
   moitié couché, deux fiches à moitié visibles. Les états intermédiaires
   sont des passages, pas des destinations.                                */

// Avancement de la transition, en pixels défilés — c'est `scrollY`, borné à
// la course.
let transitionPixels = 0
let transition = 0 // le même, lissé, de 0 au nombre de chapitres

// La station où la scène se repose, et le vol qui l'y mène. Il y en a une
// par chapitre, et pas une de plus : le reel n'en est pas une.
//
// Il n'est pas une chorégraphie — c'est la page qui le fait monter — et il
// arrive donc au défilement, comme n'importe quelle section de n'importe
// quelle page. Le faire basculer reviendrait à décider à la place du lecteur
// d'un geste qui n'a rien à jouer.
let station = 0
let committing = false
// L'heure du décollage, pour le garde-fou de `driveStations`.
let committedAt = 0

/** Ce que coûte un chapitre, en pixels : la pause, puis la course. */
function chapterCost() {
  return settings.transitionHold + settings.transitionRange
}

/** La course des chapitres, en pixels de défilement. */
function totalCourse() {
  return chapterCost() * CHAPTERS
}

/** Où la page doit être pour que la station k soit en place. */
function stationPixels(k) {
  return k * chapterCost()
}

/**
 * Ce que le défilement demande, en chapitres.
 *
 * Chaque chapitre s'ouvre sur une pause : les premiers pixels défilés après
 * une station ne font rien avancer. C'est ce qui donne à chaque section le
 * temps d'être lue, au lieu d'être survolée en passant.
 *
 * `transitionPixels` étant borné à la course, la montée du reel rend
 * toujours CHAPTERS : la bascule y voit une station atteinte, et se tait.
 */
function askedChapters() {
  const cost = chapterCost()
  const n = Math.min(Math.floor(transitionPixels / cost), CHAPTERS)
  const within = transitionPixels - n * cost
  const run = Math.max(within - settings.transitionHold, 0) / Math.max(settings.transitionRange, 1)
  return Math.min(n + run, CHAPTERS)
}

/* ---------- La hauteur de la page ----------

   La scène est épinglée — canvas, héros, fiches, annotations sont tous en
   `position: fixed` —, donc rien d'elle ne fait de hauteur. C'est la piste
   qui en fait : un bloc vide, haut de toute la course, qui donne au document
   de quoi défiler pendant que la scène se joue sur place.

   Puis le reel, dans le flux juste après, haut d'un écran. Il monte donc par
   dessus la scène épinglée au seul fait du défilement, sans une ligne de
   JavaScript — c'est l'idiome du site cité en référence, et c'est aussi le
   plus solide : le navigateur compose, il n'y a rien à synchroniser.

   La piste mesure la course **plus un écran** : le dernier écran de piste est
   celui que le reel met à monter, et sans lui il commencerait à recouvrir la
   dernière section avant qu'elle ait fini de se jouer.                    */

function layoutScroll() {
  // La course, l'écran que le reel met à monter, et le biseau.
  //
  // Le biseau n'est pas un détail de forme ici : le reel entre par son coin
  // droit, qui est plus haut que son bord gauche de toute cette valeur. Sans
  // elle dans le compte, le coin jaune était déjà monté d'un quart d'écran
  // au moment où la dernière station se pose — les annotations s'effaçaient
  // avant d'avoir paru, et la section s'arrêtait sur une pièce nue barrée de
  // jaune. La piste doit mener jusqu'à la station, pas jusqu'à son abord.
  if (runway) {
    runway.style.height = `${totalCourse() + window.innerHeight + reelBevel()}px`
  }
  // La marge négative du reel lui rend ce que le biseau lui ajoute : sa place
  // dans le flux est celle d'un bloc haut d'un écran, ni plus ni moins.
  if (reel) reel.style.setProperty('--bevel', `${reelBevel()}px`)
}

// Au rechargement, le navigateur restaure la position de défilement — et la
// scène se retrouverait montée au milieu d'un chapitre, sans la révélation
// qui la précède. On reprend la main : la page s'ouvre sur son héros.
if ('scrollRestoration' in history) history.scrollRestoration = 'manual'


window.addEventListener('scroll', () => {
  const y = window.scrollY
  // Le régime de l'outil suit le geste dans les deux sens : remonter fraise
  // autant que descendre.
  scrollPixels += Math.abs(y - lastScrollY)
  lastScrollY = y
  transitionPixels = Math.min(Math.max(y, 0), totalCourse())
}, { passive: true })

// Et une fois au montage : un rechargement peut arriver avec la page déjà
// défilée, et l'événement, lui, n'arrive qu'au geste suivant.
transitionPixels = Math.min(Math.max(window.scrollY, 0), totalCourse())

/**
 * Scrub tant qu'on reste près de la station, vol au-delà.
 *
 * Appelée une fois par image, après que `scrollY` a été relu.
 */
function driveStations() {
  if (committing) {
    // Garde-fou : `onComplete` est la voie normale, mais un vol interrompu —
    // un `scrollTo` concurrent, une ancre, une inertie native sur un
    // navigateur tactile — laisserait la bascule verrouillée pour de bon.
    // Arrivé à destination, on rend la main quoi qu'il arrive ; et passé le
    // temps du vol, on la rend même si la page n'y est pas, sans quoi un vol
    // avorté condamnerait le reste de la page.
    const perdu = performance.now() - committedAt > (settings.transitionFlight + 0.5) * 1000
    if (perdu || Math.abs(window.scrollY - stationPixels(station)) < 1.5) committing = false
    return
  }

  const asked = askedChapters()
  const away = asked - station
  const next = away >= settings.transitionCommit ? station + 1
    : away <= -settings.transitionCommit ? station - 1
    : station

  if (next === station || next < 0 || next > CHAPTERS) return

  station = next
  committing = true
  committedAt = performance.now()
  lenis.scrollTo(stationPixels(station), {
    duration: settings.transitionFlight,
    lock: true, // le défilement est ignoré le temps du vol
    easing: (t) => easePow(t, settings.transitionPunchFlight),
    onComplete: () => (committing = false),
  })
}

function spinBoost(dt) {
  const instant = scrollPixels / Math.max(dt, 1e-3)
  scrollPixels = 0

  // Constantes de temps : 60 ms pour monter, 420 ms pour redescendre.
  const tau = instant > scrollSpeed ? 0.06 : 0.42
  scrollSpeed += (instant - scrollSpeed) * (1 - Math.exp(-dt / tau))

  const drive = Math.min(scrollSpeed / SCROLL_REF, 1)
  return 1 + drive * settings.spinScrollBoost
}

/* ---------- Compteur de FPS ----------

   Outil d'atelier lui aussi : il surveille ce que coûte un réglage pendant
   qu'on le tourne. En production il n'a rien à afficher, et `fpsEl` reste
   nul — les deux endroits qui l'écrivent le savent. */

const fpsEl = import.meta.env.DEV ? document.createElement('div') : null
if (fpsEl) {
  fpsEl.id = 'fps'
  fpsEl.textContent = '-- fps'
  document.body.appendChild(fpsEl)
}

let framesSinceSample = 0
let lastSampleAt = 0

/* ---------- Boucle ---------- */

const clock = new THREE.Clock()
let t = 0
clock.getElapsedTime()

// Plafond à 60 images/s. requestAnimationFrame suit le moniteur (120/144 Hz sur
// beaucoup d'écrans) : sans ce filtre, la scène tournerait deux fois plus vite
// en consommation GPU pour un rendu visuellement identique.
const FRAME_BUDGET = 1 / 60
// Tolérance : sur un écran 60 Hz, requestAnimationFrame livre des intervalles
// qui oscillent autour de 16,7 ms. Comparés strictement au budget, ceux qui
// passent dessous sautent une image et le débit s'effondre vers 48 fps. La
// marge laisse passer la gigue sans jamais laisser filer un écran 120 Hz, dont
// les intervalles sont deux fois plus courts.
const FRAME_TOLERANCE = FRAME_BUDGET * 0.25
let accumulated = 0

function tick(now) {
  // Lenis avance sur la même horloge que le rendu : une seule boucle, donc
  // la position de défilement et l'image qu'on en tire sont du même instant.
  lenis.raf(now)

  if (!running) return
  requestAnimationFrame(tick)

  // getDelta() ne met pas elapsedTime à jour : on cumule le temps nous-mêmes.
  const dt = Math.min(clock.getDelta(), 0.1)

  // Le temps écoulé est toujours encaissé ; on ne rend que quand le budget
  // d'une image est atteint, et le dt transmis à l'animation est celui du
  // temps réellement écoulé depuis le dernier rendu — pas de ralenti.
  accumulated += dt
  if (accumulated < FRAME_BUDGET - FRAME_TOLERANCE) return
  const frameDt = accumulated
  accumulated = 0

  t += frameDt

  // Moyenne glissante sur une seconde : un affichage par image serait illisible.
  framesSinceSample++
  if (now - lastSampleAt >= 500) {
    const fps = (framesSinceSample * 1000) / (now - lastSampleAt)
    if (fpsEl) fpsEl.textContent = `${Math.round(fps)} fps`
    framesSinceSample = 0
    lastSampleAt = now
  }

  // Sans souris, la lumière dérive toute seule en Lissajous très lent.
  if (!hasPointer) {
    target.set(Math.sin(t * 0.11) * 0.7, Math.cos(t * 0.08) * 0.5)
  }

  // Le « paresseux » : interpolation très molle vers la cible.
  current.lerp(target, settings.laziness)

  // Respiration résiduelle, pour que la lumière ne soit jamais figée.
  const driftX = Math.sin(t * 0.21) * 0.06
  const driftY = Math.cos(t * 0.17) * 0.05

  sun.position.set(
    (current.x + driftX) * viewWidth * 0.5,
    (current.y + driftY) * viewHeight * 0.5,
    settings.sunDistance + Math.sin(t * 0.13) * 0.3,
  )
  // lightGain est la montée du chargement : la boucle réécrivant l'intensité
  // à chaque image, une interpolation posée directement dessus serait effacée.
  sun.intensity = (settings.sunIntensity + Math.sin(t * 0.3) * settings.sunIntensity * 0.08) * lightGain
  ambient.intensity = settings.ambientIntensity * lightGain

  fill.position.set(-current.x * viewWidth * 0.3, -current.y * viewHeight * 0.3, 5)

  // Le foret tourne lentement et se penche vers le curseur.
  // Curseur à droite : faisceaux au repos. Curseur à gauche : ils s'étirent
  // vers la gauche. Suivi propre, un peu plus vif que celui de la lumière,
  // pour que le geste reste lisible sans casser la lenteur de la scène.
  const sweepTarget = ((1 - current.x) / 2) * settings.laserSweep
  laserSweep += (sweepTarget - laserSweep) * 0.08

  // La diagonale de la maquette est la pose de repos ; le curseur ne fait que
  // l'écarter un peu. Sans ce terme de base, le lerp ramenait le foret droit.
  // Un seul calcul d'accélération par image — spinBoost consomme le compteur
  // de pixels défilés, l'appeler trois fois le viderait dès le premier foret.
  const boost = spinBoost(frameDt)
  const rollTilt = -current.x * settings.tilt
  const pitchTilt = current.y * settings.tilt

  // Scrub, puis vol : c'est ici que la bascule décide, une fois `scrollY`
  // relu par l'écouteur.
  driveStations()

  // Avancement de la transition, lissé. Un lissage léger, et non un plafond :
  // l'inertie vient de Lenis, en amont, et la scène n'a plus qu'à ne pas
  // sauter d'une image à l'autre. Un plafond, sous défilement réel,
  // laisserait la page partir devant la scène — on verrait la barre arriver
  // en bas alors que le foret en est encore au deuxième chapitre.
  transition += (askedChapters() - transition) * settings.transitionEase

  // Chaque chapitre lit sa propre unité de la course : le premier de 0 à 1,
  // le deuxième de 1 à 2, et ainsi de suite. `chapters[0]` n'existe pas —
  // les chapitres sont numérotés comme les sections qu'ils amènent.
  const chapters = [0]
  for (let k = 1; k <= CHAPTERS; k++) chapters[k] = choreoEase(clamp01(transition - (k - 1)))
  const exit = chapters[1]

  // ---- Le reel ----
  //
  // Il n'est plus piloté : il est dans le flux, et c'est le défilement qui le
  // fait monter par-dessus la scène épinglée. Reste à savoir **de combien**
  // il la recouvre — la plaquette s'éteint derrière lui, et ses annotations
  // avec. Cela se lit sur `scrollY` seul, sans interroger la mise en page.
  // Le recouvrement part de la dernière station — le reel n'est pas encore à
  // l'écran, la piste va jusque-là — et dure le temps que son coin droit
  // traverse la hauteur de l'écran **plus** le biseau, puisque c'est de
  // cette hauteur-là qu'il a à monter.
  const mur = clamp01(
    (window.scrollY - totalCourse()) / Math.max(window.innerHeight + reelBevel(), 1),
  )
  driveReel(mur)

  // Avancement de la bascule. Seul le foret qui reste la joue ; les autres
  // ont déjà quitté le champ quand elle commence.
  const topSpan = Math.max(settings.topTo - settings.topFrom, 1e-3)
  // Sur la course **brute**, pas sur `exit`. Les trois temps portent déjà
  // chacun leur adoucissement dans `phase()` ; les asseoir sur une valeur
  // elle-même adoucie revenait à composer deux courbes en S. Le produit des
  // deux pentes creusait les extrémités et raidissait le milieu d'autant —
  // le foret traînait, partait d'un coup, puis traînait à nouveau. Une seule
  // courbe, une seule fois : c'est ce qui se lit comme un geste tenu.
  //
  // `exit` reste adouci pour ce qu'il pilote par ailleurs — les faisceaux,
  // les fiches, le dégagement des forets de fond.
  const topRaw = clamp01((clamp01(transition) - settings.topFrom) / topSpan)

  // Trois temps, et pas un seul mouvement : le foret se couche d'abord à
  // l'horizontale, glisse tranquillement jusqu'à sa place, puis se redresse
  // vers nous pour montrer ses taillants. Les bornes se chevauchent de deux
  // centièmes pour que les temps s'enchaînent sans marquer l'arrêt.
  const flat = phase(topRaw, 0, 0.3)
  const glide = phase(topRaw, 0.28, 0.7)
  const rise = phase(topRaw, 0.68, 1)

  // Les faisceaux passent d'une pose à la suivante au rythme des chapitres —
  // le premier au temps du glissement du foret, les autres au leur.
  const lp = { rot: 0, ...settings.laserPoses[0] }
  for (let k = 1; k <= CHAPTERS; k++) {
    const to = settings.laserPoses[k]
    if (!to) break
    const t = k === 1 ? glide : chapters[k]
    lp.x = lerp(lp.x, to.x, t)
    lp.y = lerp(lp.y, to.y, t)
    lp.flip = lerp(lp.flip, to.flip, t)
    lp.rot = lerp(lp.rot, to.rot ?? 0, t)
  }
  layoutLasers(laserSweep, lp)

  // L'ourlet jaune des taillants s'éteint à mesure que le foret se présente
  // de face : la maquette des sections produit montre un acier nu.
  cavityUniforms.uEdge.value = settings.edge * (1 - rise)

  document.body.classList.toggle('is-transitioned', exit > 0.04)

  // Quelle fiche est à l'écran. Une seule à la fois : elle paraît quand son
  // foret est arrivé, et disparaît dès que le chapitre suivant s'amorce —
  // bien avant que la suivante ne se montre. Un relais, pas un fondu croisé.
  let shown = 0
  for (let k = 1; k <= SPEC_SECTIONS; k++) {
    const arrived = k === 1 ? rise > 0.96 : chapters[k] > 0.62
    // La dernière fiche part comme les autres, au premier mouvement du
    // chapitre suivant — sauf qu'ici le chapitre suivant n'en amène pas
    // d'autre. C'est ce qui vide le cadre avant les annotations.
    const leaving = chapters[k + 1] > 0.05
    if (arrived && !leaving) shown = k
  }
  for (let k = 1; k <= SPEC_SECTIONS; k++) {
    document.body.classList.toggle(`is-spec-${k}`, shown === k)
    // De quel côté la fiche attend quand elle n'est pas à l'écran. Celle
    // qu'on a dépassée est sortie par la gauche ; celle qui vient attend à
    // droite. C'est ce qui fait lire un slider plutôt qu'un fondu : en
    // redescendant, chacune repart du côté par lequel elle était partie.
    document.body.classList.toggle(`is-past-${k}`, shown > k)
  }

  for (const d of drills) {
    // Le foret arrive pendant son chapitre et s'en va pendant le suivant.
    const arrive = chapters[d.cfg.chapter] ?? 0
    const depart = chapters[d.cfg.chapter + 1] ?? 0

    // Celui du premier chapitre est à part : il est déjà là au repos, et c'est
    // lui qui joue les trois temps de la bascule.
    d.flat = d.hero ? flat : 0
    d.glide = d.hero ? glide : 0
    d.top = d.hero ? rise : 0

    // Les autres arrivent par la droite, déjà dans l'axe — ils prennent leur
    // pose hors champ, avant même d'entrer. Et chaque relais se joue à vide :
    // le sortant a quitté le cadre avant que l'entrant n'y paraisse, sinon
    // les deux se croisent au milieu et se recouvrent.
    d.axial = d.hero ? 0 : phase(arrive, 0, 0.25)
    // L'entrée des forets du rail est une courbe en S : ils partent et
    // s'arrêtent avec la même mollesse, ce qui convient à une translation
    // latérale qu'on lit de bout en bout. `settle` lui substitue une
    // décélération pure — le foret part aussitôt, et ne fait plus que
    // ralentir jusqu'à se poser. C'est la différence entre arriver et se
    // poser, et elle ne s'entend que sur un gros plan qui descend.
    //
    // Un foret qui joue ensuite son éclaté finit de se poser plus tôt : les
    // deux temps se partagent la course du chapitre, et le second ne peut
    // pas commencer sur un outil encore en vol.
    const posed = d.cfg.eclate ? d.cfg.eclate.depuis : 1
    d.pass = d.hero
      ? 0
      : d.cfg.settle
        ? easeOut(clamp01((arrive - 0.28) / Math.max(posed - 0.28, 1e-3)))
        : phase(arrive, 0.35, 1)
    // Un foret qui joue le dernier temps ne quitte pas le cadre : c'est lui
    // qu'on y garde. Sans cette réserve, le chapitre suivant le ferait sortir
    // par la gauche en même temps qu'on essaie de le centrer.
    d.leave = d.cfg.eclate ? 0 : phase(depart, 0, 0.5)
    applyDrillScale(d)

    // L'éclaté occupe tout ce qui reste de la course une fois le foret posé.
    //
    // Adouci aux deux bouts, et non en décélération pure comme l'arrivée.
    // Les deux temps ne font pas le même travail : l'arrivée est une chute
    // qu'on rattrape, l'éclaté une pièce qu'on ouvre. Démarrée à pleine
    // vitesse, l'ouverture claquait sur un outil qui venait tout juste de
    // s'immobiliser — deux gestes vifs à la suite, sans respiration entre
    // les deux. Elle part maintenant de rien, et se pose de même.
    d.split = d.cfg.eclate
      ? eclateEase(clamp01((arrive - posed) / Math.max(1 - posed, 1e-3)))
      : 0

    // Le cinquième chapitre : le recadrage, puis les annotations. Deux temps
    // dans la même course, et dans cet ordre — on vide le cadre avant d'y
    // écrire.
    // `depart` est le chapitre d'après : pour les forets du rail c'est celui
    // qui les emporte, pour celui-ci c'est son second temps.
    //
    // Le recadrage est **fini** quand les annotations commencent, et non pas
    // en cours : les deux se partagent la course, ils ne la jouent pas
    // ensemble. C'est le « puis » de la demande — on vide le cadre, on pose
    // la pièce, et seulement là on écrit dessus.
    d.final = d.cfg.eclate
      ? eclateEase(clamp01(depart / Math.max(settings.detailsFrom, 1e-3)))
      : 0

    // Les annotations arrivent une fois la pièce posée, et la pièce s'arrête
    // alors de tourner. Pas par souci de calme — par nécessité : chaque filet
    // vise un point de la géométrie, et sur une tête qui tourne les cinq
    // points passeraient derrière l'un après l'autre, filets traversant la
    // pièce. On ne fait pas tourner ce qu'on est en train de légender.
    d.details = d.cfg.eclate
      ? eclateEase(clamp01((depart - settings.detailsFrom) /
          Math.max(1 - settings.detailsFrom, 1e-3)))
      : 0

    // Le régime de l'outil retombe à mesure que la tête s'ouvre : on passe
    // d'un foret qui fraise à une pièce qu'on examine, et une pièce qu'on
    // examine ne file pas sous l'œil. Le freinage porte sur la **vitesse**,
    // pas sur l'angle : la rotation ne recule jamais, elle ralentit.
    const brake = d.cfg.eclate
      ? lerp(1, d.cfg.eclate.frein, d.split) * (1 - d.details)
      : 1
    d.spin += settings.spinSpeed * d.cfg.spin * brake * boost * frameDt
    d.spinner.rotation.y = d.cfg.yaw + d.spin

    if (d.cfg.eclate) {
      // Le supplément de la tête, intégré comme le reste : il s'ajoute à la
      // rotation du spinner, qu'il ne remplace pas. C'est ce décalage de
      // régime, et non sa vitesse propre, qui dit que la tête s'est
      // détachée — il suffit donc qu'il soit lisible, pas qu'il soit rapide.
      d.headSpin += TAU * d.cfg.eclate.tours * d.split * (1 - d.details) * boost * frameDt
      // L'horloge du bercement, en tours. Elle avance toujours, même quand la
      // tête n'est pas posée : la reprendre à zéro ferait repartir la pièce
      // d'un sursaut chaque fois qu'on revient sur la section.
      d.idle += frameDt / Math.max(d.cfg.eclate.berceauDuree, 0.1)
      // La forge en deux temps : la pièce noircit d'abord, ses taillants
      // s'allument ensuite. Un seul avancement les jouait ensemble, et le
      // fil naissait sur un carbure encore clair — on ne voyait ni l'un ni
      // l'autre. `decalage` est la part du temps que prend le noircissement.
      const coupe = Math.min(Math.max(settings.forge.decalage, 0.05), 0.95)

      // Les deux temps de la forge sont amortis de la même façon, avec deux
      // constantes différentes : le noircissement est un basculement, le
      // remplissage une coulée. Relevé avant amortissement, le noir passait
      // de 5 à 95 % en 178 ms — un clignotement, pas une matière qui change.
      const noirCible = easeInOut(clamp01(d.details / coupe))
      const suiviNoir = 1 - Math.exp(-frameDt / Math.max(settings.forge.noircissement, 0.02))
      d.noir += (noirCible - d.noir) * suiviNoir
      d.forge.noir.value = d.noir

      // Le feu ne suit pas le défilement au pixel : il le poursuit.
      //
      // Le défilement donne la consigne, un suiveur du premier ordre la
      // rejoint avec sa propre constante de temps — la coulée continue donc
      // de monter après que la station s'est posée, au lieu de s'arrêter net
      // avec elle. C'est ce qu'il fallait : les deux temps de la forge
      // tiennent dans le dernier tiers du chapitre, soit une seconde pour
      // noircir *et* remplir, et un remplissage d'une seconde ne se lit pas.
      //
      // Le défilement garde la main pour autant — c'est lui qui fixe la
      // cible, et remonter la fait redescendre. Rien ici ne se joue tout
      // seul, tout est seulement amorti.
      const cible = easeInOut(clamp01((d.details - coupe) / (1 - coupe)))
      const suivi = 1 - Math.exp(-frameDt / Math.max(settings.forge.remplissage, 0.05))
      d.feu += (cible - d.feu) * suivi
      d.forge.feu.value = d.feu
      applySplit(d)
      // Les filets ne se recalculent que quand il y a quelque chose à voir.
      if (d.details > 0.001) placeDetails(d)
      // `headBox` dit que la tête est là : sans elle les filets viseraient le
      // coin de l'écran, et il vaut mieux ne rien montrer.
      document.body.classList.toggle(
        'is-details',
        d.details > 0.02 && !!d.headBox && mur < 0.02,
      )
    }

    // Le foret du héros joue la bascule ; les autres s'éteignent sur place,
    // dans la pose exacte où le visuel d'accueil les avait posés.
    //
    // Ils se redressaient d'abord, pitch et roll ramenés à zéro. Ce
    // redressement n'avait de sens que pour dégager le cadre avant de monter
    // hors champ : debout, l'outil sortait droit au lieu de glisser en
    // biais. La montée supprimée, il ne restait qu'un pivotement gratuit —
    // et comme ces forets sont en fond perdu en bas à droite, leur corps
    // balayait le bas du cadre en tournant. C'était ça qu'on voyait se
    // balader. Un foret qui disparaît n'a pas à se mettre au garde-à-vous.
    //
    // Ils montaient hors champ, et traversaient pour cela tout le viewport :
    // relevé à l'écran, leur centre passait de 137 % à −59 % de hauteur. Rien
    // d'horizontal là-dedans, et c'est ce qu'on voyait se balader en bas du
    // cadre. Ils ne servent le visuel d'accueil que jusqu'à la première
    // section ; ils n'ont donc aucune raison de voyager, seulement de
    // disparaître.
    //
    // L'extinction reprend l'idiome du chargement, à l'envers : la couleur de
    // base retombe au noir et l'environnement se coupe. Sur une pièce chromée
    // c'est la seule sortie propre — la transparence y fait un très mauvais
    // effet, et coûterait en prime un tri par image.

    // Deux rôles, deux raisons d'être allumé. Le foret s'éteint comme
    // décor en quittant l'accueil, et se rallume comme contenu quand sa
    // propre section arrive : c'est le plus fort des deux qui parle. Sans ce
    // `max`, l'extinction du décor ne se levait jamais et les sections 2 et 3
    // restaient noires — mesuré, `glow` tombait à 0 pour ne plus remonter.
    // L'extinction du décor est précoce et courte : le bas du cadre doit se
    // dégager dès les premiers pixels défilés, pas à la fin du chapitre.
    // Étalée sur toute la course, elle laissait les deux forets étalés en
    // fond perdu pendant toute la bascule du héros — relevé à l'écran, une
    // présence en bas du viewport de T = 0 à T = 1. Ils ne bougeaient plus,
    // mais ils étaient encore là, et c'est ce qui se lisait.
    const decor = 1 - phase(exit, settings.decorFadeFrom, settings.decorFadeTo)

    // Il ne se rallume qu'une fois **dans sa pose de présentation**, pas dès
    // que son chapitre s'amorce. `axial` mène la rotation de la pose
    // décorative à la pose de face et se termine à 0,25 ; `pass` ne commence
    // à le faire entrer qu'à 0,35. Entre les deux il est à `entreeX`, soit
    // 145 % — hors cadre à droite. S'allumer là ne se voit pas, et c'est tout
    // l'intérêt : allumé plus tôt, il paraissait encore couché en diagonale
    // et son corps traversait le bas du cadre avant de pivoter. Relevé à
    // l'écran, ça lui faisait deux dixièmes de course à traîner en bas.
    const lit = phase(arrive, 0.25, 0.33)

    // Un foret qui n'est pas du décor n'a pas d'extinction à lever : il
    // n'était pas allumé. Sans cette distinction il paraîtrait à l'accueil,
    // en fond perdu, alors que sa place n'est que dans sa section.
    d.dim = d.hero ? 1 : d.cfg.decor === false ? lit : Math.max(decor, lit)

    // La photographie prend toute la place au dernier chapitre. La plaquette
    // s'éteint donc derrière elle, au lieu de rester allumée dans son dos :
    // elle est longue, pointée vers l'œil, et sa queue finirait par percer
    // le plan de la photo au moindre changement de cadrage.
    if (d.cfg.eclate) d.dim *= 1 - mur

    // Une fois sorti du cadre par la gauche, il n'a plus rien à y faire.
    d.gone = d.leave > 0.995

    // L'aspect, une seule fois par image. `reveal` monte au chargement, `dim`
    // dit si le foret a cours. Leur produit est ce qu'on voit.
    const glow = d.reveal * d.dim
    if (glow !== d.glow || d.gone !== d.wasGone) {
      d.glow = glow
      d.wasGone = d.gone
      for (const m of d.materials) {
        m.color.copy(dark).lerp(steelColor, glow)
        m.envMapIntensity = targets.drillEnv * glow
        m.iridescence = targets.drillIridescence * glow
      }
      // Éteint ou sorti, il quitte la liste de rendu : le nombre d'appels
      // suit ce qui est réellement à l'écran.
      d.pivot.visible =
        settings.drillVisible && d.cfg.visible && glow > 0.001 && !d.gone
      // L'aspect commun vient d'écraser la plaquette noircie : à réécrire.
      d.forgeAt = -1
    }

    // Après l'aspect commun, donc : la forge s'y superpose.
    applyForge(d, d.noir ?? 0)

    // Le suivi du curseur s'éteint au redressement — une pièce qu'on regarde
    // de face ne doit plus osciller — mais **pas** pendant la mise à plat.
    //
    // C'est là que se jouait la collision : la pose sert de station de départ
    // à la bascule, et un suivi qui s'éteint pendant ce temps-là déplace la
    // station sous le foret. En le gardant entier jusqu'au redressement, la
    // station ne bouge plus ; et quand il s'éteint enfin, la station n'a plus
    // aucun poids dans le calcul — le glissement l'a déjà consommée.
    const p = pose(d)
    const live = 1 - d.top

    // Couché d'abord — roll à 90°, l'axe du foret pile à l'horizontale, tête
    // à gauche —, redressé ensuite. Les deux mélanges s'enchaînent sur la
    // même valeur, donc le second reprend exactement où le premier laisse.
    let roll = p.roll + rollTilt * live
    let pitch = p.pitch + pitchTilt * live

    // Gardés avant tout mélange : placeDrill s'en sert pour situer la pointe
    // telle que la pose la laisse, donc le point d'où la bascule démarre.
    d.poseRoll = roll
    d.posePitch = pitch

    // Par le plus court chemin : d'une station à l'autre le foret prend le
    // quart de tour qui les sépare, pas les trois quarts d'en face.
    const st = stations()
    const vue = vueOf(d)
    roll = lerpAngle(roll, st.couche.roll, d.flat)
    pitch = lerpAngle(pitch, st.couche.pitch, d.flat)
    roll = lerpAngle(roll, vue.roll, Math.max(d.top, d.axial))
    pitch = lerpAngle(pitch, vue.pitch, Math.max(d.top, d.axial))
    // Posé, pas poursuivi. L'angle était rattrapé image par image, vers la
    // consigne du moment : un intégrateur, donc une mémoire. Il ne dépendait
    // plus de l'avancement de la course mais du chemin pris pour y arriver,
    // et l'aller comme le retour y laissaient une empreinte différente —
    // relevé à la même position de course, jusqu'à cent degrés d'écart entre
    // les deux sens. La position se déduisant de l'angle, elle héritait de
    // l'écart : c'est ce qui faisait zoomer le foret au retour à l'idle.
    //
    // Tout le reste de la chorégraphie est déjà échantillonné sur
    // `transition` — l'échelle, les trois temps, les stations. L'angle le
    // devient à son tour : à une position de course donnée il ne vaut plus
    // qu'une chose, quel que soit le sens de parcours. Le retour est
    // l'exact inverse de l'aller, par construction et non par réglage.
    //
    // Rien ne se durcit au passage : la douceur venait du suivi du curseur,
    // qui est lissé en amont (`current.lerp`), et les trois temps portent
    // déjà leur propre courbe via `phase()`.
    //
    // Les trois composantes d'un coup, lacet compris. La visée de `placeDrill`
    // écrit le quaternion, et three.js en redéduit l'angle d'Euler — lacet
    // inclus, alors que la pose n'en a jamais. N'écrire que `x` et `z` le
    // laissait donc survivre d'une image à l'autre et s'accumuler : relevé
    // après un aller-retour, le foret du héros avait pris 90° de lacet et
    // revenait à l'accueil couché dans le mauvais sens.
    d.pivot.rotation.set(pitch, 0, roll)
  }

  // Le rapprochement du centre suit le curseur lissé : recalculé à chaque
  // image, comme l'inclinaison.
  placeDrill()

  updateTweens(frameDt)
  if (loaderUI) loaderUI.update(frameDt)

  renderer.render(scene, camera)
}

/* ---------- Mise en veille ----------

   Une page qui s'anime en continu empêche le GPU de redescendre en veille, et
   c'est là que part la chaleur bien plus que dans le rendu lui-même, mesuré à
   1,4 ms par image. requestAnimationFrame se met déjà en pause quand l'onglet
   est caché, mais pas quand la fenêtre passe simplement en arrière-plan — le
   cas le plus courant, quand on travaille dans une autre fenêtre à côté.     */

let running = false

function start() {
  if (running) return
  running = true
  clock.getDelta() // on jette le temps écoulé pendant la pause
  accumulated = 0
  requestAnimationFrame(tick)
}

function stop() {
  running = false
  // Sinon le compteur gèle sur sa dernière valeur.
  if (fpsEl) fpsEl.textContent = 'en pause'
}

/**
 * La fenêtre est-elle devant nous.
 *
 * La vidéo s'arrête avec le rendu, et pour la même raison : une page qu'on a
 * quittée n'a pas à continuer de décoder soixante images par seconde dans le
 * dos de l'utilisateur. Appelée explicitement, et non laissée à la boucle —
 * la boucle est justement ce qui vient de s'arrêter.
 */
function setAwake(on) {
  reelAwake = on
  syncReel()
  on ? start() : stop()
}

window.addEventListener('focus', () => setAwake(true))
window.addEventListener('blur', () => setAwake(false))
document.addEventListener('visibilitychange', () => setAwake(!document.hidden))

start()

















