export default class TextCache<Value> {
  get(key: string): Value | undefined
  set(key: string, value: Value): void
}
