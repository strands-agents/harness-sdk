import type { CollectionEntry } from 'astro:content'
import { SDK_LANGUAGES } from '../config/languages'
import { pathWithBase } from './links'
import { languageLabel } from './source-links'

export type SampleGuideEntry = CollectionEntry<'sampleGuides'>
export type SampleGuideKind = 'sample' | 'workshop-overview' | 'workshop-lesson'

export interface WorkshopLessonGuide {
  id: string
  section?: string
  sectionId?: string
  title: string
  description: string
  story?: string
  concepts?: string[]
  walkthrough?: string
  tryIt?: string
  checkpoint: string
  challenge?: string
  order: number
  run: string
  sourcePath: string
}

type ExtendedSampleGuideData = SampleGuideEntry['data'] & {
  guideKind?: SampleGuideKind
  workshopLesson?: WorkshopLessonGuide
  sampleSourceUrl?: string
}

export interface SampleGuideFamily {
  key: string
  primary: SampleGuideEntry
  guides: SampleGuideEntry[]
}

export interface SampleGuideCategory {
  key: string
  label: string
  description?: string
  order: number
  families: SampleGuideFamily[]
}

export interface SampleGuideWorkshop {
  key: string
  metadata: NonNullable<SampleGuideEntry['data']['familyMetadata']>
  /** One language-specific workshop overview per available language. */
  guides: SampleGuideEntry[]
  /** The real, runnable lesson pages for every available language. */
  lessonGuides: SampleGuideEntry[]
}

export type WorkshopSectionGuide = NonNullable<SampleGuideWorkshop['metadata']['sections']>[number]

function extendedData(guide: SampleGuideEntry): ExtendedSampleGuideData {
  return guide.data as ExtendedSampleGuideData
}

export function sampleGuideKind(guide: SampleGuideEntry): SampleGuideKind {
  const kind = extendedData(guide).guideKind
  if (kind) return kind
  return guide.data.familyMetadata ? 'workshop-overview' : 'sample'
}

export function sampleGuideWorkshopLesson(guide: SampleGuideEntry): WorkshopLessonGuide | undefined {
  return extendedData(guide).workshopLesson
}

export function sampleGuideWorkshopSection(
  workshop: SampleGuideWorkshop,
  lesson: WorkshopLessonGuide
): WorkshopSectionGuide | undefined {
  const sections = workshop.metadata.sections
  if (!sections) return undefined
  if (lesson.sectionId) return sections.find((section) => section.id === lesson.sectionId)
  if (lesson.section) return sections.find((section) => section.title === lesson.section)
  return undefined
}

export function sampleGuideSampleSourceUrl(guide: SampleGuideEntry): string | undefined {
  return extendedData(guide).sampleSourceUrl
}

function languageOrder(language: SampleGuideEntry['data']['language']): number {
  return SDK_LANGUAGES.indexOf(language)
}

export function sortSampleGuides(guides: SampleGuideEntry[]): SampleGuideEntry[] {
  return [...guides].sort((left, right) => left.data.order - right.data.order)
}

export function sortSampleGuidesByLanguage(guides: SampleGuideEntry[]): SampleGuideEntry[] {
  return [...guides].sort(
    (left, right) =>
      languageOrder(left.data.language) - languageOrder(right.data.language) || left.data.order - right.data.order
  )
}

export function groupSampleGuideFamilies(guides: SampleGuideEntry[]): SampleGuideFamily[] {
  const families = new Map<string, SampleGuideFamily>()
  for (const guide of sortSampleGuides(guides)) {
    if (sampleGuideKind(guide) === 'workshop-lesson') continue
    const key = guide.data.family ?? guide.data.slug
    const family = families.get(key)
    if (family) {
      family.guides.push(guide)
      continue
    }
    families.set(key, { key, primary: guide, guides: [guide] })
  }
  return [...families.values()]
}

export function groupSampleGuideCategories(guides: SampleGuideEntry[]): SampleGuideCategory[] {
  const categories = new Map<string, SampleGuideCategory>()

  for (const family of groupSampleGuideFamilies(guides)) {
    const primary = family.primary
    const collection = primary.data.collection
    const key = collection?.id ?? primary.data.category
    let category = categories.get(key)
    if (!category) {
      const newCategory: SampleGuideCategory = {
        key,
        label: collection?.label ?? primary.data.categoryLabel,
        ...(collection?.description ? { description: collection.description } : {}),
        order: collection?.order ?? primary.data.order,
        families: [],
      }
      categories.set(key, newCategory)
      category = newCategory
    }
    category.families.push(family)
  }

  return [...categories.values()].sort((left, right) => left.order - right.order)
}

