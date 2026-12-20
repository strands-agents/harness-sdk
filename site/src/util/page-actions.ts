/** A link beside the page title, next to "View as Markdown" and "Edit on GitHub". */
export interface PageAction {
  label: string
  href: string
  /** A Starlight icon name. */
  icon: 'document' | 'external' | 'github' | 'rss'
  /** Opens in a new tab: a link off the site. */
  external?: boolean
  /** MIME type of the target, e.g. `application/rss+xml`. */
  type?: string
}
