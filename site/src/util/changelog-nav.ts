/**
 * Navigation shared by every changelog page: the left sidebar, the mobile
 * stream menu, and the stream a release page belongs to.
 */
import {
  changelogStreamPath,
  changelogStreams,
  LANGUAGE_META,
  SDK_META,
  hasLanguageStreams,
  streamLabel,
  type ChangelogStream,
  type Sdk,
} from '../config/changelog'

interface SidebarLink {
  label: string
  link: string
}
interface SidebarGroup {
  label: string
  collapsed?: boolean
  items: SidebarItem[]
}
type SidebarItem = SidebarLink | SidebarGroup

/** Sidebar for StarlightPage: Overview, SDK and Harness with a page per language, then the other products. */
export function changelogSidebar(): SidebarItem[] {
  const products: SidebarItem[] = (Object.keys(SDK_META) as Sdk[]).map((sdk) =>
    hasLanguageStreams(sdk)
      ? {
          label: SDK_META[sdk].label,
          collapsed: false,
          items: SDK_META[sdk].languages.map((language) => ({
            label: LANGUAGE_META[language].label,
            link: changelogStreamPath(sdk, language),
          })),
        }
      : { label: SDK_META[sdk].label, link: changelogStreamPath(sdk) }
  )
  return [{ label: 'Releases', items: [{ label: 'Overview', link: '/changelog/' }, ...products] }]
}

/** Options for the mobile stream menu, which stands in for the sidebar on narrow screens. */
export function changelogMenu(): Array<{ label: string; path: string }> {
  return [
    { label: 'Overview', path: '/changelog/' },
    ...changelogStreams().map(({ sdk, language }) => ({
      label: streamLabel(sdk, language),
      path: changelogStreamPath(sdk, language),
    })),
  ]
}

/** The stream page a release page (`/changelog/sdk/rust-v0.1.0/`) belongs to, without the site base. */
export function changelogReleaseStreamPath(path: string): string | undefined {
  const [, sdk, language] = /^\/changelog\/([a-z]+)\/(?:([a-z]+)-)?v[^/]+\/$/.exec(path) ?? []
  if (!sdk || !Object.hasOwn(SDK_META, sdk)) return undefined
  return changelogStreamPath(sdk as Sdk, language)
}

export type { ChangelogStream }
