const CUBE_LEVELS = [0, 95, 135, 175, 215, 255]
/** The color cube and the gray ramp of the 256-color palette, which start at entry 16. */
const PALETTE = [
  ...CUBE_LEVELS.flatMap((red) => CUBE_LEVELS.flatMap((green) => CUBE_LEVELS.map((blue) => [red, green, blue]))),
  ...Array.from({ length: 24 }, (_, step) => Array(3).fill(8 + step * 10)),
]
const indexes = new Map()

/** Counting how far the channels drift apart keeps the hue, so a dark red does not become pink. */
const distance = (color, entry) => {
  const [red, green, blue] = color.map((channel, index) => entry[index] - channel)
  return red ** 2 + green ** 2 + blue ** 2 + (red - green) ** 2 + (green - blue) ** 2 + (blue - red) ** 2
}

/**
 * The entry of the 256-color palette closest to a `#rrggbb` color. Chalk scales each channel onto the color cube, which
 * turns a near-black like `#0f2019` into bright green, so a slowly pulsing background flashes.
 */
export default function hexToAnsi256(hex) {
  if (!indexes.has(hex)) {
    const color = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16))
    const distances = PALETTE.map((entry) => distance(color, entry))
    indexes.set(hex, 16 + distances.indexOf(Math.min(...distances)))
  }
  return indexes.get(hex)
}
