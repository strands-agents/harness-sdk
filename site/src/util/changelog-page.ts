/**
 * Client controller for a changelog stream page (ChangelogProductPage.astro):
 * area and search filtering, the Area dropdown, deep links, and the
 * scroll-spy rail. Each page holds one stream's releases (`data-cl-product`,
 * plus `data-cl-language` on SDK and Harness pages); a URL naming another
 * stream (`?sdk=` or a release anchor) is sent to that stream's page.
 */
import {
  SDK_META,
  changelogRedirectTarget,
  changelogStreamPath,
  type ChangelogStream,
  type Language,
  type Sdk,
} from '../config/changelog'
import { isSdkLanguage, sdkLanguageFromLabel, sdkLanguageLabel, type SdkLanguage } from '../config/languages'
import { pathWithBase } from './links'
import { DEFAULT_LANGUAGE_LABEL, LANGUAGE_STORAGE_KEY } from './language-preference'

/** Width below which the Area panel is a bottom sheet (matches changelog.css). */
const SHEET_QUERY = '(max-width: 40rem)'

type PageWindow = Window & typeof globalThis
/** Leaves for another page; `location.replace` in the browser. */
type Navigate = (url: string) => void

/**
 * Follow a changelog URL that belongs on another page (see
 * changelogRedirectTarget). Returns true when the browser is leaving.
 */
export function followChangelogRedirect(
  win: PageWindow,
  current: ChangelogStream | null,
  navigate: Navigate = (url) => win.location.replace(url)
): boolean {
  const redirect = changelogRedirectTarget(current, win.location.search, win.location.hash)
  if (!redirect) return false
  const target = pathWithBase(redirect)
  if (new URL(target, win.location.origin).pathname !== win.location.pathname) {
    navigate(target)
    return true
  }
  win.history.replaceState(null, '', target)
  return false
}

