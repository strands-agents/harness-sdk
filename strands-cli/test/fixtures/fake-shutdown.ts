/** What `Agent.shutdown()` does for a fake agent, which has no tool providers to leave: it saves the memory. */
export async function fakeShutdown(this: { memoryManager?: { flush(): Promise<void> } }): Promise<void> {
  await this.memoryManager?.flush()
}
