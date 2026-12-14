A policy is the `policy.dw` file of `permit` and `forbid` rules that decides each request the workload makes through the box’s trusted process (the part of Box that runs outside the box and answers its requests). `box.toml` sets what the workload’s own system calls can reach, and the operating system enforces that. Inside that reach, policy decides each request the workload sends through the box’s trusted process.

Audience: an operator who wants to write or change a policy. [Write a policy and read what it decided](/docs/user-guide/box/guides/write-a-policy/index.md) walks through a first one, and [the action vocabulary](/docs/user-guide/box/reference/policy-actions/index.md) lists every field a rule can read.

## When the box asks policy

Four parts of the box ask policy, each about its own boundary:

-   **Strands Shell**, the box’s own shell, which the agent’s shell tool runs. It asks once per command line, as `shell:exec` or `shell:spawn`, and once per file operation a command makes, as `fs:*`.
-   **Monty**, the Python interpreter the box runs for the agent’s scripts. It asks once per file operation, as `fs:*`.
-   **The egress gateway.** It asks once per connection, as `net:connect`, and once per HTTP request, as `http:request`. It asks `mcp:call` for MCP requests whose host matches a declared server, except the protocol methods listed in the [action reference](/docs/user-guide/box/reference/policy-actions/index.md#mcp).
-   **The MCP broker.** It asks once per request to a local MCP server, as `mcp:call`. On a `tools/call` it asks a second time, as the tool’s own generated action. At startup it asks once for each declared server, as `shell:spawn`.

Three facts decide every request:

-   **The box denies by default.** With no matching `permit`, a request is refused. A `box.toml` with no `policy` key, or a `policy.dw` with no rules, refuses every request that reaches policy.
-   **A `forbid` beats a `permit`.** Write an exception to a broad permit as a `forbid`.
-   **A `permit` only widens.** A restriction such as a budget is a `forbid`.

The agent’s own system calls reach a path in `[agent.filesystem]` with no decision and no record. [Security](/docs/user-guide/box/security/index.md) states where each tier governs.

## How a rule reads

```text
@id("no_env")
@description("The .env file holds credentials the agent must not read.")
forbid (principal, action == Box::Action::"fs:read", resource)
when { context.input.path == "~/project/.env" };
```

From the top:

-   **`@id("no_env")`** names the rule. A denial and the decision log name the rule by this id, so give each rule its own.
-   **`@description("…")`** is the error message returned when the rule denies.
-   **`forbid`** is the effect. The other effect is `permit`.
-   **`principal`** is always the agent. Write it as `principal`, with no condition.
-   **`action == Box::Action::"fs:read"`** names the one action this rule decides.
-   **`resource`** is always the same fixed resource. Write it as `resource`, with no condition.
-   **`when { … }`** is the condition. It reads the request’s `context.input` fields, and `path` is one of the fields `fs:read` carries.

`@id` and `@description` are the only annotations a rule may carry, each at most once. [Any other annotation](#an-annotation-the-box-does-not-know) and [a repeated one](#an-annotation-written-twice-on-one-rule) refuse to load.

A rule with a `when temporal { … }` clause also reads the box’s recorded history, so it can count earlier events or require one. [A budget over time](#a-budget-over-time) and [commit only after the tests passed](#commit-only-after-the-tests-passed) show the two shapes.

## How a denial reads

A denial names the path, program, or host the rule saw, then the rule, then its description:

```text
strands-shell: cat: policy denied this operation on '~/project/.env' [policy: no_env]: The .env file holds credentials the agent must not read.
```

The agent reads the same text, so write each `@description` for the agent. The tail has one of these shapes:

-   `[policy: <id>]: <description>`: a `forbid` with that `@id` matched.
-   `[policy: <id>]`: a `forbid` matched, and it has no `@description`.
-   `[default-deny]: No permit policy matched this request.`: no `permit` matched. Add one if the operation is intended.
-   `[policy-pending]: The complete policy bundle is not installed.`: an MCP tool’s schema is still being discovered. The call can be retried.
-   `because the request could not be evaluated.`: the engine hit an internal fault, and it denied the request.

A denial of an experimental [tool grammar](/docs/user-guide/box/reference/configuration/index.md#toolnamegrammar) action reads the same way, on the path of the program. The decision log names the grammar action.

Each caller shows the text in its own form:

-   **A shell command** prints it on stderr. A command the policy refused exits `126`. When policy refuses a file operation inside a command it permitted, the command fails with its own status (`1` for `cat`).
-   **Python in the box** raises a `PermissionError` whose message is the text. The script can catch it.
-   **An HTTP request** receives a `403` response whose body is the text. The request never leaves the box.
-   **An MCP call** receives a JSON-RPC error with code `-32001` and the text, followed by the method in parentheses.

Three refusals look like a denial, and no `permit` lifts them:

-   **A path inside the box directory, or the `box.toml` or `policy.dw` this run loaded, is refused whatever the policy says.** The decision log records the cause as `enforcement`, and [step 4 of the tutorial](/docs/user-guide/box/guides/write-a-policy/index.md#step-4-read-the-decision-log) shows how to read it. [What Box always enforces](/docs/user-guide/box/security/index.md#what-box-always-enforces) states the rule.
-   **A program that a tool grammar binds, run by its bound name after its file was replaced or removed, or run by the agent under a name that only a stdio `[mcp.<name>]` declares, is refused whatever the policy says.** The tail is `[tool-grammar]`, then the reason, then `No policy can permit it.` [`shell:spawn`](/docs/user-guide/box/reference/shell/index.md#shellspawn) states the cases.
-   **A file tool of the harness itself fails with “operation not permitted” on macOS, or “no such file or directory” on Linux, and the decision log holds no record.** The path is outside every `[agent.filesystem]` list. Add it to a list in `box.toml` if the agent is meant to reach it.

## The actions

The box ships eleven actions in four categories, and generates one more for each MCP tool it discovers. Each experimental [tool grammar](/docs/user-guide/box/reference/configuration/index.md#toolnamegrammar) adds its own `Tool::<name>` actions. [The action vocabulary](/docs/user-guide/box/reference/policy-actions/index.md) lists the fields of each one.

-   **[Filesystem](/docs/user-guide/box/reference/policy-actions/index.md#filesystem)**: a file operation in Strands Shell or Monty. `fs:read`, `fs:write`, `fs:delete`, `fs:move`, and the reserved `fs:other`.
-   **[Network](/docs/user-guide/box/reference/policy-actions/index.md#network)**: an outbound call through the egress gateway. Each call is two decisions: `net:connect` for the connection, before TLS, and `http:request` for each request inside it, after TLS on an HTTPS connection. A WebSocket handshake is `websocket:connect` in place of `http:request`.
-   **[Shell](/docs/user-guide/box/reference/policy-actions/index.md#shell)**: a command line in Strands Shell, judged once after the shell resolves its first word to a program. `shell:exec` for a program the shell implements, such as `cat` or `grep`, and `shell:spawn` for a program of the surrounding OS, such as `git`, and for the start of each stdio MCP server `box.toml` declares.
-   **[MCP](/docs/user-guide/box/reference/policy-actions/index.md#mcp)**: a request through a declared MCP server, with [host-based matching](/docs/user-guide/box/guides/add-an-mcp-server/index.md#remote-destination-matching) for remote servers. `mcp:call` decides each request except the protocol methods listed in the action reference. One generated `<server>::Action::"<tool>"` per discovered tool decides a `tools/call` after `mcp:call` permitted it.

## Common rules

Seven rules an operator writes often. Each one is a working rule. Copy it beside the permits from [your first policy](/docs/user-guide/box/guides/write-a-policy/index.md), replace `~/project` with your project directory, and run the box. Two of them say what else `box.toml` needs. The first six are `forbid` rules. The last is a pair of `permit` rules that replace two from the tutorial.

### A budget over time

At most twenty writes of file content in one hour. The twenty-first is refused until the oldest counted write is more than an hour old.

```text
@id("write_budget")
@description("At most 20 content writes completed in one hour.")
forbid (principal, action == Box::Action::"fs:write", resource)
when { context.input.operation == Box::FsWriteOperation::"write_content" }
when temporal {
  exists (total: Long). (
    (count for (t: Timepoint). where (
      formerly within 1h (
        Box::Action::"fs:write"::response{ input.path: _, input.operation: Box::FsWriteOperation::"write_content", output.result: Box::FsResponseResult::"completed" } && tp(t)
      )
    )) == total && total >= 20
  )
};
```

```text
strands-shell: tee: policy denied this operation on '~/project/notes.md' [policy: write_budget]: At most 20 content writes completed in one hour.
```

-   The rule counts `fs:write::response` events with result `completed`, which the box records when a content write finishes. A refused write does not count, and a write still in flight does not count yet, so a burst of writes started together can exceed the budget by the size of the burst.
-   In the Shell, a redirect, `tee`, or `cp` records `descriptor_issued` when it opens the file, not `completed`, so this rule doesn’t count it. Only a time change from `touch` records `completed`. A Python `open(path, "w")` empties the file and isn’t counted either; each write on its handle is. [What a temporal rule observes](/docs/user-guide/box/reference/policy-actions/index.md#what-a-temporal-rule-observes) has the rule.
-   A `touch` changes a file’s times as a `write_content` write, so it counts toward the budget. Only a plain `touch` that creates a file doesn’t count; with `-d`, `-t`, or `-r` it then sets the new file’s times, and that counts.
-   The `when` clause limits the `forbid` to content writes. A `mkdir` is `fs:write` with operation `create_dir`, so the budget leaves it alone. A rename is `fs:move`, and a delete is `fs:delete`; each needs its own rule.
-   The persisted count survives a restart of the box and an edit to another rule. A process crash can lose recent events; see [history persistence](#history-persistence-and-process-crashes).

For an exact count of attempts, including refused ones, replace the predicate inside `formerly within 1h ( … )` with:

```text
Box::Action::"fs:write"::request{ input.path: _, input.operation: Box::FsWriteOperation::"write_content" } && tp(t)
```

Write a budget as a `forbid`. [A cap written as a permit](#a-cap-written-as-a-permit) shows what happens at load when a budget is written as a `permit`.

### A rate limit on one host

This rule refuses new requests to `api.github.com` when Box has recorded at least sixty response outcomes for that host in the last ten minutes. Pending exchanges do not count yet. Write it beside a `permit` for `api.github.com` on `http:request`, such as the `github_request` rule in [the `[egress.<name>]` table](/docs/user-guide/box/guides/network-and-credentials/index.md#example).

```text
@id("github_rate_limit")
@description("Refuse requests when at least 60 response outcomes for api.github.com were recorded in the last 10 minutes.")
forbid (principal, action == Box::Action::"http:request", resource)
when { context.input.host == "api.github.com" }
when temporal {
  exists (total: Long). (
    (count for (t: Timepoint). where (
      formerly within 10m (
        Box::Action::"http:request"::response{ input.host: "api.github.com" } && tp(t)
      )
    )) == total && total >= 60
  )
};
```

-   The rule counts `http:request::response` events for the host, using their recording times for the ten-minute window. The gateway records the outcome when the exchange ends, including failure or timeout. A refused request or a request that definitely failed to reach upstream does not count. Pending exchanges do not count yet, so several requests can pass before earlier exchanges end. Those requests can make the total exceed the limit.
-   The `when` clause scopes the `forbid` to the one host, so a request to any other host is unaffected. The same shape on `net:connect` limits connections rather than requests. A connect that failed counts too, so the limit holds against an agent that probes closed ports.
-   The agent receives a `403` whose body names the rule, as `[policy: github_rate_limit]`, and its description. [How a denial reads](#how-a-denial-reads) shows the form.

### Deny a program and its aliases

`rm` is refused under every spelling that resolves to the shell’s `rm`: `"rm" x`, `\rm x`, `X=rm; $X x`, and `alias safe=rm; safe x` are each judged as `rm`. Every other command the shell implements still runs.

```text
@id("no_rm")
@description("Nothing is removed from the command line.")
forbid (principal, action == Box::Action::"shell:exec", resource)
when { context.input.program == "rm" };
```

```text
strands-shell: effect denied: policy denied this operation on 'rm' [policy: no_rm]: Nothing is removed from the command line.
```

A path spelling such as `/bin/rm` names a binary of the surrounding OS, which is a `shell:spawn`. A rule on a spawned binary compares `program_path`, the resolved path of the binary:

```text
@id("no_host_git")
forbid (principal, action == Box::Action::"shell:spawn", resource)
when { context.input.program_path == "/usr/bin/git" };
```

### Read files, keep listings closed

A file the agent names is readable, and every directory listing is refused. `cat ~/project/src/main.rs` succeeds. `ls ~/project/src` is refused, and so is a pattern such as `~/project/src/*.rs`, because expanding it lists the directory.

```text
@id("no_listing")
@description("Directory listings stay closed.")
forbid (principal, action == Box::Action::"fs:read", resource)
when { context.input.operation == Box::FsReadOperation::"enumerate" };
```

```text
strands-shell: ls: policy denied this operation on '~/project/src' [policy: no_listing]: Directory listings stay closed.
```

Every filesystem request carries `operation`, the exact verb, so a rule can single out one verb of an action. [The action vocabulary](/docs/user-guide/box/reference/policy-actions/index.md#filesystem) lists the verbs of each action.

### Commit only after the tests passed

`git commit` runs only when a `cargo test` exited `0` in the last hour. Before the first pass, after a failure with no later pass, or once the last pass is more than an hour old, it is refused.

```text
@id("test_before_commit")
@description("Run the tests first.")
forbid (principal, action == Box::Action::"shell:spawn", resource)
when {
  context.input.program == "git" &&
  context.input has arg1 && context.input.arg1 == "commit"
}
unless temporal {
  formerly within 1h (
    Box::Action::"shell:spawn"::response{ input.program: "cargo", input.arg1: "test", output.status: 0 }
  )
};
```

```text
strands-shell: effect denied: policy denied this operation on '/usr/bin/git' [policy: test_before_commit]: Run the tests first.
```

-   The rule needs a `shell:spawn` permit for `git` and one for `cargo`, and a [`[tool.<name>]`](/docs/user-guide/box/reference/shell/index.md#toolname) table in `box.toml` for each of the two programs. The policy in [your first policy](/docs/user-guide/box/guides/write-a-policy/index.md) has no `shell:spawn` permit, so add these two:
    
    ```text
    @id("spawn_git")
    permit (principal, action == Box::Action::"shell:spawn", resource)
    when { context.input.program_path == "/usr/bin/git" && context.input.program == "git" };
    
    @id("spawn_cargo")
    permit (principal, action == Box::Action::"shell:spawn", resource)
    when { context.input.program_path == "~/.cargo/bin/cargo" && context.input.program == "cargo" };
    ```
    
-   `arg1` is optional, because a command can have no arguments, so the rule guards it with `context.input has arg1`.
    
-   The condition is keyed on `::response`, the event the box records when `cargo test` finishes, with the exit status as `output.status`. A `::request` event exists for a refused attempt too, so a rule keyed on it would pass after a refused `cargo test`.
    

### Forbid one URL path on a host

Every request under `/v1/` on `api.example.com` is permitted, except the endpoints under `/v1/admin`.

`context.input.path` is the exact path the gateway forwards. The gateway puts the path in canonical form first: it decodes the percent-escapes of unreserved characters, keeps `%2F` encoded with uppercase hex digits, and removes `.` and `..` segments. `/v1/./admin`, `/v1/%61dmin`, and `/v1/users/../admin` all reach policy as `/v1/admin`, and `/v1/admin%2fexport` reaches it as `/v1/admin%2Fexport`.

The gateway keeps repeated slashes and `%2F`, and the server receives them. Servers disagree about such a path: some serve `/v1//admin` as `/v1/admin`, and others, such as S3, treat `a//b` and `a/b` as two different keys. A `forbid` on `/v1/admin` beside a permit on `/v1/*` therefore leaves `/v1//admin` and `/v1/admin%2Fexport` permitted. Add a second `forbid` that refuses both forms on that host:

```text
@id("api_connect")
permit (principal, action == Box::Action::"net:connect", resource)
when { context.input.host == "api.example.com" };

@id("api_v1")
permit (principal, action == Box::Action::"http:request", resource)
when { context.input.host == "api.example.com" && context.input.path like "/v1/*" };

@id("no_admin")
forbid (principal, action == Box::Action::"http:request", resource)
when {
  context.input.host == "api.example.com" &&
  (context.input.path == "/v1/admin" || context.input.path like "/v1/admin/*")
};

@id("no_ambiguous_slash")
forbid (principal, action == Box::Action::"http:request", resource)
when {
  context.input.host == "api.example.com" &&
  (context.input.path like "*//*" || context.input.path like "*%2F*")
};
```

| Request | Decision | Rule |
| --- | --- | --- |
| `/v1/users` | Permitted | `api_v1` |
| `/v1/administrator` | Permitted | `api_v1` |
| `/v1/users?next=//login` | Permitted | `api_v1` |
| `/v1/admin`, `/v1/./admin`, `/v1/%61dmin`, `/v1/users/../admin` | Refused | `no_admin` |
| `/v1/admin/export` | Refused | `no_admin` |
| `/v1//admin`, `/v1///admin/export` | Refused | `no_ambiguous_slash` |
| `/v1/users//42`, `/v1/admin%2Fexport`, `/v1/admin%2fexport` | Refused | `no_ambiguous_slash` |

`context.input.path` holds no query, so the `//` in `?next=//login` is outside the path.

```text
http:request gate: policy denied this operation on 'api.example.com:443/v1//admin' [policy: no_ambiguous_slash].
```

-   `no_ambiguous_slash` refuses every path on the host that holds `//` or `%2F`, including paths the server treats as distinct resources. Scope it to the hosts whose paths your rules forbid.
-   Write the forbid on the path and its children, as `no_admin` does. A pattern on the end of the path, such as `context.input.path like "*/admin"`, refuses `/v1//admin` and also `/v1/users/admin`, and it permits `/v1/admin/` and `/v1/admin/export`.

### Bind a credential to one host and one method

A `POST` to the Bedrock host on port 443 goes out with the key the box holds. Every other method on that host, and every other host, is refused.

The credential is bound in `box.toml`, and the policy permits the request. The two name the same host. Edit the `[egress.model]` table in `box.toml`; [the `[egress.<name>]` table](/docs/user-guide/box/guides/network-and-credentials/index.md) lists its keys:

```toml
[egress.model]
destinations = ["bedrock-runtime.us-west-2.amazonaws.com"]
secret.ref = "env://AWS_BEARER_TOKEN_BEDROCK"
```

Replace the `model_connect` and `model_request` rules of [your first policy](/docs/user-guide/box/guides/write-a-policy/index.md) with these two. Replace rather than add: a second rule with the same `@id` refuses to load, and a renamed copy leaves the broad `model_request` permit in force.

```text
@id("model_connect")
permit (principal, action == Box::Action::"net:connect", resource)
when { context.input.host == "bedrock-runtime.us-west-2.amazonaws.com" && context.input.port == 443 };

@id("model_request")
permit (principal, action == Box::Action::"http:request", resource)
when {
  context.input.host == "bedrock-runtime.us-west-2.amazonaws.com" &&
  context.input.port == 443 &&
  context.input.method == "POST"
};
```

The agent receives a `403` response whose body is the denial, and the request never leaves the box:

```text
http:request gate: policy denied this operation on 'bedrock-runtime.us-west-2.amazonaws.com:443/model/anthropic.claude/invoke' [default-deny]: No permit policy matched this request.
```

A connection to another host is refused before TLS:

```text
policy denied this operation on 'example.com:443' [default-deny]: No permit policy matched this request.
```

A `[egress.<name>]` table with no matching permit leaves the host unreachable. A permit with no binding sends the request with a placeholder in place of the secret, which the provider rejects.

### Reach a service on your machine

The agent reaches `http://host.box.internal:4259`, a service on your machine’s loopback, and no other port there ([a service on your machine](/docs/user-guide/box/guides/network-and-credentials/index.md#a-service-on-your-machine)):

```text
@id("local_llm_connect")
permit (principal, action == Box::Action::"net:connect", resource)
when { context.input.host == "host.box.internal" && context.input.port == 4259 };

@id("local_llm_request")
permit (principal, action == Box::Action::"http:request", resource)
when { context.input.host == "host.box.internal" && context.input.port == 4259 };
```

The gateway decides `net:connect` on the name, then on the address it dials, `ip4 = "127.0.0.1"`. So a forbid on loopback addresses also refuses the name. To keep it, exclude the name:

```text
@id("no_loopback")
forbid (principal, action == Box::Action::"net:connect", resource)
when {
  context.input has ip4 && context.input.ip4 like "127.*" &&
  context.input.host != "host.box.internal"
};
```

A permit on the name doesn’t admit `127.0.0.1:4259`, and a wildcard host permit includes the name.

## Log-only mode

Log-only mode trials a policy without enforcing it. Box decides every action as usual, but a denial from a `forbid`, or from no `permit` matching, doesn’t block: the action goes ahead and Box records what the policy would have denied. Use it to see what a new or generated policy would block on real work before you enforce it.

Turn it on with the table form of the `policy` key in `box.toml`:

```toml
[policy]
source      = "policy.dw"
enforcement = "log_only"      # "enforce" is the default
```

Each would-deny is recorded as a denial that Box didn’t enforce, and it names every rule that would have blocked the action, across all its steps, so one trial finds them all. The `policy_installed` record states the mode on every run. [A decision](/docs/user-guide/box/guides/record-telemetry/index.md#a-decision) lists the keys.

To list what a trial would have denied, filter the decision records on `strands.box.policy.would_deny.ids`. This prints each record’s action, resource, and the rules that would have blocked it:

```sh
jq -r 'select(.resourceLogs) | .resourceLogs[].scopeLogs[]
  | select(.scope.name == "strands-box.policy") | .logRecords[]
  | .attributes | map({(.key): (.value | if has("arrayValue") then (.arrayValue.values | map(.stringValue) | join(","))
      elif has("boolValue") then .boolValue else .stringValue end)}) | add
  | select(has("strands.box.policy.would_deny.ids"))
  | "\(.["strands.box.policy.action"]) \(.["strands.box.policy.resource"]) \(.["strands.box.policy.would_deny.ids"])"' \
  <box_dir>/private/telemetry/records.jsonl
```

A line such as `fs:move ~/agent-home/b.txt no-read-a,no-move-onto-b` is a move that ran in the trial, and that the rules `no-read-a` and `no-move-onto-b` would block once you enforce the policy.

Some denials still block in log-only mode, so a missing or broken policy doesn’t fail open:

-   a policy that isn’t installed yet (`policy_pending`);
-   a rule that fails to evaluate (`internal_fault`);
-   an MCP tool whose rule can never validate;
-   the reachable-paths floor, the sandbox, and credential isolation, which aren’t policy.

An action log-only mode lets through really happens, so history records its real outcome. A later rule that depends on it, such as “allow `git push` only after `npm test` passed”, sees what actually ran. After the first would-deny, a run can take a path an enforcing run wouldn’t, so decisions after `first_flip` are an approximation.

**A box keeps one history across modes.** When you switch the same box from `log_only` to `enforce`, the enforcing run inherits what the trial did, because those actions really happened. A budget over the last hour counts the bytes a trial sent, and an “only after the tests passed” rule is met by a trial’s test run. To start enforcing with no trial behind it, run the trial in its own `box_dir`, or [start with fresh history](#start-with-fresh-history-after-a-dogwood-upgrade) before you enforce.

**The policy protects nothing during a trial.** On the Shell and Monty path the policy is the only thing between the workload and your home directory, credential files, and cloud metadata. The egress gateway attaches each bound credential to a request the policy would deny. Box prints this on stderr at startup. Run trials only where that’s acceptable, such as a disposable VM or a host with no credentials you care about.

## History persistence and process crashes

Box batches policy-history writes in every build. Accepted events affect decisions during the run before those events necessarily reach disk. On each submission, Dogwood flushes if 1,000 events are pending or the oldest pending event has waited at least one second. A separate timer attempts a flush every second, including while Box is idle. A delayed or failed flush can leave older events pending.

If the box’s trusted process crashes or is killed before a completed flush, recent requests and outcomes can be lost. After restart, a count-based limit can admit additional requests because those events no longer count. A normal shutdown stops and joins event producers before the final history flush. A recorded timer failure stops the workload, and a final-flush failure makes the run fail. Shutdown has no fixed completion deadline; an [active upstream exchange](/docs/user-guide/box/guides/network-and-credentials/index.md#errors-and-exit-codes) can delay it.

Earlier builds with `--no-default-features` waited for each event to reach disk. The same build command now batches writes. After a crash, recovered history can omit a request that Box already permitted or an outcome it already used in a decision. Box has no per-event persistence setting. If a build command or Cargo dependency lists `experimental-idle-flush`, remove that feature name. Cargo rejects builds that request the retired feature.

## Start with fresh history after a Dogwood upgrade

This upgrade to Dogwood 1.1.2 requires a new box directory. If the configured directory contains unsupported history, Box refuses to start the workload. The error directs you to start with a new box directory; Box does not erase or convert the old history. Later restarts reuse the new history.

A new directory starts with no recorded activity. Counts and usage budgets start over. An earlier read no longer satisfies a rule that requires that read before a write. If those resets are not acceptable, keep using the existing build and box directory.

To use the new build with fresh history:

1.  Stop the old Box run.
    
2.  Copy its configuration beside the original as `box-1.1.2.toml`. Keep the original configuration and the complete old box directory intact.
    
3.  In the copy, set `box_dir` to a new absolute path outside the workload workspace. Its parent directory must exist. Keep the policy, tool grammar, credential references, and workload settings.
    
4.  Check each `[telemetry.<label>]` table in the copy. For a target with `kind = "file"` whose `destination` points inside the old box directory, change `destination` to an absolute path under the new directory’s `private/` directory. Keep the target’s other settings. Otherwise, the new build continues to write telemetry records to the old directory.
    
5.  Run the new Box executable with the copied configuration:
    
    ```sh
    ./box-core/box run --config /absolute/path/to/box-1.1.2.toml
    ```
    

Replace the configuration path with your copy’s absolute path. `run` creates the new box state and starts the configured workload. Keeping the configuration beside the original preserves relative policy paths. Credential references must still resolve in the operator environment. If `[agent] workspace` is absent, run from the same working directory as before.

Do not copy generated box state or `private/dogwood.redb` into the new directory. Retaining the old directory keeps its history available to the old build. Activity in the new directory does not appear in the old one; there is no conversion between them.

## Troubleshooting load failures

The box validates `policy.dw` before it starts. It refuses to start on a policy it cannot read, or on a policy with a rule it can prove will never match (the refusals call such a rule inert). `box run` prints the refusal on stderr and exits with status `1`. No workload starts, and a box that has run before keeps its state.

```text
strands-box: error[B0103]: policy file /Users/you/box-tutorial/my-box/policy.dw will not load: <refusal>
```

Each refusal below is the text after `will not load:` . Two numberings appear. `rule N` counts from `1` in file order. `policy_N` is the engine’s own name and counts from `0`, so `policy_0` is rule

1.  A rule with no `@id` is named by its effect and position, as `the permit rule with no @id (rule 1)`. When the engine can point at the text, the refusal ends with the line and column in the file, and often a hint in parentheses, such as ``(did you mean `path`?)``.

When the box suspects a rule is inert but cannot prove it, it prints a warning and starts:

```text
policy: warning[<code>]: <finding>
```

### The rule does not parse

A rule ends with `;`, or continues with `when` or `unless`. This one ends with neither:

```text
permit (principal, action == Box::Action::"fs:read", resource)
```

```text
failed to parse policy source: dogwood parse: unexpected end of input; expected `;` to end the policy, or `when`/`unless` to add a condition at line 2, column 1
```

A rule reads the request’s own fields and the recorded history. This one calls out to an external function (an information provider, in the engine’s words), which does not parse:

```text
permit (principal, action == Box::Action::"shell:exec", resource)
when { Scanner::classify(context.input.command) == "safe" };
```

```text
failed to parse policy source: dogwood: information providers are not enabled in this build
```

### A name the vocabulary does not have

An action name is one of [the actions](#the-actions), spelled exactly. This one misspells `fs:read`:

```text
permit (principal, action == Box::Action::"fs:raed", resource);
```

```text
policy references unknown action: for policy `policy_0`, unrecognized action `Box::Action::"fs:raed"` at line 1, column 30 (did you mean `Box::Action::"fs:read"`?); for policy `policy_0`, unable to find an applicable action given the policy scope constraints
```

A field name is one the action carries, and [the action vocabulary](/docs/user-guide/box/reference/policy-actions/index.md) lists them. This one misspells `path`:

```text
permit (principal, action == Box::Action::"fs:read", resource)
when { context.input.paht like "~/project/*" };
```

```text
policy fails schema validation: for policy `policy_0`, attribute `input.paht` in context for Box::Action::"fs:read" not found at line 2, column 8 (did you mean `path`?)
```

An `operation` value is one of the fixed set its action has. The value for a listing is `enumerate`, and this one writes `list`:

```text
forbid (principal, action == Box::Action::"fs:read", resource)
when { context.input.operation == Box::FsReadOperation::"list" };
```

```text
policy fails schema validation: for policy `policy_0`: entity `Box::FsReadOperation::"list"` is of an enumerated entity type, but `"list"` is not declared as a valid eid at line 1, column 1 (valid entity eids: "read_content", "read_metadata", "enumerate", "read_link", "change_dir", "exec")
```

### An optional field read without a guard

An optional field (marked `?` in [the action vocabulary](/docs/user-guide/box/reference/policy-actions/index.md)) is read behind a guard, as `context.input has arg1 && context.input.arg1 == "-rf"`. This one reads `arg1` with no guard:

```text
forbid (principal, action == Box::Action::"shell:exec", resource)
when { context.input.program == "rm" && context.input.arg1 == "-rf" };
```

```text
policy fails schema validation: for policy `policy_0`, unable to guarantee safety of access to optional attribute `input.arg1` in context for Box::Action::"shell:exec" at line 2, column 41 (try testing for the attribute's presence with `context.input has arg1 && ..`)
```

### A temporal clause the engine cannot evaluate

A temporal predicate names one action, so a rule covers a family with one clause per action. This one names the family `fs`:

```text
forbid (principal, action == Box::Action::"fs:write", resource)
when temporal {
  formerly within 60s ( Box::Action::"fs"::request{ input.path: _ } )
};
```

```text
policy fails schema validation: predicate `Box::Action::"fs"::request` does not name a declared event (no event kind `request` derived for action `fs`) at line 3, column 3 (check the action name and event kind; event kinds are typically `request` or `response` and derive from the schema)
```

The longest window is `24h`. The refusal offers to raise `max_window`, but that schema ships inside the box, so shorten the window:

```text
forbid (principal, action == Box::Action::"fs:write", resource)
when temporal {
  formerly within 48h ( Box::Action::"fs:write"::response{ input.path: _ } )
};
```

```text
policy fails schema validation: temporal window `48h` exceeds the maximum allowed window `24h` set by the event schema's `max_window`; shorten this window to at most `24h`, or raise `max_window` in the event schema at line 3, column 3 (every temporal `within` window is capped by the event schema's `max_window` (default 24h); either shorten this window or raise the cap with a `max_window = <interval>` directive at the top of the event schema)
```

An MCP call always records `::response`, even when the server replies with an error, so it never records `::error`. A predicate on `mcp:call::error`, or on a tool action’s `::error`, can’t match:

```text
forbid (principal, action == Box::Action::"shell:exec", resource)
when temporal { formerly within 1h ( Box::Action::"mcp:call"::error{ input.server: "github" } ) };
```

```text
policy uses an unsupported clause: the forbid rule with no @id (rule 1): a temporal predicate names Box::Action::"mcp:call"::error; Box records every MCP outcome as `::response`, so the predicate cannot match; name `::response` instead
```

A connect always records `::response` as well, with `output.connected` set to `false` when the connect failed. A predicate on `net:connect::error` can’t match:

```text
forbid (principal, action == Box::Action::"net:connect", resource)
when temporal { formerly within 1h ( Box::Action::"net:connect"::error{ input.host: _ } ) };
```

```text
policy uses an unsupported clause: the forbid rule with no @id (rule 1): a temporal predicate names Box::Action::"net:connect"::error; Box records every connect outcome as `::response`, so the predicate cannot match; name `::response{ output.connected: false }` for a connect that failed
```

### A literal that nothing can match

A path under the operator’s home is reported `~/…`, and the home itself is reported `~`. A directory outside the operator’s home keeps its absolute path. Every reported path is canonical: it starts with `/` or `~`, holds no `//`, `.`, or `..` segment, and has no trailing slash. A rule that compares a path spelled any other way, such as `"secret.env"` or `"/tmp/../etc/passwd"`, can never match, so Box refuses the rule. To match a name in any directory, start the pattern with `*/`. The check also covers `context.input.program_path` on `shell:spawn` and `context.input.cwd` on `shell:exec` and `shell:spawn`. It doesn’t cover a path in a temporal predicate. The refusal names the spelling to write:

```text
@id("project_read")
permit (principal, action == Box::Action::"fs:read", resource)
when { context.input.path like "/Users/dev/project/*" };
```

```text
policy compares an inert literal: rule @id("project_read") compares context.input.path with the pattern "/Users/dev/project/*", and a path under the operator home is spelled ~/…; write "~/project/*"
```

```text
@id("project_read")
permit (principal, action == Box::Action::"fs:read", resource)
when { context.input.path like "~/project/" };
```

```text
policy compares an inert literal: rule @id("project_read") compares context.input.path with the pattern "~/project/", and a directory is spelled without a trailing slash; write "~/project"
```

```text
@id("no_env_files")
forbid (principal, action == Box::Action::"fs:read", resource)
when { context.input.path == "secret.env" };
```

```text
policy compares an inert literal: rule @id("no_env_files") compares context.input.path with "secret.env", and a path is spelled from the root as /… or from the operator home as ~/…; write "/…" or "~/…", or compare with like "*/secret.env" to match it in any directory
```

The operator’s home is recognised under each name it has: as written in `box.toml`, with its symlinks resolved, and, on macOS only, through the `/System/Volumes/Data` prefix that names the same files. On other platforms that prefix is an ordinary directory beside the home, so a literal under it is not the home, and a path reached through it is reported by its full spelling, never as `~/…`. On macOS, a path reached through the prefix is reported as `~/…` as well, so the rule the refusal asks for is the rule that fires. A literal such as `"/System/Volumes/Data/Users/dev/.ssh/*"` is refused with `write "~/.ssh/*"`, as `"/Users/dev/.ssh/*"` is. A path beside the home, or elsewhere on the data volume, loads.

The check reads the literal wherever a rule compares it with the attribute: in `==`, `like`, or a set’s `.contains`, `.containsAny`, or `.containsAll`, and around a record or a set that holds both sides, as in `[context.input.path] == ["/Users/dev/project/notes.md"]`. A rule that reads a path, program, or host attribute in a shape the check cannot read, such as comparing it with another attribute, does not load:

```text
policy uses an unsupported clause: rule @id("project_read") reads context.input.path in a condition whose spelling cannot be judged, so a literal no decision can equal would load unnoticed; compare it with a string literal using ==, !=, or like, or a set of literals using .contains, .containsAny, or .containsAll
```

A pattern that starts with `/` and can match the home or a path under it, such as `"/*"` or `"/Users/*"`, holds only for the absolute spelling of that path, which a decision never reports for the operator’s home. The rule still matches paths outside the home, so it loads, whether it permits or forbids, and Box warns that it may leave the home out. A `forbid` over `"/Users/*"` still blocks other users’ homes, and a `permit` over `"/*"` still leaves the operator’s home denied. To cover the home as well, compare with the home-relative form of the pattern, which also clears the warning: `~` followed by the rest of the pattern after the home, so `like "~/project/*"` for `like "/Users/*/project/*"` and `like "~/.ssh/*"` for `like "/*/.ssh/*"`. A `*` also matches across `/`, so each of those patterns reaches a directory one level further down too, and the warning lists `like "~/*/project/*"` and `like "~/*/.ssh/*"` beside the first form. The warning names every form, so following it keeps the scope you chose. When the pattern reaches the whole home, as `"/*"` and `"/Users/*"` do, compare with `"~"` and `like "~/*"` instead. Don’t start the pattern with a wildcard to silence it: that widens a `permit` to the home.

The warning clears only when the rule reaches what the pattern reaches under the home:

-   `like "~*"`, or `like "~/*"` together with `== "~"`.
-   Every home-relative form the warning lists: `~` followed by the rest of the pattern after the home, such as `like "~/.ssh/*"` and `like "~/*/.ssh/*"` beside `like "/*/.ssh/*"`, or `like "~/*.pem"` beside `like "/*.pem"`, where the wildcard reaches past the end of the home. A rule that carries only some of the forms keeps the warning.
-   An `unless` clause that leaves the home out, `unless { context.input.path like "~/*" }`.

A comparison with only part of what the pattern reaches, such as `like "~/project/*"` beside `like "/*/.ssh/*"`, `like "~/.ssh/*"` without `like "~/*/.ssh/*"`, or `== "~"` on its own, leaves the gap open and the warning stays.

A `permit` over `"/*"` warns because it leaves the home denied. If that is what you mean, say so and silence the warning:

```text
permit (principal, action == Box::Action::"fs:read", resource)
when { context.input.path like "/*" }
unless { context.input.path == "~" || context.input.path like "~/*" };
```

The warning stays for both effects: a `forbid` that leaves the home out is the more dangerous case, and the `unless` form is the one way to say the omission is deliberate.

```text
policy: warning[P0104]: rule @id("deny_homes") compares context.input.path with the pattern "/Users/*", which can match the operator home only in its absolute spelling; a path under the operator home is spelled ~/…, so the pattern may leave the home out. To cover the home, also compare with "~" and like "~/*" in the same rule
```

```text
policy: warning[P0104]: rule @id("project_read") compares context.input.path with the pattern "/Users/*/project/*", which can match the operator home only in its absolute spelling; a path under the operator home is spelled ~/…, so the pattern may leave the home out. To cover what the pattern reaches under the home, also compare with like "~/*/project/*" and like "~/project/*" in the same rule
```

A pattern that can end at the home in more than one place lists one form for each, and the rule needs all of them. A wildcard that runs past the end of the home gives `~/*` and what follows it, so `like "/*.pem"` lists `like "~/*.pem"` and not the whole home. Patterns are judged against the home as stated and as canonical. On macOS the `/System/Volumes/Data` firmlink is not one of them, so a rule about `/System/*` does not warn; a literal that spells the firmlink form is refused on its own.

A pattern that cannot match the home, such as `"/etc/*"`, loads.

A host reaches policy in lowercase and without a trailing dot:

```text
@id("block_host")
forbid (principal, action == Box::Action::"net:connect", resource)
when { context.input.host == "API.Example.com" };
```

```text
policy compares an inert literal: rule @id("block_host") compares context.input.host with "API.Example.com", and a host is spelled in lowercase and without a trailing dot; write "api.example.com"
```

Two other host spellings each get their own refusal:

-   **A host that carries a port**, such as `api.example.com:443`. Write the name alone, and compare `context.input.port` for the port.
-   **An internationalized domain**, such as `bücher.example`. The gateway sees the punycode form, so write `xn--bcher-kva.example`.

An MCP resource URI reaches policy in its [normalized form](https://github.com/strands-agents/box/blob/b725ecbfbfd7b30e33ccb0ce14dd37c85f40a351/docs/design/mcp.md#policy-levels), so an `mcp:call` rule spells its `uri` literal that way:

```text
@id("no_secret")
forbid (principal, action == Box::Action::"mcp:call", resource)
when { context.input has uri && context.input.uri == "file:/data/secret.txt" };
```

```text
policy compares an inert literal: rule @id("no_secret") compares context.input.uri with "file:/data/secret.txt", and a decision reads a resource uri in its canonical spelling; write "file:///data/secret.txt"
```

A URI that Box refuses to read, such as a `file:` URI with a query, is refused as a literal too. A `like` pattern is judged by its text before the first `*`, up to the last `/`: `"file:/data/*"` is refused, and the refusal names `"file:///data/*"`. A pattern that names its scheme before the first `*` and holds a space, a control character, or a backslash anywhere is refused too, because Box reads no such URI; write a space as `%20`. Nothing else after the first `*` is judged.

The normalized spelling makes the rule match, but an exact `file:///…` literal names one host spelling. A `forbid` on a `file:` resource needs the pattern form in [the MCP design page](https://github.com/strands-agents/box/blob/b725ecbfbfd7b30e33ccb0ce14dd37c85f40a351/docs/design/mcp.md#policy-levels), `like "file://*/data/secret.txt"`, to cover a server that ignores the host.

A pinned address reaches policy as two fields, one per address family. `ip4` holds the IPv4 address, as a dotted quad. `ip6` holds the IPv6 address, compressed and in lowercase. Each needs its own `has` guard, so a rule that covers both families gives each one its own clause:

```text
@id("metadata_addresses")
forbid (principal, action == Box::Action::"net:connect", resource)
when {
  (context.input has ip4 && (
    context.input.ip4 like "169.254.*" ||
    context.input.ip4 == "168.63.129.16" ||
    context.input.ip4 == "100.100.100.200")) ||
  (context.input has ip6 && (
    context.input.ip6 == "fd00:ec2::254" ||
    context.input.ip6 like "fe8*" || context.input.ip6 like "fe9*" ||
    context.input.ip6 like "fea*" || context.input.ip6 like "feb*"))
};
```

That is longer than one clause over both families would be. What you get for it is that you can tell from the rule which addresses it will match.

#### Which field matches what

**`ip4` matches an IPv4 address however it arrives, when Box recognises the wrapping.** A destination that reaches the box as an IPv6 encoding of an IPv4 address carries the IPv4 address on `ip4` as well. So one `ip4 like "169.254.*"` covers the dotted quad and every encoding in the table below, and you need no clause per encoding.

**`ip6` matches the wire form**: the address the gateway dials. A destination that arrives wrapped carries both fields, so `ip6 like "64:ff9b::*"` refuses every address routed through the well-known NAT64 translator, whatever IPv4 address each one carries. Use `ip6` when the route is what you care about and `ip4` when the endpoint is.

**A dual-stack destination needs a clause per family.** A host that resolves to both an IPv4 and an IPv6 address raises one `net:connect` per pinned address, and each carries only the fields its own address has. A rule that names `ip4` alone leaves the IPv6 address to whatever else the policy says.

**An IPv4 destination carries no `ip6`.** Box never computes an IPv6 form for one, because a single IPv4 address has many IPv6 encodings and none of them is the address that was dialled.

| The destination arrives as | `ip4` | `ip6` |
| --- | --- | --- |
| `169.254.169.254` | `169.254.169.254` | absent |
| `::ffff:169.254.169.254` (IPv4-mapped) | `169.254.169.254` | `::ffff:169.254.169.254` |
| `::169.254.169.254` (IPv4-compatible) | `169.254.169.254` | `::a9fe:a9fe` |
| `2002:a9fe:a9fe::` (6to4) | `169.254.169.254` | `2002:a9fe:a9fe::` |
| `2001::5601:5601` (Teredo) | `169.254.169.254` | `2001::5601:5601` |
| `64:ff9b::a9fe:a9fe` (NAT64, well-known prefix) | `169.254.169.254` | `64:ff9b::a9fe:a9fe` |
| `::ffff:0:a9fe:a9fe` (IPv4-translated) | `169.254.169.254` | `::ffff:0:a9fe:a9fe` |
| `64:ff9b:1::a9fe:a9fe` (NAT64, local use) | **absent** | `64:ff9b:1::a9fe:a9fe` |
| an address on a network’s own NAT64 prefix | **absent** | the address as dialled |
| `fd00:ec2::254` | absent | `fd00:ec2::254` |

**Where `ip4` is absent, an `ip4` rule does not fire.** The last two rows are the ones to watch. RFC 6052 lets a network choose its own NAT64 prefix and RFC 7050 exists so a host can discover it; Box takes no such prefix as configuration, so it cannot tell such an address from any other IPv6 address. On a network like that, pin the destination with `ip6` or with `host`, not with `ip4`.

#### Address spellings that refuse to load

Each field is held to its own spelling at load, and the refusal names the form to write.

-   **An IPv6 literal on `ip4`, or an IPv4 literal on `ip6`.** The refusal names the other field.
-   **An IPv6 address that is not compressed and lowercase**, such as `64:FF9B::A9FE:A9FE`. Write `64:ff9b::a9fe:a9fe`. An IPv4-mapped form keeps its dotted quad, so `::ffff:a9fe:a9fe` is written `::ffff:169.254.169.254`.
-   **An address that carries a port**, such as `169.254.169.254:80` or `[2001:db8::1]:443`. Write the address alone, and compare `context.input.port` for the port.
-   **An address in brackets**, such as `[2001:db8::1]`. Write it without them.
-   **Anything that is no IP address**, such as `metadata.example` or `169.254.169.254/32`. These fields hold the address the gateway pinned; compare `context.input.host` to pin a name.

A `like` pattern that holds a wildcard is not held to a whole address, because the addresses a wildcard admits cannot be listed. So `context.input.ip4 like "169.254.*"` loads as written, and so does `context.input.ip6 like "64:ff9b::*"`. A wildcard pattern reaches whatever its own field holds: `ip6 like "fe8*"` reaches an `fe80::` link-local address, and `ip6 like "64:ff9b::*"` reaches every address on the well-known translator prefix and also an address outside it whose spelling starts the same way, such as `64:ff9b::1:a9fe:a9fe`.

Each piece of the pattern between the wildcards is still held to the characters its field holds. `ip4` holds digits and `.`, and `ip6` holds digits, `a` to `f`, `:`, and `.`. So two more mistakes refuse to load:

-   **A pattern with an uppercase letter**, such as `ip6 like "64:FF9B::*"`. `like` is case-sensitive and `ip6` is always lowercase, so that `forbid` could never fire. Write `64:ff9b::*`.
-   **A pattern of the other family**, such as `ip4 like "fd00:ec2:*"`. The refusal names `ip6`.
-   **An `ip6` pattern with a dotted quad anywhere but in `::ffff:` and the quad**, such as `ip6 like "64:ff9b::169.254.*"`, `ip6 like "::169.254.*"`, or `ip6 like "::ffff:0:169.254.*"`. The IPv4-mapped form is the one wire form written with a dotted quad, and it is exactly `::ffff:` and the quad. So each of those could never fire. RFC 6052 writes a NAT64 address that way and RFC 6145 writes a translated one as `::ffff:0:` and a quad, which is why this mistake is easy to reach for. Write the hexadecimal groups, as `64:ff9b::a9fe:*`, or compare `ip4` to name the address it carries. A pattern whose wildcard could cover the rest of `::ffff:` is not refused, such as `ip6 like "::*169.254.*"`, because what that wildcard admits cannot be listed.

What this does not catch is a wildcard pattern whose pieces are all plausible but whose prefix no address takes, such as `ip6 like "::ffff:a9fe:*"`. A mapped address is written with a dotted quad, so that pattern misses the mapped addresses it looks aimed at. But `::ffff:a9fe:a9fe:0` is a real address it does match, so the load cannot prove it inert. Check an `ip6` pattern against the table above.

A `when temporal` clause is not judged either. History keeps the spelling each event was recorded with, so a temporal clause can still need an older one. Earlier shell events can carry an absolute `cwd` below the operator’s home. A predicate on `~/project` does not match those events, and Box does not translate their stored values.

An absolute `cwd` predicate below the operator home can match older events but misses new `shell:exec` and `shell:spawn` events. A `forbid` that depends on those matches can stop denying commands. The loader accepts these temporal predicates without a warning.

Editing a history rule starts it with empty state, including edits that match both spellings. Plan how to preserve active budgets before upgrading a box with these predicates.

**A box can hold address events that this vocabulary cannot read.** An event recorded by an earlier build carries one address field, and a predicate on `ip4` or `ip6` does not match it. There is no rewind, so a counting rule that spans such a build starts its count again.

Two spellings load with a warning. The first compares `program` with a path. `program` holds the name the first word resolved to; a binary of the surrounding OS is a `shell:spawn`, and its resolved path is in `program_path`:

```text
@id("no_bin_rm")
forbid (principal, action == Box::Action::"shell:exec", resource)
when { context.input.program == "/bin/rm" };
```

```text
rule @id("no_bin_rm") compares context.input.program with "/bin/rm", which matches only a first word spelled that way; compare context.input.program_path to match the resolved binary
```

A pattern that names the operator’s home after a wildcard may match nothing:

```text
@id("later_home")
permit (principal, action == Box::Action::"fs:read", resource)
when { context.input.path like "*/Users/dev/project/*" };
```

```text
rule @id("later_home") compares context.input.path with the pattern "*/Users/dev/project/*", which names the operator home after a wildcard; a path under the operator home is spelled ~/…, so the pattern may match nothing
```

### A rule that checks `context.input` for two kinds of action

The same field name can mean different things on different actions. On `fs:read`, `path` is a file. On `http:request`, `path` is the path part of a URL. So a rule that checks `context.input` covers one kind of action, and the error calls that kind a family. This rule checks `path` for a file read and for an HTTP request, and it refuses to load:

```text
@id("no_secrets")
forbid (principal, action in [Box::Action::"fs:read", Box::Action::"http:request"], resource)
when { context.input.path like "*/secrets.env" };
```

```text
policy reads the input without one action family: rule @id("no_secrets") reads context.input.path under actions of more than one family, and an input attribute means what the action makes it mean; write one rule for each family: [Box::Action::"fs:read"] and [Box::Action::"http:request"]
```

To fix it, write one rule for each family:

```text
@id("no_secrets_file")
forbid (principal, action == Box::Action::"fs:read", resource)
when { context.input.path like "*/secrets.env" };

@id("no_secrets_url")
forbid (principal, action == Box::Action::"http:request", resource)
when { context.input.path like "*/secrets.env" };
```

Actions are in the same family when their names start the same way before the `:`. So `fs:read`, `fs:write`, and `fs:delete` can share one rule, and `net:connect` and `http:request` can’t. Each MCP tool action is a family of its own.

### A rule that lists a built-in action beside an MCP tool’s action

An action list can’t name a built-in action, such as `fs:read`, beside an MCP tool’s action, or the actions of two servers. Box can’t check the list until the server reports its tools, and it never checks a list of mixed kinds at all. So the rule would never take effect, and the built-in action would go unenforced. This rule refuses to load:

```text
@id("both_doors")
forbid (principal, action in [Box::Action::"fs:read", filesrv::Action::"read_file"], resource);
```

```text
policy lists actions of more than one namespace: rule @id("both_doors") lists [Box::Action::"fs:read"] beside [filesrv::Action::"read_file"], and an action list of more than one namespace never takes effect; write one rule for each namespace
```

To fix it, write one rule for each:

```text
@id("both_doors_file")
forbid (principal, action == Box::Action::"fs:read", resource);

@id("both_doors_tool")
forbid (principal, action == filesrv::Action::"read_file", resource);
```

A rule that checks `context.input` and names no action gets the same error. Name the action the rule is for in its scope, as `action == Box::Action::"fs:read"`. A test such as `action == Box::Action::"fs:read"` inside `when` doesn’t count, so this rule still gets the error:

```text
forbid(principal, action, resource)
when { action == Box::Action::"fs:read" && context.input.path like "*/secrets.env" };
```

### One `@id` on two rules

The duplicate check covers each rule that carries an `@id`:

```text
@id("project_read")
permit (principal, action == Box::Action::"fs:read", resource)
when { context.input.path like "~/project/*" };
@id("project_read")
permit (principal, action == Box::Action::"fs:write", resource)
when { context.input.path like "~/project/*" };
```

```text
policy gives one @id to more than one rule: @id("project_read") is on rules 1, 2; a denial and a telemetry record name a rule by its @id, so give each rule its own @id
```

### An annotation the box does not know

The box reads `@id` and `@description` and no other annotation. A denial message written under another name would never reach the agent, so the load refuses the rule and names the annotation to write:

```text
@id("no_new_dependencies")
@reason("New dependencies need review by the team.")
forbid (principal, action == Box::Action::"fs:write", resource)
when { context.input.path == "~/project/package.json" };
```

```text
policy uses an unknown annotation: rule @id("no_new_dependencies") (rule 1) carries the unknown annotation `@reason` (did you mean `@description`?); Box reads only `@id` and `@description`; keep any other note as a `//` comment
```

The refusal suggests `@id` for `id` written in another case, such as `@ID`, and `@description` for every other name. A note that is not the denial message, such as `@owner("team-a")` or a bare `@reviewed`, belongs in a `//` comment: renamed to `@description` on a `forbid`, it becomes the text the agent reads on a denial.

### An annotation written twice on one rule

A rule carries one `@id` and one `@description`. A rule that writes either twice could keep only one of the two values, and the author would not learn which, so the load refuses the rule and lists both values:

```text
@id("no_secrets")
@description("Secrets stay unread.")
@description("Ask the team before you read a secret.")
forbid (principal, action == Box::Action::"fs:read", resource);
```

```text
policy repeats an annotation on one rule: rule @id("no_secrets") (rule 1) carries `@description` 2 times ("Secrets stay unread.", "Ask the team before you read a secret."); a rule carries `@id` and `@description` at most once each, so keep one
```

A rule with two `@id` values is named by its position alone, such as `rule 2`, because neither value is its name.

### A rule that names only the reserved action

`fs:other` loads beside an action that some operation raises, as `action in [Box::Action::"fs:read", Box::Action::"fs:other"]`:

```text
@id("other_only")
permit (principal, action == Box::Action::"fs:other", resource);
```

```text
policy names only a reserved action: rule @id("other_only") (rule 1) names only the reserved action "fs:other"; no operation raises it, so the rule cannot match; name fs:read, fs:write, fs:delete, or fs:move, alone or beside fs:other
```

### A cap written as a permit

A permit cannot narrow another permit. Write a cap as a `forbid`, as in [a budget over time](#a-budget-over-time) and [a rate limit on one host](#a-rate-limit-on-one-host). A cap written as a `permit` with a `when temporal` clause has one of three outcomes, decided by the other permits for the same action.

**Refused**, when another permit for the action has no condition. The refusal names both rules, and the box does not start:

```text
@id("writes")
permit (principal, action == Box::Action::"fs:write", resource);

@id("write_budget")
permit (principal, action == Box::Action::"fs:write", resource)
when temporal { … };
```

```text
policy writes a cap as a permit: rule @id("write_budget") (rule 2) carries a temporal clause beside rule @id("writes") (rule 1), which permits the same action with no condition; a permit cannot narrow another permit, so write the cap as a forbid
```

**Warned**, when the other permit has a `when` condition. The box starts, and prints this at startup:

```text
policy: warning[P0103]: rule @id("write_budget") (rule 2) carries a temporal clause beside rule @id("project_writes") (rule 1), which also permits that action; the budget is inert for every request the other rule admits, so write a cap as a forbid
```

**Loads**, with no warning, when the temporal `permit` is the only permit for its action, or when every other permit for the action is temporal too. Alone, it admits the action whenever its clause holds.

The check reads only whether the other permit has a condition. Whether two conditions overlap is outside it, and [Policy limitations](/docs/user-guide/box/security/index.md#policy-limitations) states what this means for a cap.

### A rule that loads and never matches

The box refuses what it can prove inert. Two shapes load and decide nothing:

-   `context.input.operation == Box::FsWriteOperation::"write_content"` on `fs:read`. Each action has its own set of operation values, and a value from another action’s set never matches.
-   `context has output && context.output.status == 200` outside `when temporal`. A decision carries no `output`; only a `::response` event does.

### A reused box whose history and record disagree

A box keeps its decision history in `<box_dir>/private/dogwood.redb`. The box record, a file under `<box_dir>/private` that says whether this box has run, must agree with the history file. The run refuses when the record says the box has run but the history is missing or empty, and when the record says it has not run but the history holds events:

```text
strands-box: error[B0105]: policy staging failed: the box record is committed, but the history /Users/dev/.box/<name>/private/dogwood.redb is absent. Wipe the box directory to start again.
```

A first run that is killed right after Box stores the record, before it opens the history, leaves the box in this state too.

The text varies: the record `is committed` or `is not committed`, and the history `is absent`, `is empty`, or `holds <n> bytes`. The run also refuses when the engine cannot read the history file, with `policy staging failed:` and the engine’s own reason, and the file is left as found. Remove the box directory to start again, as [getting started](/docs/user-guide/box/core/quickstart/index.md#clean-up) describes.

The run also refuses history stamped more than five minutes ahead of the system clock. This happens when the clock moved back after the box last ran, or when someone edited the history file:

```text
strands-box: error[B0103]: policy staging failed: policy staging history failure: durable timestamp <t> is <n> ns ahead of the current clock <now>, exceeding the maximum allowed future skew of 300000000000 ns; refusing the operation rather than issuing future-dated timestamps
```

If the clock moves back more than five minutes during a run, the box denies each request and prints `policy: warning[P0202]: durable timestamp ...; denying` on stderr. Requests are decided again once the clock is within five minutes of the newest history timestamp. If an action finished while the clock was that far back, the box keeps its record and prints `policy: warning[P0202]: an earlier outcome is not recorded yet: ...; denying` for each request until the record is saved. Once the clock is within five minutes again, the box retries it when another request or completed outcome arrives, or when the run shuts down. Requests are decided normally after the record is saved. If the run ends while the clock is still more than five minutes behind, or the process is killed, that action doesn’t count toward any limit after a restart. A time-zone change does not move this clock.

The background history timer also retries the kept record after the clock recovers. Box continues to run while it waits for the clock. Each timer call still persists events the engine already accepted while it waits to record the completed action. Storage failures still stop the run. Shutdown reports an error if a completed action remains unrecorded after its final attempt.

Correct the system clock, or remove the box directory to start again, as [getting started](/docs/user-guide/box/core/quickstart/index.md#clean-up) describes.

## See also

-   [Write a policy and read what it decided](/docs/user-guide/box/guides/write-a-policy/index.md): a first policy, a denial, and the decision log.
-   [The action vocabulary](/docs/user-guide/box/reference/policy-actions/index.md): every action, its fields, and which part of the box raises it.
-   [Security](/docs/user-guide/box/security/index.md): what `box.toml` governs, what `policy.dw` governs, and what a policy cannot do today.
-   [Policy in the design guide](https://github.com/strands-agents/box/blob/b725ecbfbfd7b30e33ccb0ce14dd37c85f40a351/docs/design/policy.md): how one engine per box decides, and why.