export function initChangelogPage(win: PageWindow, navigate: Navigate = (url) => win.location.replace(url)): void {
  const doc = win.document
  const page = doc.querySelector<HTMLElement>('[data-cl-product]')
  if (!page) return
  const stream: ChangelogStream = {
    sdk: page.dataset.clProduct as Sdk,
    language: (page.dataset.clLanguage || undefined) as Language | undefined,
  }
  if (followChangelogRedirect(win, stream, navigate)) return

  const LANG_KEY = LANGUAGE_STORAGE_KEY // shared with the global LanguageToggle
  const productLangs: readonly string[] = SDK_META[stream.sdk].languages

  const versions = Array.from(doc.querySelectorAll<HTMLElement>('.cl-version'))
  const areaFilter = doc.querySelector<HTMLElement>('[data-cl-area-filter]')
  const areaToggle = doc.querySelector<HTMLButtonElement>('[data-cl-area-toggle]')
  const areaPanel = doc.querySelector<HTMLElement>('[data-cl-area-panel]')
  const areaPills = doc.querySelector<HTMLElement>('[data-cl-area-pills]')
  const areaBtns = Array.from(doc.querySelectorAll<HTMLElement>('[data-cl-area]'))
  const pageMenu = doc.querySelector<HTMLDetailsElement>('[data-cl-page-menu]')
  // The left sidebar's search input, plus the mobile filter bar's stand-in.
  const searchInputs = Array.from(doc.querySelectorAll<HTMLInputElement>('[data-sidebar-search], [data-cl-search]'))
  const emptyEl = doc.querySelector<HTMLElement>('[data-cl-empty]')
  const unsupportedEl = doc.querySelector<HTMLElement>('[data-cl-unsupported-lang]')
  const unsupportedLabelEl = doc.querySelector<HTMLElement>('[data-cl-unsupported-label]')
  const unsupportedRequest = doc.querySelector<HTMLAnchorElement>('[data-cl-unsupported-request]')
  const countEl = doc.querySelector<HTMLElement>('[data-cl-count]')
  const srStatusEl = doc.querySelector<HTMLElement>('[data-cl-sr-status]')
  const activeCountEl = doc.querySelector<HTMLElement>('[data-cl-active-count]')

  const knownAreas = new Set(areaBtns.map((b) => b.dataset.clArea!))
  const params = new URLSearchParams(win.location.search)
  const state = {
    areas: new Set((params.get('area') || '').split(',').filter((a) => knownAreas.has(a))),
    search: params.get('q') || '',
    language: sdkLanguageFromLabel(globalLang()) ?? ('typescript' as SdkLanguage),
  }

  function globalLang(): string {
    try {
      return win.localStorage.getItem(LANG_KEY) || DEFAULT_LANGUAGE_LABEL
    } catch {
      return DEFAULT_LANGUAGE_LABEL
    }
  }

  // The "show me the Python releases" choice on the Evals page also updates
  // the stored preference; a deep link only changes this page.
  function setLang(slug: string, persist: boolean) {
    if (!isSdkLanguage(slug)) return
    state.language = slug
    if (!persist) return
    const label = sdkLanguageLabel(slug)
    try {
      win.localStorage.setItem(LANG_KEY, label)
    } catch {}
    win.dispatchEvent(new win.CustomEvent('lang-preference-changed', { detail: { lang: label } }))
  }

  // An entry's areas: the curated `areas` field only. Mirrors getAreaCounts in util/changelog.ts.
  function entryAreas(e: HTMLElement): Set<string> {
    return new Set((e.dataset.areas || '').split(' ').filter(Boolean))
  }

  function areaPill(area: string): HTMLLIElement {
    const li = doc.createElement('li')
    const btn = doc.createElement('button')
    btn.type = 'button'
    btn.className = 'cl-area-pill'
    btn.setAttribute('aria-label', `Remove the ${area} filter`)
    const x = doc.createElement('span')
    x.textContent = '✕'
    x.setAttribute('aria-hidden', 'true')
    btn.append(area, x)
    btn.addEventListener('click', () => {
      state.areas.delete(area)
      apply()
      areaToggle?.focus()
    })
    li.append(btn)
    return li
  }

  function renderAreaState() {
    for (const btn of areaBtns) btn.setAttribute('aria-pressed', String(state.areas.has(btn.dataset.clArea!)))
    if (activeCountEl) {
      activeCountEl.textContent = String(state.areas.size)
      activeCountEl.hidden = state.areas.size === 0
    }
    areaPills?.replaceChildren(...[...state.areas].sort().map(areaPill))
  }

  function syncUrl() {
    const p = new URLSearchParams()
    if (state.areas.size) p.set('area', [...state.areas].join(','))
    if (state.search) p.set('q', state.search)
    const qs = p.toString()
    // Keep the hash: apply() runs on first load, before the deep-link scroll.
    win.history.replaceState(null, '', (qs ? `?${qs}` : win.location.pathname) + win.location.hash)
  }

  // Evals ships only Python; a reader whose stored language is another one sees
  // a panel that says so, with a way to request support.
  function syncUnsupported(): boolean {
    if (!unsupportedEl) return false
    const unsupported = !productLangs.includes(state.language)
    const requestedLabel = sdkLanguageLabel(state.language)
    unsupportedEl.hidden = !unsupported
    if (unsupportedLabelEl) unsupportedLabelEl.textContent = requestedLabel
    if (unsupportedRequest) {
      const title = `Feature request: ${requestedLabel} support for Strands Evals`
      const body = `I'd like to use Strands Evals from ${requestedLabel}.`
      unsupportedRequest.href =
        `https://github.com/strands-agents/evals/issues/new?title=${encodeURIComponent(title)}` +
        `&body=${encodeURIComponent(body)}`
    }
    return unsupported
  }

  // Per-entry filtering by area and search; returns whether any entry survives.
  function filterEntries(v: HTMLElement, q: string): boolean {
    let anyEntryVisible = false
    for (const e of Array.from(v.querySelectorAll<HTMLElement>('.cl-entry'))) {
      let entryShow = true
      if (state.areas.size) {
        const ea = entryAreas(e)
        entryShow = [...state.areas].some((a) => ea.has(a))
      }
      // Search the precomputed title + author only, not commit SHAs or PR numbers.
      if (entryShow && q) entryShow = (e.dataset.search || '').includes(q)
      e.hidden = !entryShow
      if (entryShow) anyEntryVisible = true
    }
    return anyEntryVisible
  }

  // Overflow expanders hide when every entry in them is filtered out, and open
  // while a filter matches inside them.
  function syncExpanders(v: HTMLElement, hasEntryFilter: boolean) {
    v.querySelectorAll<HTMLDetailsElement>('details.cl-more').forEach((det) => {
      const any = Array.from(det.querySelectorAll<HTMLElement>('.cl-entry')).some((e) => !e.hidden)
      det.hidden = !any
      det.open = hasEntryFilter && any
    })
  }

  // Group headers hide when their entries all do. Entries in the standalone
  // "Other" expander belong to no header.
  function syncGroups(v: HTMLElement) {
    let currentGroup: HTMLElement | null = null
    let groupHasVisible = false
    const flush = () => {
      if (currentGroup) currentGroup.hidden = !groupHasVisible
    }
    for (const child of Array.from(v.querySelectorAll<HTMLElement>('.cl-group, .cl-entry'))) {
      if (child.classList.contains('cl-group')) {
        flush()
        currentGroup = child
        groupHasVisible = false
      } else if (!child.hidden && !child.closest('details.cl-other')) {
        groupHasVisible = true
      }
    }
    flush()
  }

  function announce(unsupported: boolean, countText: string) {
    if (countEl) countEl.textContent = countText
    if (!srStatusEl) return
    const msg = unsupported
      ? `Evals has no ${sdkLanguageLabel(state.language)} releases.`
      : `${countText} match the current filters.`
    // Skip the announcement on first paint.
    if (srStatusEl.dataset.ready) srStatusEl.textContent = msg
    srStatusEl.dataset.ready = '1'
  }

  function apply() {
    const unsupported = syncUnsupported()
    renderAreaState()
    const q = state.search.trim().toLowerCase()
    const hasEntryFilter = state.areas.size > 0 || q.length > 0
    let visible = 0
    for (const v of versions) {
      const anyEntryVisible = filterEntries(v, q)
      syncExpanders(v, hasEntryFilter)
      syncGroups(v)
      v.hidden = unsupported || (hasEntryFilter && !anyEntryVisible)
      // "Latest" marks the stream's newest release (versions are newest first) whatever the
      // filters, so filtering can't make an older release look like the latest.
      const latestBadge = v.querySelector<HTMLElement>('[data-cl-latest]')
      if (latestBadge) latestBadge.hidden = v.hidden || v !== versions[0]
      if (!v.hidden) visible++
    }
    if (emptyEl) emptyEl.hidden = unsupported || visible > 0
    announce(unsupported, unsupported ? 'Python only' : `${visible} release${visible === 1 ? '' : 's'}`)
    syncUrl()
    // The current version may just have been hidden.
    refreshSpy()
  }

  // Area panel: a disclosure on desktop, a modal bottom sheet on phones.
  const sheetQuery = win.matchMedia?.(SHEET_QUERY)
  const isSheet = () => !!sheetQuery?.matches
  const focusables = () =>
    Array.from(areaPanel?.querySelectorAll<HTMLElement>('button') ?? []).filter((b) => !b.closest('[hidden]'))

  function setPanel(open: boolean) {
    if (!areaPanel || !areaToggle) return
    const modal = open && isSheet()
    areaPanel.hidden = !open
    areaToggle.setAttribute('aria-expanded', String(open))
    areaPanel.setAttribute('role', modal ? 'dialog' : 'group')
    areaPanel.toggleAttribute('aria-modal', modal)
    if (modal) focusables()[0]?.focus()
    if (!open && (areaPanel.contains(doc.activeElement) || isSheet())) areaToggle.focus()
  }

  // Keep Tab inside the sheet while it covers the page.
  function trapFocus(e: KeyboardEvent) {
    if (e.key !== 'Tab' || !areaPanel || areaPanel.hidden || !isSheet()) return
    const items = focusables()
    const first = items[0]
    const last = items[items.length - 1]
    if (!first || !last) return
    const outside = !areaPanel.contains(doc.activeElement)
    if (e.shiftKey && (doc.activeElement === first || outside)) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && (doc.activeElement === last || outside)) {
      e.preventDefault()
      first.focus()
    }
  }

  areaToggle?.addEventListener('click', () => setPanel(!!areaPanel?.hidden))
  doc.querySelector('[data-cl-area-close]')?.addEventListener('click', () => setPanel(false))
  doc.querySelector('[data-cl-area-clear]')?.addEventListener('click', () => {
    state.areas.clear()
    apply()
  })
  // A click outside the filter closes the panel. On phones the backdrop is the
  // filter's own ::before, so a click that lands on the filter itself counts too.
  doc.addEventListener('click', (e) => {
    const target = e.target as Node
    if (areaPanel && !areaPanel.hidden && (target === areaFilter || !areaFilter?.contains(target))) setPanel(false)
    if (pageMenu?.open && !pageMenu.contains(target)) pageMenu.open = false
  })
  doc.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && areaPanel && !areaPanel.hidden) setPanel(false)
    if (e.key === 'Escape' && pageMenu?.open) {
      pageMenu.open = false
      pageMenu.querySelector('summary')?.focus()
    }
    trapFocus(e)
  })
  areaBtns.forEach((btn) => {
    const area = btn.dataset.clArea!
    btn.addEventListener('click', () => {
      if (state.areas.has(area)) state.areas.delete(area)
      else state.areas.add(area)
      apply()
    })
  })

  // The sidebar box and the mobile bar stay in sync.
  for (const input of searchInputs) {
    if (state.search) input.value = state.search
    input.addEventListener('input', () => {
      state.search = input.value
      for (const other of searchInputs) if (other !== input) other.value = input.value
      apply()
    })
  }

  // Only the Evals panel depends on the stored language; follow changes to it.
  if (unsupportedEl) {
    win.addEventListener('lang-preference-changed', (event) => {
      const label = (event as CustomEvent<{ lang?: unknown }>).detail?.lang
      if (typeof label === 'string') state.language = sdkLanguageFromLabel(label) ?? state.language
      apply()
    })
    doc.querySelector('[data-cl-switch-python]')?.addEventListener('click', () => {
      setLang('python', true)
      apply()
    })
  }

  // Scroll-spy: light up the rail of the topmost version in a band near the
  // top of the viewport. Observer callbacks report only changed elements, so
  // keep the whole intersecting set.
  let currentSpy: HTMLElement | null = null
  const inBand = new Set<HTMLElement>()
  function refreshSpy() {
    let next: HTMLElement | null = null
    let bestTop = Infinity
    for (const v of inBand) {
      if (v.hidden) continue
      const top = v.getBoundingClientRect().top
      if (top < bestTop) {
        bestTop = top
        next = v
      }
    }
    if (next === currentSpy) return
    currentSpy?.classList.remove('cl-current')
    next?.classList.add('cl-current')
    currentSpy = next
  }
  if (win.IntersectionObserver) {
    const spy = new win.IntersectionObserver(
      (records) => {
        for (const r of records) {
          if (r.isIntersecting) inBand.add(r.target as HTMLElement)
          else inBand.delete(r.target as HTMLElement)
        }
        refreshSpy()
      },
      { rootMargin: '-10% 0px -70% 0px' }
    )
    versions.forEach((v) => spy.observe(v))
  }

  // A malformed hash (e.g. '#%E0') must not abort the script.
  function safeHashId(): string {
    try {
      return decodeURIComponent(win.location.hash.slice(1))
    } catch {
      return ''
    }
  }

  // A deep link to an Evals release shows it even when the stored language
  // isn't Python, without changing the stored preference.
  function honorAnchor(): boolean {
    const id = safeHashId()
    const target = id ? doc.getElementById(id) : null
    if (!target || !target.classList.contains('cl-version')) return false
    if (unsupportedEl && productLangs[0]) setLang(productLangs[0], false)
    return true
  }

  // Versions above the target only have estimated heights under
  // content-visibility, so lay them out for real, scroll, and correct once
  // more after layout settles.
  function scrollToAnchor() {
    const id = safeHashId()
    const target = id ? doc.getElementById(id) : null
    if (!target) return
    const upTo: HTMLElement[] = []
    for (const v of versions) {
      if (!v.hidden) upTo.push(v)
      if (v === target) break
    }
    upTo.forEach((v) => (v.style.contentVisibility = 'visible'))
    target.scrollIntoView()
    win.requestAnimationFrame(() => {
      win.requestAnimationFrame(() => {
        target.scrollIntoView()
        upTo.forEach((v) => (v.style.contentVisibility = ''))
      })
    })
  }

  const hadAnchor = honorAnchor()
  apply()
  if (hadAnchor) scrollToAnchor()
  win.addEventListener('hashchange', () => {
    if (followChangelogRedirect(win, stream, navigate)) return
    if (honorAnchor()) {
      apply()
      scrollToAnchor()
    }
  })
}

/**
 * Product page of SDK or Harness: forward to the language page for the
 * stored language, keeping the query and anchor.
 */
export function forwardToLanguagePage(
  win: PageWindow,
  sdk: Sdk,
  navigate: Navigate = (url) => win.location.replace(url)
): void {
  const current = { sdk, language: storedLanguage(win, sdk) }
  if (followChangelogRedirect(win, current, navigate)) return
  navigate(pathWithBase(changelogStreamPath(sdk, current.language)) + win.location.search + win.location.hash)
}

function storedLanguage(win: PageWindow, sdk: Sdk): Language {
  let label: string = DEFAULT_LANGUAGE_LABEL
  try {
    label = win.localStorage.getItem(LANGUAGE_STORAGE_KEY) || label
  } catch {}
  const stored = sdkLanguageFromLabel(label)
  const languages = SDK_META[sdk].languages
  return languages.find((l) => l === stored) ?? languages[0]!
}
