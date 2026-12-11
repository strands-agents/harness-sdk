# Strands Stash

Mount memory, knowledge bases, and tool results in one workspace. Agents read the files they need as they work.

## Set up a context mount

Save this as stash.toml. Follow the quickstart to create the mount and connect it to Codex.

```sh
npm install -g @strands-agents/stash
```

```toml
mount_point = "/tmp/ops-context"
harnesses = ["codex"]
```

## Capabilities

- **Bring sources into one workspace.** Connect memory, knowledge bases, or MCP servers. Each source gets a folder and a guide to what it holds. [Connect sources](https://strandsagents.com/docs/user-guide/stash/guides/connect-sources/).
- **Read large results on demand.** Give the agent a preview and a file path for large results so it can read the part it needs. [Explore progressive disclosure](https://strandsagents.com/docs/user-guide/stash/capabilities/progressive-disclosure/).
- **Keep notes across sessions.** Store notes in local memory so the agent can find earlier work after compaction or in a later session. [Explore local memory](https://strandsagents.com/docs/user-guide/stash/capabilities/local-memory/).

## Content

- [Introducing Strands Stash: a workspace for your agent's context](https://strandsagents.com/blog/introducing-strands-stash/) (Strands Blog, December 1, 2026): Strands Stash gives agents a stateful workspace for tool results, memory, and connected sources, so each model request uses only the context it needs.

## Start with Strands Stash

- [Run the quickstart](https://strandsagents.com/docs/user-guide/stash/quickstart/)
- [Connect a context source](https://strandsagents.com/docs/user-guide/stash/guides/connect-sources/)
- [Find your agent integration](https://strandsagents.com/docs/user-guide/stash/integrations/harnesses/)
