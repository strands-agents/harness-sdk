import { describe, expect, it } from 'vitest'
import { metadataPlacements } from '../../src/ui/presentation.js'
import { snapshot } from '../fixtures/chat-snapshot.js'

function metadataSnapshot(model: string, cwd: string) {
  const current = snapshot()
  return snapshot({ runtime: { ...current.runtime, model, effort: 'High', cwd }, permissionMode: 'default' })
}

describe('metadataPlacements', () => {
  it('labels bypass and custom permission modes beside effort', () => {
    const current = metadataSnapshot('Claude Opus 4.6', '/work')
    const bypass = metadataPlacements({ ...current, permissionMode: 'bypassPermissions' }, 100)
    const custom = metadataPlacements({ ...current, permissionPreset: 'custom' }, 100)
    expect(bypass[0]!.text).toContain('Claude Opus 4.6 • High • Bypass')
    expect(custom[0]!.text).toContain('Claude Opus 4.6 • High • Custom')
  })

  it('keeps an available update actionable without overflowing narrow footers', () => {
    const current = metadataSnapshot('Claude Opus 4.6', '/work')
    const wide = metadataPlacements(current, 100, '0.2.1').at(-1)!
    expect(wide.actions).toEqual([
      { target: 'update', text: '↑ Update 0.2.1' },
      { target: 'setup', text: '/setup' },
      { target: 'settings', text: '/settings' },
    ])

    for (const width of [20, 40, 80]) {
      const placements = metadataPlacements(current, width, '0.2.1')
      expect(placements.reduce((sum, placement) => sum + placement.width, 0)).toBeLessThanOrEqual(
        Math.max(0, width - 2)
      )
      expect(placements.at(-1)?.actions?.[0]?.target).toBe('update')
    }
  })
})
