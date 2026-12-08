/**
 * Apparition progressive de la scène, et son chargeur.
 *
 * Deux horloges, délibérément distinctes :
 *
 * — l'arrivée réelle des fichiers, qui alimente la barre de chargement ;
 * — la mise en scène, cadencée par SCHEDULE, qui décide du moment où chaque
 *   élément apparaît.
 *
 * Une étape se joue au plus tard des deux. Page en cache, tout est là en
 * quelques millisecondes et la chorégraphie se déroule quand même à son
 * rythme ; connexion lente, chaque élément attend simplement son fichier.
 *
 * Le module ne connaît pas la scène — il expose des étapes à déclarer et des
 * interpolations à nourrir, c'est main.js qui les câble.
 */

/* ---------- Interpolations ---------- */

const tweens = []

export const easeOut = (t) => 1 - Math.pow(1 - t, 3)
export const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2)

/**
 * La même idée, mais dosable : courbe en S d'exposant libre.
 *
 * `p = 2` donne un mouvement posé, `p = 3` retrouve la cubique ci-dessus,
 * et l'on peut s'arrêter entre les deux. La pente au milieu vaut `p` : c'est
 * elle qui décide du nerf. Monter l'exposant creuse les extrémités et
 * concentre le mouvement au centre — plus d'élan, mais un départ et une
 * arrivée plus feutrés.
 *
 * Le dosage ne se calcule pas, il se regarde : d'où le réglage exposé dans
 * le panneau plutôt qu'une constante choisie ici.
 */
export const easePow = (t, p) =>
  t < 0.5 ? Math.pow(2, p - 1) * Math.pow(t, p) : 1 - Math.pow(-2 * t + 2, p) / 2

/**
 * @param {number} duration  secondes
 * @param {(k: number) => void} onUpdate  reçoit l'avancement adouci, 0 → 1
 */
export function tween(duration, onUpdate, { delay = 0, ease = easeOut } = {}) {
  tweens.push({ t: -delay, duration, onUpdate, ease })
}

/** Appelé une fois par image, avec le temps réellement écoulé. */
export function updateTweens(dt) {
  for (let i = tweens.length - 1; i >= 0; i--) {
    const tw = tweens[i]
    tw.t += dt
    if (tw.t < 0) continue
    const k = Math.min(tw.t / tw.duration, 1)
    tw.onUpdate(tw.ease(k))
    if (k >= 1) tweens.splice(i, 1)
  }
}

/* ---------- Cadence ---------- */

// Instant au plus tôt de chaque étape, en millisecondes depuis le démarrage.
const SCHEDULE = {
  base: 650,
  normal: 1350,
  env: 2000,
  model: 2600,
  fonts: 3050,
  images: 3400,
}

// Poids dans la barre : le modèle et l'environnement pèsent bien plus lourd
// que les polices, et une barre qui avance par paliers égaux mentirait.
const WEIGHTS = { base: 3, normal: 3, env: 4, model: 5, fonts: 1, images: 1 }
const STEP_NAMES = Object.keys(WEIGHTS)
const totalWeight = STEP_NAMES.reduce((a, s) => a + WEIGHTS[s], 0)

// Latence artificielle pour la mise au point : `?slow` simule une connexion
// lente, ce qui fait apparaître la barre et étire la chorégraphie. Sans le
// paramètre, pas une ligne de ce code ne s'exécute.
const SLOW = new URLSearchParams(location.search).has('slow')
const SLOW_LATENCY = { base: 1300, normal: 2800, env: 4400, model: 6200, fonts: 2000, images: 2400 }
const slowSeen = new Set()

const t0 = performance.now()
const arrived = new Set() // fichiers reçus
const revealed = new Set() // étapes jouées
const waiting = new Map()

let onProgress = () => {}
let onComplete = () => {}

export function whenAllLoaded(fn) {
  onComplete = fn
}

function currentProgress() {
  return [...arrived].reduce((sum, s) => sum + (WEIGHTS[s] ?? 0), 0) / totalWeight
}

/** Signale l'arrivée d'un fichier. L'étape correspondante se jouera à son tour. */
export function markLoaded(step) {
  if (SLOW && !slowSeen.has(step)) {
    slowSeen.add(step)
    setTimeout(() => markLoaded(step), SLOW_LATENCY[step] ?? 1500)
    return
  }
  if (arrived.has(step)) return
  arrived.add(step)

  onProgress(currentProgress())

  const wait = (SCHEDULE[step] ?? 0) - (performance.now() - t0)
  if (wait > 0) setTimeout(() => reveal(step), wait)
  else reveal(step)
}

function reveal(step) {
  if (revealed.has(step)) return
  revealed.add(step)

  const queued = waiting.get(step)
  if (queued) {
    waiting.delete(step)
    queued.forEach((fn) => fn())
  }

  if (STEP_NAMES.every((s) => revealed.has(s))) onComplete()
}