export function groupSampleGuideWorkshops(guides: SampleGuideEntry[]): SampleGuideWorkshop[] {
  const workshops = new Map<string, SampleGuideWorkshop>()

  for (const guide of sortSampleGuides(guides)) {
    const metadata = guide.data.familyMetadata
    if (!metadata || metadata.kind !== 'workshop') continue
    let workshop = workshops.get(metadata.id)
    if (!workshop) {
      workshop = { key: metadata.id, metadata, guides: [], lessonGuides: [] }
      workshops.set(metadata.id, workshop)
    }

    if (sampleGuideKind(guide) === 'workshop-lesson') {
      const lesson = sampleGuideWorkshopLesson(guide)
      if (lesson && sampleGuideWorkshopSection(workshop, lesson)?.status === 'planned') continue
      workshop.lessonGuides.push(guide)
    } else {
      workshop.guides.push(guide)
    }
  }

  for (const workshop of workshops.values()) {
    workshop.guides = sortSampleGuidesByLanguage(workshop.guides)
    workshop.lessonGuides.sort((left, right) => {
      const languageDifference = languageOrder(left.data.language) - languageOrder(right.data.language)
      if (languageDifference !== 0) return languageDifference
      return (
        (sampleGuideWorkshopLesson(left)?.order ?? left.data.order) -
        (sampleGuideWorkshopLesson(right)?.order ?? right.data.order)
      )
    })
  }

  return [...workshops.values()].sort((left, right) => left.metadata.order - right.metadata.order)
}

export function standaloneSampleGuides(guides: SampleGuideEntry[]): SampleGuideEntry[] {
  return guides.filter((guide) => sampleGuideKind(guide) === 'sample')
}

export function sampleGuideWorkshopForGuide(
  guides: SampleGuideEntry[],
  guide: SampleGuideEntry
): SampleGuideWorkshop | undefined {
  if (!guide.data.familyMetadata || !guide.data.family) return undefined
  return groupSampleGuideWorkshops(guides).find((workshop) => workshop.key === guide.data.family)
}

export function sampleWorkshopGuideSequence(guides: SampleGuideEntry[], guide: SampleGuideEntry): SampleGuideEntry[] {
  const workshop = sampleGuideWorkshopForGuide(guides, guide)
  if (!workshop) return []
  const overview = workshop.guides.find((candidate) => candidate.data.language === guide.data.language)
  const lessons = workshop.lessonGuides
    .filter((candidate) => candidate.data.language === guide.data.language)
    .sort(
      (left, right) =>
        (sampleGuideWorkshopLesson(left)?.order ?? left.data.order) -
        (sampleGuideWorkshopLesson(right)?.order ?? right.data.order)
    )
  return [...(overview ? [overview] : []), ...lessons]
}

export function sampleGuidePath(guide: SampleGuideEntry): string {
  return `/examples/${guide.data.slug}/`
}

export function sampleGuideLanguageFromPath(pathname: string): SampleGuideEntry['data']['language'] | undefined {
  const root = pathWithBase('/examples').replace(/\/$/, '')
  if (!pathname.startsWith(`${root}/`)) return undefined

  const language = pathname
    .slice(root.length + 1)
    .split('/')[0]
    ?.toLowerCase()
  return SDK_LANGUAGES.find((candidate) => candidate === language)
}

function workshopCounterpart(
  guides: SampleGuideEntry[],
  current: SampleGuideEntry,
  targetLanguage: string
): SampleGuideEntry | undefined {
  const currentKind = sampleGuideKind(current)
  const currentLesson = sampleGuideWorkshopLesson(current)

  return guides.find((guide) => {
    if (guide.data.language !== targetLanguage || guide.data.family !== current.data.family) return false
    if (sampleGuideKind(guide) !== currentKind) return false
    if (currentKind !== 'workshop-lesson') return true
    return sampleGuideWorkshopLesson(guide)?.id === currentLesson?.id
  })
}

export function sampleGuideSwitchPath(
  guides: SampleGuideEntry[],
  currentSlug: string,
  targetLanguage: string
): string | undefined {
  const current = guides.find((guide) => guide.data.slug === currentSlug)
  if (!current || current.data.language === targetLanguage) return undefined

  const catalogGuides = guides.filter((guide) => guide.data.catalogMode === current.data.catalogMode)
  if (current.data.catalogMode === 'legacy') {
    const segments = current.data.slug.split('/')
    if (segments.length < 2) return undefined
    const counterpartSlug = [targetLanguage, ...segments.slice(1)].join('/')
    const target =
      catalogGuides.find((guide) => guide.data.slug === counterpartSlug) ??
      sortSampleGuides(catalogGuides).find((guide) => guide.data.language === targetLanguage)
    return target ? sampleGuidePath(target) : undefined
  }

  if (!current.data.family) return undefined
  const target = current.data.familyMetadata
    ? workshopCounterpart(catalogGuides, current, targetLanguage)
    : catalogGuides.find(
        (guide) =>
          guide.data.language === targetLanguage &&
          guide.data.family === current.data.family &&
          sampleGuideKind(guide) === sampleGuideKind(current)
      )
  return target ? sampleGuidePath(target) : undefined
}

function lessonLabel(lesson: { title: string }, index: number): string {
  return `${String(index + 1).padStart(2, '0')} ${lesson.title}`
}

