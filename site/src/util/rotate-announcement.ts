/** Cycle a multi-link announcement one link at a time, holding while it is hovered or focused. */
export function rotateAnnouncement(root: Document | Element, intervalMs = 3000): void {
  const group = root.querySelector<HTMLElement>('.announcement__links')
  const items = [...(group?.querySelectorAll<HTMLElement>('.announcement__item') ?? [])]
  if (!group || items.length < 2) return

  let current = 0
  const show = (index: number) => {
    if (index === current) return
    group.toggleAttribute('data-rotating', true)
    items.forEach((item, i) => {
      item.classList.toggle('is-leaving', i === current)
      item.classList.toggle('is-active', i === index)
    })
    current = index
  }

  // Hidden links stay in the tab order, so focusing one brings it into view.
  group.addEventListener('focusin', (event) => show(items.indexOf(event.target as HTMLElement)))
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return

  const timer = setInterval(() => {
    if (group.matches(':hover') || group.contains(group.ownerDocument.activeElement)) return
    show((current + 1) % items.length)
  }, intervalMs)
  // Touch has no hover, so a press stops the rotation for good.
  group.addEventListener('pointerdown', () => clearInterval(timer), { once: true })
}
