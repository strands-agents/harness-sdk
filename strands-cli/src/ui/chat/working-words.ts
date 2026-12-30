/** What the line above the message box calls plain work, one word for each turn. Add words here. */
export const WORKING_WORDS: readonly string[] = [
  'Working',
  'Thinking',
  'Pondering',
  'Ruminating',
  'Spinning',
  'Cooking',
  'Zooming',
  'Processing',
  'Crunching',
  'Harnessing',
  'Whizzing',
  'Grinding',
  'Brewing',
  'Tinkering',
  'Weaving',
  'Hopping',
]

let lastWord: string | undefined

/** A random word, never the last one, whichever chat showed that. */
export function nextWorkingWord(): string {
  const words = WORKING_WORDS.filter((word) => word !== lastWord)
  lastWord = words[Math.floor(Math.random() * words.length)]!
  return lastWord
}
