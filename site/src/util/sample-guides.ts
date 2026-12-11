import type { CollectionEntry } from 'astro:content'
import { SDK_LANGUAGES } from '../config/languages'
import { type SampleWorkshopLessonDefinition, type SampleWorkshopLessonReference } from '../config/samples'
import { pathWithBase } from './links'
import { languageLabel } from './source-links'

export type SampleGuideEntry = CollectionEntry<'sampleGuides'>
export type SampleGuideKind = SampleGuideEntry['data']['guideKind']
export type WorkshopLessonGuide = SampleWorkshopLessonDefinition & SampleWorkshopLessonReference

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

const WORKSHOP_LEVEL_ORDER = ['beginner', 'intermediate', 'advanced'] as const

export interface SampleGuideWorkshopSummary {
  lessonCount: number
  lessonLabel: string
  levelLabel: string
}

export function sampleGuideWorkshopSummary(
  workshop: SampleGuideWorkshop,
  language: SampleGuideEntry['data']['language']
): SampleGuideWorkshopSummary {
  const lessonCount = workshop.lessonGuides.filter((guide) => guide.data.language === language).length
  const availableLevels = new Set(
    workshop.metadata.sections?.filter((section) => section.status === 'available').map((section) => section.level) ??
      []
  )
  const orderedLevels = WORKSHOP_LEVEL_ORDER.filter((level) => availableLevels.has(level))
  const firstLevel = orderedLevels[0] ?? workshop.metadata.level
  const lastLevel = orderedLevels.at(-1) ?? firstLevel
  const formatLevel = (level: string) => level.charAt(0).toUpperCase() + level.slice(1)

  return {
    lessonCount,
    lessonLabel: `${lessonCount} ${lessonCount === 1 ? 'lesson' : 'lessons'}`,
    levelLabel:
      firstLevel === lastLevel ? formatLevel(firstLevel) : `${formatLevel(firstLevel)} → ${formatLevel(lastLevel)}`,
  }
}

export function sampleGuideKind(guide: SampleGuideEntry): SampleGuideKind {
  return guide.data.guideKind
}

export function sampleGuideWorkshopLesson(
  guide: SampleGuideEntry,
  workshop?: SampleGuideWorkshop
): WorkshopLessonGuide | undefined {
  const reference = guide.data.workshopLesson
  const metadata = workshop?.metadata ?? guide.data.familyMetadata
  if (!reference || !metadata) return undefined
  const definition = metadata.lessons.find((lesson) => lesson.id === reference.id)
  return definition ? { ...definition, ...reference } : undefined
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
    if (!workshops.has(metadata.id)) {
      workshops.set(metadata.id, { key: metadata.id, metadata, guides: [], lessonGuides: [] })
    }
  }

  for (const guide of sortSampleGuides(guides)) {
    if (!guide.data.family) continue
    const workshop = workshops.get(guide.data.family)
    if (!workshop) continue
    if (sampleGuideKind(guide) === 'workshop-lesson') {
      workshop.lessonGuides.push(guide)
    } else if (sampleGuideKind(guide) === 'workshop-overview') {
      workshop.guides.push(guide)
    }
  }

  for (const workshop of workshops.values()) {
    workshop.guides = sortSampleGuidesByLanguage(workshop.guides)
    workshop.lessonGuides.sort((left, right) => {
      const languageDifference = languageOrder(left.data.language) - languageOrder(right.data.language)
      if (languageDifference !== 0) return languageDifference
      return (
        (left.data.workshopLesson?.order ?? left.data.order) - (right.data.workshopLesson?.order ?? right.data.order)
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
  if (!guide.data.family) return undefined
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
        (left.data.workshopLesson?.order ?? left.data.order) - (right.data.workshopLesson?.order ?? right.data.order)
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
  const currentLessonId = current.data.workshopLesson?.id

  return guides.find((guide) => {
    if (guide.data.language !== targetLanguage || guide.data.family !== current.data.family) return false
    if (sampleGuideKind(guide) !== currentKind) return false
    if (currentKind !== 'workshop-lesson') return true
    return guide.data.workshopLesson?.id === currentLessonId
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
  const target =
    sampleGuideKind(current) === 'sample'
      ? catalogGuides.find(
          (guide) =>
            guide.data.language === targetLanguage &&
            guide.data.family === current.data.family &&
            sampleGuideKind(guide) === sampleGuideKind(current)
        )
      : workshopCounterpart(catalogGuides, current, targetLanguage)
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
        (left.data.workshopLesson?.order ?? left.data.order) - (right.data.workshopLesson?.order ?? right.data.order)
    )

  const overviewItems: WorkshopSidebarLink[] = overview ? [{ label: 'Overview', link: sampleGuidePath(overview) }] : []
  const currentLesson = sampleGuideWorkshopLesson(currentGuide, workshop)
  const currentSectionId = currentLesson
    ? (sampleGuideWorkshopSection(workshop, currentLesson)?.id ?? currentLesson.sectionId)
    : undefined
  const currentSectionTitle = currentLesson
    ? (sampleGuideWorkshopSection(workshop, currentLesson)?.title ?? currentLesson.section)
    : undefined
  const lessons = lessonGuides.map((guide, index) => ({
    section: (() => {
      const lesson = sampleGuideWorkshopLesson(guide, workshop)
      if (!lesson) return undefined
      return sampleGuideWorkshopSection(workshop, lesson)?.title ?? lesson.section
    })(),
    sectionId: (() => {
      const lesson = sampleGuideWorkshopLesson(guide, workshop)
      if (!lesson) return undefined
      return sampleGuideWorkshopSection(workshop, lesson)?.id ?? lesson.sectionId
    })(),
    item: {
      label: lessonLabel(sampleGuideWorkshopLesson(guide, workshop) ?? workshop.metadata.lessons[index]!, index),
      link: sampleGuidePath(guide),
    },
  }))

  if (workshop.metadata.sections) {
    const declaredSections = workshop.metadata.sections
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

  const moreExamples = sortSampleGuides(
    standaloneSampleGuides(guides).filter((guide) => guide.data.language === currentGuide.data.language)
  ).map((guide) => ({
    label: guide.data.title,
    link: sampleGuidePath(guide),
  }))

  return [
    {
      label: currentWorkshop.metadata.title,
      collapsed: false,
      items: workshopSidebarItems(currentWorkshop, currentGuide),
    },
    ...(moreExamples.length > 0
      ? [
          {
            label: 'More examples',
            collapsed: false,
            items: moreExamples,
          },
        ]
      : []),
  ]
}

export function isSampleGuidePath(pathname: string): boolean {
  const root = pathWithBase('/examples')
  return pathname === root || pathname.startsWith(`${root}/`)
}