// Filet de sécurité : si un fichier n'arrive jamais (404, réseau coupé), son
// étape ne se jouerait pas et la typographie, qui attend la dernière, ne
// s'afficherait jamais. Passé ce délai on joue tout ce qui reste : mieux vaut
// une scène incomplète qu'une page vide.
const SAFETY = 15000

setTimeout(() => {
  const missing = STEP_NAMES.filter((s) => !revealed.has(s))
  if (!missing.length) return
  console.warn('[reveal] étapes jamais arrivées, révélation forcée :', missing.join(', '))
  missing.forEach(reveal)
  onProgress(1)
}, SAFETY)

/** Exécute `fn` dès que l'étape est jouée — tout de suite si elle l'est déjà. */
export function onLoaded(step, fn) {
  if (revealed.has(step)) {
    fn()
    return
  }
  if (!waiting.has(step)) waiting.set(step, [])
  waiting.get(step).push(fn)
}

/* ---------- Chargeur à l'écran ---------- */

// Passé ce délai sans que tout soit arrivé, la barre se montre. En deçà, il
// n'y a rien à attendre et un chargeur n'aurait rien à dire : la scène se
// compose seule, sur sa chorégraphie.
const LOADER_GRACE = 450

// Temps passé à 100 % avant de s'effacer : disparaître à l'image près donne
// l'impression d'un saut, et la barre n'aurait jamais l'air terminée.
const LOADER_HOLD = 420

/**
 * Construit la barre de chargement : la silhouette du foret, tracée au trait
 * blanc, qui se dessine puis se remplit au fur et à mesure.
 *
 * Le tracé vient de `public/img/foret-silhouette.svg`, produit par
 * scripts/make-silhouette.mjs à partir d'un rendu orthographique Blender.
 */
export async function mountLoader(host) {
  // Relatif à la base du site : la démo est servie sous /<slug>/ sur le lab,
  // et une barre initiale irait chercher le tracé à la racine du domaine.
  const markup = await fetch(`${import.meta.env.BASE_URL}img/foret-silhouette.svg`)
    .then((r) => r.text())
  const parsed = new DOMParser().parseFromString(markup, 'image/svg+xml')
  const source = parsed.querySelector('path')
  if (!source) return null

  const viewBox = parsed.documentElement.getAttribute('viewBox')
  const d = source.getAttribute('d')
  const [, , vw, vh] = viewBox.split(' ').map(Number)

  host.innerHTML = `
    <svg class="loader__drill" viewBox="${viewBox}" preserveAspectRatio="xMidYMid meet"
         aria-hidden="true">
      <defs>
        <clipPath id="loader-clip"><path d="${d}"/></clipPath>
      </defs>
      <rect class="loader__fill" clip-path="url(#loader-clip)"
            x="0" y="0" width="0" height="${vh}"/>
      <path class="loader__outline" d="${d}"/>
    </svg>
    <p class="loader__pct" role="status" aria-live="polite">0&nbsp;%</p>
  `

  const outline = host.querySelector('.loader__outline')
  const fillRect = host.querySelector('.loader__fill')
  const pct = host.querySelector('.loader__pct')

  const len = outline.getTotalLength()
  outline.style.strokeDasharray = `${len}`
  outline.style.strokeDashoffset = `${len}`

  // La barre ne recule jamais et rattrape sa cible en douceur, sinon elle
  // saute d'un palier à l'autre au rythme des fichiers qui arrivent.
  let shown = 0
  // mountLoader est asynchrone : des fichiers ont pu arriver avant qu'il ne
  // s'abonne. On part donc de l'avancement réel, sinon une page entièrement
  // servie depuis le cache afficherait une barre que plus rien ne terminerait.
  let target = currentProgress()
  let visible = false
  let dismissed = false

  function show() {
    if (visible || dismissed) return
    visible = true
    host.classList.add('is-visible')
    // Le trait se dessine, le remplissage prend le relais derrière.
    tween(1.1, (k) => (outline.style.strokeDashoffset = `${len * (1 - k)}`))
  }

  function dismiss() {
    if (dismissed) return
    dismissed = true
    host.classList.remove('is-visible')
    host.classList.add('is-done')
  }

  onProgress = (p) => {
    target = Math.max(target, p)
    // La barre rend compte du téléchargement, pas de la mise en scène : elle
    // s'efface dès le dernier octet, même si la scène finit de se composer.
    if (target >= 1) setTimeout(dismiss, visible ? LOADER_HOLD : 0)
  }

  setTimeout(() => {
    if (target < 1) show()
  }, LOADER_GRACE)

  return {
    update(dt) {
      if (!visible) return
      shown += (target - shown) * Math.min(1, dt * 3.5)
      fillRect.setAttribute('width', `${vw * shown}`)
      pct.textContent = `${Math.round(shown * 100)} %`
    },
  }
}