interface WorkshopSidebarLink {
  label: string
  link: string
}

interface WorkshopSidebarSection {
  label: string
  collapsed: boolean
  items: WorkshopSidebarLink[]
}

function workshopSidebarItems(
  workshop: SampleGuideWorkshop,
  currentGuide: SampleGuideEntry
): Array<WorkshopSidebarLink | WorkshopSidebarSection> {
  const overview = workshop.guides.find((guide) => guide.data.language === currentGuide.data.language)
  const lessonGuides = workshop.lessonGuides
    .filter((guide) => guide.data.language === currentGuide.data.language)
    .sort(
      (left, right) =>
        (sampleGuideWorkshopLesson(left)?.order ?? left.data.order) -
        (sampleGuideWorkshopLesson(right)?.order ?? right.data.order)
    )

  const overviewItems: WorkshopSidebarLink[] = overview ? [{ label: 'Overview', link: sampleGuidePath(overview) }] : []
  const currentLesson = sampleGuideWorkshopLesson(currentGuide)
  const currentSectionId = currentLesson
    ? (sampleGuideWorkshopSection(workshop, currentLesson)?.id ?? currentLesson.sectionId)
    : undefined
  const currentSectionTitle = currentLesson
    ? (sampleGuideWorkshopSection(workshop, currentLesson)?.title ?? currentLesson.section)
    : undefined
  const lessons = lessonGuides.map((guide, index) => ({
    section: (() => {
      const lesson = sampleGuideWorkshopLesson(guide)
      if (!lesson) return undefined
      return sampleGuideWorkshopSection(workshop, lesson)?.title ?? lesson.section
    })(),
    sectionId: (() => {
      const lesson = sampleGuideWorkshopLesson(guide)
      if (!lesson) return undefined
      return sampleGuideWorkshopSection(workshop, lesson)?.id ?? lesson.sectionId
    })(),
    item: {
      label: lessonLabel(sampleGuideWorkshopLesson(guide) ?? workshop.metadata.lessons[index]!, index),
      link: sampleGuidePath(guide),
    },
  }))

  if (workshop.metadata.sections) {
    const declaredSections = workshop.metadata.sections
      .filter((section) => section.status === 'available')
      .map((section) => ({
        label: section.title,
        collapsed: currentSectionId !== section.id,
        items: lessons.filter((lesson) => lesson.sectionId === section.id).map((lesson) => lesson.item),
      }))
      .filter((section) => section.items.length > 0)
    const ungrouped = lessons.filter((lesson) => !lesson.sectionId).map((lesson) => lesson.item)
    return [...overviewItems, ...declaredSections, ...ungrouped]
  }

  if (!lessons.some((lesson) => lesson.section)) {
    return [...overviewItems, ...lessons.map((lesson) => lesson.item)]
  }

  const sections = new Map<string, WorkshopSidebarLink[]>()
  for (const lesson of lessons) {
    const section = lesson.section ?? 'Workshop'
    const items = sections.get(section)
    if (items) items.push(lesson.item)
    else sections.set(section, [lesson.item])
  }

  return [
    ...overviewItems,
    ...[...sections].map(([label, items]) => ({
      label,
      collapsed: currentSectionTitle !== label,
      items,
    })),
  ]
}

function buildCategorySidebar(guides: SampleGuideEntry[], currentGuide?: SampleGuideEntry) {
  const availableLanguages = new Set(guides.map((guide) => guide.data.language))
  const languages = currentGuide
    ? [currentGuide.data.language]
    : SDK_LANGUAGES.filter((language) => availableLanguages.has(language))

  return languages.map((language) => {
    const languageGuides = sortSampleGuides(guides.filter((guide) => guide.data.language === language))
    return {
      label: languageLabel(language),
      collapsed: false,
      items: groupSampleGuideCategories(languageGuides).map((category) => ({
        label: category.label,
        collapsed: false,
        items: category.families.flatMap((family) =>
          family.guides.map((guide) => ({
            label: guide.data.title,
            link: sampleGuidePath(guide),
          }))
        ),
      })),
    }
  })
}

export function buildSampleGuideSidebar(guides: SampleGuideEntry[], currentGuide?: SampleGuideEntry) {
  const catalogMode = currentGuide?.data.catalogMode ?? guides[0]?.data.catalogMode
  if (!currentGuide) return []
  if (catalogMode === 'legacy') return buildCategorySidebar(guides, currentGuide)

  const currentWorkshop = sampleGuideWorkshopForGuide(guides, currentGuide)
  if (!currentWorkshop) return buildCategorySidebar(guides, currentGuide)

  return [
    {
      label: currentWorkshop.metadata.title,
      collapsed: false,
      items: workshopSidebarItems(currentWorkshop, currentGuide),
    },
  ]
}

export function isSampleGuidePath(pathname: string): boolean {
  const root = pathWithBase('/examples')
  return pathname === root || pathname.startsWith(`${root}/`)
}
