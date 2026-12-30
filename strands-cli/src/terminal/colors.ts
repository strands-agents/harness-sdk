export function colorChannels(hex: string): number[] {
  return [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16))
}

export function hexColor(channels: readonly number[]): string {
  return `#${channels.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`
}

export function mixHexColors(from: string, to: string, progress: number): string {
  if (!/^#[0-9a-f]{6}$/iu.test(from) || !/^#[0-9a-f]{6}$/iu.test(to)) {
    return to
  }
  const amount = Math.max(0, Math.min(1, progress))
  const ends = colorChannels(to)
  return hexColor(colorChannels(from).map((start, index) => Math.round(start + (ends[index]! - start) * amount)))
}
