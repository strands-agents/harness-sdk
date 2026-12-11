A tool grammar describes one program, such as `git`, as a set of actions and effects. With a grammar in place, Box reads each command line the agent runs with that program as one action, such as `Tool::git::Action::"push"`, and your policy decides that action. You write one rule against the action and its effects, and the rule covers every spelling the grammar reads.

Without a grammar, a rule about `git` reads the raw words of a `shell:spawn` request, such as `context.input.arg1 == "push"`. The same force push can be written as `git push -f`, `git push --force-with-lease`, or `git push origin +main`, and a rule over raw words must list each spelling. A grammar lists the spellings once, as data. Each of them becomes the action `push` with the effect `force_push`, and one rule refuses all of them.

This page adds a grammar for `git`, writes rules against it, and then states what a grammar governs and what it doesn’t. For every key and every startup refusal, see [`[tool.<name>.grammar]`](/docs/user-guide/box/reference/configuration/index.md#toolnamegrammar) in the configuration reference.

Tool grammars are experimental. They load only when `box.toml` sets `[experimental-features] tool-grammars = true`.

## Before you start

-   A box with a working policy for Strands Shell commands, and a `[tool.git]` table that runs, as in [Write policy for shell commands](/docs/user-guide/box/guides/write-shell-policy/index.md). This page adds rules to that policy.

## Step 1. Turn on tool grammars

Add the switch to `box.toml`:

```toml
[experimental-features]
tool-grammars = true
```

Without it, `run` refuses any `grammar` table and starts nothing.

## Step 2. Add a grammar to the tool

A grammar is a `grammar` table inside the `[tool.<name>]` table for the program. This one reads `git push` and `git status`, and the `-c` and `-C` options that `git` accepts before either:

```toml
[tool.git]
command = ["git"]

[tool.git.filesystem]
read  = ["~/src/project"]
write = ["~/src/project/.git"]

[tool.git.grammar]
format  = 1
version = 1
name    = "git"
program = "git"

[tool.git.grammar.effects]
force_push      = "Replaces commits on a remote branch"
network         = "Contacts a remote repository"
override_config = "Overrides git configuration for this one command"

[tool.git.grammar.global]
options.config    = { flag = "-c", value = "required", repeated = true, adds = ["override_config"] }
options.directory = { flag = "-C", value = "required" }

[tool.git.grammar.shell.push]
usage = "git [global options] push [options] [<remote> [<refspec>...]]"
adds  = ["network"]
options.force            = { flag = ["-f", "--force"], adds = ["force_push"] }
options.force_with_lease = { flag = ["--force-with-lease"], value = "optional", adds = ["force_push"] }
options.dry_run          = { flag = ["-n", "--dry-run"], removes = ["force_push", "network"] }
operands.refspec         = { like = "+*", adds = ["force_push"] }

[tool.git.grammar.shell.status]
usage = "git [global options] status [options]"
options.short = { flag = ["-s", "--short"] }
```

The keys:

| Key | What it holds |
| --- | --- |
| `format` | The version of the grammar format. Write `1`. A grammar without it is refused. |
| `version` | The version of this grammar’s own content. Version 1 gives the namespace `Tool::git`, and version 2 gives `Tool::git::v2`. |
| `name` | The name in the policy namespace, so `name = "git"` gives `Tool::git::Action::"push"`. |
| `program` | The program name the grammar reads, which is the name the agent types. When it isn’t the last part of `command[0]` in its own `[tool]`, `program` on `PATH` must reach the same file as `command[0]`. |
| `effects` | Each effect a command can have, with a one-line description. |
| `global.options` | Options that come before the action’s words. Only an action whose `usage` has `[global options]` accepts them. An option with `anywhere = true` can also come between and after the words. An action can give such an option its own effects: declare an option with the same name, `flag`, `value`, and `repeated` in `shell.<action>.options`, and set `overrides = true` on it. It then takes the place of the global one for that action, wherever the line gives it. It keeps the global option’s `unmodeled` `when` entries, which match with the global option’s `case`. |
| `shell.<action>` | One action, such as `shell.push`. |
| `shell.<action>.usage` | The action’s command line. Each `<name>` is an operand, and `<name>...` takes more than one word. A command word, such as `push`, `payment_intents`, `emptyTrash`, or `+send`, holds ASCII letters, digits, `-`, and `_`, starts with a letter or a digit, has a lowercase letter if it has any letter, and can have one `+` in front. An all-uppercase word such as `FILE` is refused, because help text spells an operand that way: write it as `<file>`. It matches only that exact spelling, so `emptytrash` doesn’t match `emptyTrash`. A `usage` or an alias whose first command word starts with `+` is refused when any `usage` in the grammar has `[+<toolchain>]`, a selector such as cargo’s `+stable`, because the parser reads that word as the selector. `[+<name>]` directly after the program reads a word such as `+beta`, as in `cargo +beta build`, into the field `name` without its `+`. A usage with no command word, such as `vercel [global options] [options] [<path>]`, is the action for the program alone, and a grammar has at most one. That action takes every global option among its own options. Its first operand must read as a path: it starts with `.` or holds a `/`. Any other first operand makes the line `unmodeled`, so a typo or a subcommand the grammar doesn’t model never reads as this action. Write `vercel ./site`, not `vercel site`. |
| `shell.<action>.adds` | The effects that every spelling of the action has. |
| `shell.<action>.options` | The options the action accepts, each with its `flag` spellings. An option with no `value` is a flag. |
| `shell.<action>.operands` | Effects for an operand that `usage` names, and for its `[+<name>]` word. `like` is a pattern: `like = "+*"` matches a refspec that starts with `+`. A pattern for a `[+<name>]` word leaves out the `+`, so `like = "nightly*"` matches `+nightly-2026-01-01`, and a pattern that starts with `+` is refused. |
| `shell.<action>.options_first` | When `true`, options stop at the first operand, so every word after it is an operand, even one that starts with `-`. Use it for a command such as `git config <name> <value>`, where `git config user.name --global` sets the value `--global`. The usage can’t have a `--`, and the action can’t take `[global options]` that hold an `anywhere` option, or any global option when its usage has no command word. |

An option or an operand adds effects with `adds`, and takes them away with `removes`. [A pattern decides when an effect applies](#a-pattern-decides-when-an-effect-applies) lists the pattern keys.

An option’s `value` says which words it takes. Pick the one that matches how the program’s own parser reads the option, because a line the two read differently can have the wrong effects:

| `value` | What the option takes | Its field |
| --- | --- | --- |
| absent | Nothing. `--x=v` is `unmodeled`. | Bool |
| `"boolean"` | Nothing, or `true` or `false`: in the next word, or attached as `--x=false`. | Bool |
| `"required"` | The next word, whatever it is, or an attached `--x=v` or `-xv`. | String |
| `"optional"` | Only an attached `--x=v` or `-xv`. Otherwise its value is `""`. | String |
| `"optional-next"` | An attached value, or the next word unless that word looks like an option, such as `-x`, `--x`, or `--`. Otherwise `""`. | String |
| `"many"` | Each next word up to one that looks like an option, and at least one. | Set of String |

A `repeated` option records a Set of String.

Use `"boolean"` for a flag that also takes a following `true` or `false`, as npm and the Supabase CLI read their flags. `npm publish --dry-run false` publishes, so with `"boolean"` its `dry_run` field is `false`, and the flag’s `adds` and `removes` don’t apply. A following word that another parser reads as a boolean, such as `yes`, `no`, `on`, `off`, `y`, `n`, `t`, `f`, `1`, `0`, or `False`, makes the line `unmodeled`, and so does a flag given as both true and false. A flag that never takes a following word, as with Go programs that use pflag, has no `value`, so `--x=false` is `unmodeled`.

Use `"optional-next"` for an option whose value is optional and that takes the next word when it isn’t an option, as clap, commander, and argparse `nargs="?"` read them. `cargo install --bin --root /r foo` then gives `--bin` the value `""`, and `--root` its value `/r`.

A `when` entry with `unmodeled = true` makes the whole command line `unmodeled` when a value is like its patterns. Use it where the program reads a word another way than the grammar does. npm reads `npm publish --dry-run false` as a real publish, because `false` is the value of `--dry-run`, and the grammar reads `false` as the package. This entry makes that line `unmodeled`, so the default-deny decides it and no rule has to forbid it:

```toml
operands.package_spec = { when = [{ like = ["true", "false"], unmodeled = true }] }
```

The entry applies before any `removes`, so a dry-run flag elsewhere on the line doesn’t keep it modeled. An entry with `unmodeled = true` needs a `like` or `not_like` pattern, and can’t also have `adds` or `removes`.

A command line that matches no `usage` is the action `unmodeled`. So is one with an option that its action doesn’t declare, and one with a value that an `unmodeled` `when` entry matches. [A command the grammar can’t read](#a-command-the-grammar-cant-read-is-unmodeled) says how policy decides it.

`name` and `program` are separate. `program` is what the agent types, and it decides which `[tool]` tables the grammar covers. `name` is what your rules spell. Two grammars can’t share a `name`, and two grammars can’t share a `program`.

## Step 3. Write the rules

Add these rules to `policy.dw`:

```text
@id("git")
permit (principal, action in Tool::git::Action::"*", resource);

@id("no_force_push")
@description("Force pushes are not allowed.")
forbid (principal, action == Tool::git::Action::"push", resource)
when { context.input.effects.contains(Tool::git::Effect::"force_push") };
```

`Tool::git::Action::"*"` is the group of every action the grammar declares, so the permit allows `git push` and `git status`. The forbid refuses every push that has the `force_push` effect, including `git -C ~/src/project push -f`. The command exits with status `126`:

```text
strands-shell: effect denied: policy denied this operation on '/usr/bin/git' [policy: no_force_push]: Force pushes are not allowed.
```

`git push --dry-run -f` doesn’t have the effect, because `--dry-run` removes it, so the forbid doesn’t refuse it.

A rule reads the command through `context.input`: the effects, one field for each option and operand, such as `force`, and the fields that every grammar action has, such as `cwd`. [Tool grammar actions](/docs/user-guide/box/reference/policy-actions/index.md#tool-grammar-actions) lists each field and its type.

## Step 4. Start the box

Start the box as you do now, for example:

```sh
./box-core/box run --config my-box/box.toml
```

`run` prints one line for each `[tool]` and each stdio `[mcp.<name>]` whose program a grammar decides:

```text
strands-box: note[B0208]: [tool.git]: a spawn of `git` is decided by its tool grammar, and no `shell:spawn` rule applies to it
```

Read these lines when you add a grammar to a box you already run. Every `shell:spawn` rule about that program stops applying to it, as [A grammar action replaces `shell:spawn`](#a-grammar-action-replaces-shellspawn) explains.

## Step 5. Allow a push only after the tests pass

A rule can permit `git push` only after a `cargo test` exited `0`. Add a cargo grammar beside the git grammar:

```toml
[tool.cargo]
command = ["cargo"]

[tool.cargo.filesystem]
read  = ["~/src/project", "~/.cargo", "~/.rustup"]
write = ["~/src/project/target"]

[tool.cargo.grammar]
format  = 1
version = 1
name    = "cargo"
program = "cargo"

[tool.cargo.grammar.shell.test]
usage = "cargo test"
```

With rustup, `~/.cargo/bin/cargo` is a link to `rustup`, and so are `rustc` and `cargo-clippy`. The cargo grammar decides only the name `cargo`. A spawn of `rustc` or `cargo-clippy` is still a `shell:spawn`.

Then add the rules. Replace `/home/alice/src/project` with the absolute path of your project:

```text
@id("cargo")
permit (principal, action in Tool::cargo::Action::"*", resource);

@id("push_after_project_tests")
@description("Run the project's tests before you push.")
forbid (principal, action == Tool::git::Action::"push", resource)
unless temporal {
  formerly within 1h Tool::cargo::Action::"test"::response{ input.cwd: "/home/alice/src/project", output.status: 0 }
};
```

The `input.cwd` condition is required. A `Tool::cargo::Action::"test"::response` records only that a command the grammar read as `cargo test` exited `0`, in a working directory and with arguments the agent chose. Without `input.cwd`, a passing `cargo test` in a scratch crate would allow the push.

The rule proves that a command read as `cargo test` exited `0` in that directory, not that the project’s tests ran. If the agent can write the project, it can change what `cargo test` does, for example with a `runner` in `.cargo/config.toml` or an `#[ignore]` on every test. Then treat the rule as a guard against mistakes, not as an enforcement boundary.

Pin the arguments through the grammar. `args` is a set, and a temporal predicate can’t compare a field to a set, so `input.args: ["test"]` is refused at startup. Here the `test` action’s `usage` is `cargo test` and nothing more. A command such as `cargo test --manifest-path ~/scratch/Cargo.toml` has an option the action doesn’t declare, so it reads as `unmodeled` and records no `test` response. Add an option to the `test` action only when the option can’t point the tests at another crate.

Persisted history survives a box restart. A recorded passing test still allows a push within the hour after restart if that outcome was saved. A process crash before a completed flush can lose the outcome; see [history persistence and process crashes](/docs/user-guide/box/reference/policy/index.md#history-persistence-and-process-crashes).

A temporal predicate names one action, and never a group. A predicate such as `Tool::git::Action::"*"::response{}` is refused at startup, because history records each action and never the group. Name the action, such as `Tool::cargo::Action::"test"`. A rule whose scope is the group, such as `forbid (principal, action in Tool::git::Action::"*", resource)`, can still have a temporal predicate over one action.

## How a grammar decides a command

A grammar binds a program: it decides each spawn of the file its `[tool]` runs, under the grammar’s `program`, the name the agent types.

### A grammar action replaces `shell:spawn`

Once a grammar binds `git`, Box decides each spawn of `git` as the grammar action alone, and not as `shell:spawn`. A `shell:spawn` permit no longer admits `git`, and a `shell:spawn` forbid no longer refuses it. Move each `git` rule you had on `shell:spawn` to the grammar’s actions. A `when temporal` rule that reads `shell:spawn` history also stops seeing `git`, because each spawn of it enters history as its grammar action.

### A command the grammar can’t read is `unmodeled`

When no `usage` matches a command, such as `git frobnicate`, or a command has an option the grammar doesn’t declare, such as `--delete` in `git push --delete origin main`, or a value matches an [`unmodeled` `when` entry](#step-2-add-a-grammar-to-the-tool), Box decides it as `Tool::git::Action::"unmodeled"`. `unmodeled` isn’t in the `"*"` group, so the permit over `"*"` doesn’t allow it. With no rule that names it, it’s denied:

```text
strands-shell: effect denied: policy denied this operation on '/usr/bin/git' [default-deny]: No permit policy matched this request.
```

To allow commands the grammar doesn’t model, permit `unmodeled` by name. That permit allows every spelling the grammar can’t read, so give it a `when` condition.

A forbid over `"*"` skips `unmodeled` the same way. If any rule permits `unmodeled`, a rule that denies all of `git` must name both:

```text
forbid (principal, action in [Tool::git::Action::"*", Tool::git::Action::"unmodeled"], resource);
```

### A pattern decides when an effect applies

An operand, or an option that takes a value, can carry patterns. Its `adds` and `removes` then apply only when a value matches:

| Key | What it holds |
| --- | --- |
| `like` | Patterns the value must match. `*` matches any run of characters, and `\*` matches a `*`. Without `like`, every value matches. |
| `not_like` | Exact values the value must not be. `not_like = ["localhost", "127.0.0.1", "::1"]` matches every address except those three. A `not_like` pattern can’t hold `*`, though `\*` matches a `*`. |
| `case` | `"sensitive"`, the default, or `"insensitive"`. With `"insensitive"`, every pattern of the option or operand, including the patterns in its `when` entries, matches in any letter case. Box folds only the ASCII letters `A` to `Z`. |
| `when` | A list of entries, each with its own `like`, `not_like`, `adds`, and `removes`, for values that need other effects. Each entry needs `like` or `not_like`. |

A value matches an entry when it matches one of the `like` patterns and none of the `not_like` patterns. When an option or an operand has more than one value, such as a repeated option, the entry applies when any one value matches.

kubectl reads a resource type in any letter case, and `--address` exposes a port unless it names a loopback address:

```toml
[tool.kubectl.grammar.shell.get]
usage = "kubectl get [<type>] [<name>...]"
operands.type = { like = "*secret*", case = "insensitive", adds = ["read_secrets"] }

[tool.kubectl.grammar.shell.port_forward]
usage = "kubectl port-forward [options] <target> <ports>..."
options.address = { flag = "--address", value = "required", repeated = true, not_like = ["localhost", "127.0.0.1", "::1"], adds = ["listen_address"] }
```

`kubectl get SECRETS` has `read_secrets`, and `kubectl port-forward --address 0.0.0.0 pod/web 8080` has `listen_address`.

Set `case = "insensitive"` only when the program ignores letter case for that value. Otherwise a `removes` takes an effect away, and a `not_like` keeps an effect off, for a spelling that the program reads as another value. Box folds only ASCII letters, so a program that also folds other letters, such as Go’s `strings.ToLower` turning the Kelvin sign `K` into `k`, can read a spelling that a `like` pattern doesn’t match.

An entry with `not_like` can’t have `removes`, and `run` refuses the grammar at startup. That entry matches every value except the few it names, so the agent could take an effect away with any word it chooses. To remove an effect, list the values that remove it in `like`.

A `not_like` pattern with `*` is refused at startup for the same reason. With `like = ["*namespace*"]` and `not_like = ["*gadget*"]`, the agent could type `namespaces,gadgets` and the `adds` would no longer apply, though the program still reads `namespaces`.

### A rule covers one grammar

A rule over `Tool::cargo::Action::"*"` can test `context.input.effects` for a cargo effect, and it then covers every cargo action. A rule can’t test a git action for a cargo effect, and Box refuses it at startup. Box also refuses a rule that reads `context.input` over a grammar action and a `Box::` action together. Write one rule for each grammar.

### One grammar covers every tool that runs its program

A grammar names one `program`, and it binds its own `[tool]` under that name. It also binds every other `[tool]` and every stdio `[mcp.<name>]` whose `command[0]` ends in that name. A grammar on `[tool.git]` with `program = "git"` also covers a `[tool.brew_git]` with `command = ["/opt/homebrew/bin/git"]`, and `run` prints a startup line for each. A second grammar with the same `program` is refused.

The grammar’s own `[tool]` may name the file that a link leads to. With `command = [".../npm/bin/npm-cli.js"]` and `program = "npm"`, the grammar binds that file under `npm`, the name the agent types. When the last part of `command[0]` is the `program`, as with `git`, the Shell runs that tool’s file for the bare name, whatever `PATH` finds first. When it isn’t, `run` finds `program` on its own `PATH` and starts only when that is the same file. The Shell then finds the bare name on that `PATH` too. If another `[tool]` whose file name is the `program` runs a different file, the Shell still uses `PATH` for that name, so the grammar keeps deciding it. To make the bare name run the grammar’s file whatever `PATH` finds, spell `command[0]` as a link whose name is the `program`, such as `.../v20/bin/npm`. Otherwise it refuses the grammar, so a `git` grammar can’t sit on a `[tool.gh]`. Another `[tool]` or `[mcp.<name>]` whose command names `npm-cli.js` calls the program by another name, so the npm grammar doesn’t bind it.

## Which program files a grammar binds

Links, other names, and copies are decided as follows:

-   **A link called by the bound name is that file.** A hard link or a symbolic link to the bound `git`, called as `git`, is decided by the grammar.
-   **Another name of a bound file is a `shell:spawn`.** One file can have several names. On macOS, `/usr/bin/git` is one launcher file that is also `make`, `clang`, and many other developer tools. A grammar for `git` decides only the name `git`, so a spawn of `make` is decided as `shell:spawn`. So is a link that the workload makes to the bound file under another name, such as `g`. This holds whether or not a `[tool]` declares the other name. The one exception is a name that only a stdio server declares, in the next item.
-   **A name that only a stdio server declares is for that server’s start alone.** When a stdio `[mcp.<name>]` runs a bound file under a name that no `[tool]` declares, `shell:spawn` decides the server’s start. If the agent calls the file by that name, Box refuses the spawn, and no policy can permit it, because the server’s start and the agent’s spawn would otherwise make the same `shell:spawn` request. This restriction on agent commands does not apply when no grammar binds the file. Server starts still follow the required-binding check below.
-   **A replaced file is refused.** If the file at a bound path changes while the box runs, for example after an update, its bound names stay refused until the box restarts. Box also refuses a bare name, such as `git`, when the file bound under that name is gone or replaced. The denial has `[tool-grammar]` where a rule `@id` would be, and ends with `No policy can permit it.`
-   **A local server must satisfy its required grammar binding.** When a stdio server’s configured program name matches an installed grammar, its start must use a file Box bound under that name before the workload started. A missing or unreadable server program does not prevent Box startup. When the server is requested, Box refuses its start if that binding is unavailable. A general `shell:spawn` permit cannot replace this check. The rest of Box keeps running. A later link to an already-bound file can satisfy the same file-and-name check on a retry. To use a new or previously unreadable executable, make it readable and executable by the user running Box, then restart Box.
-   **A copy at another path is a different file.** For an ordinary agent command, when no `[tool]` runs a copy of `git` at another path, Box decides that copy as `shell:spawn`. A local server whose program name requires a grammar must satisfy the binding check above.

For ordinary agent commands, a broad `shell:spawn` permit lets another name or a copy of `git` past a `Tool::git` forbid. A link such as `g` resolves to the bound file, so a permit that matches only the bound file’s `context.input.program_path` admits every other name of it. Pin each `shell:spawn` permit on both `context.input.program` and `context.input.program_path`, such as `program == "make"` with `program_path == "/usr/bin/make"`.

## What a grammar governs

A grammar decides a spawn that reaches Strands Shell. That covers a command the agent runs directly, and one the Shell runs for it through `sh -c`, `xargs`, or `$(...)`.

A grammar doesn’t decide a program that another program starts. Once Box runs `git`, `git` runs in its own sandbox, and neither the grammar nor `shell:spawn` decides the programs it starts. They stay inside `git`’s sandbox. Some examples:

-   A git hook in `.git/hooks`, an alias that starts with `!`, `core.fsmonitor`, `core.sshCommand`, and `GIT_SSH_COMMAND`.
-   `git rebase -x <command>`, which runs `<command>` after each commit.
-   `make`, `cargo`, or a script that runs `git` itself.
-   The `env` of the surrounding OS, as in `/usr/bin/env git push`, where `env` is the program the Shell spawns.

To keep these routes closed:

-   Keep `.git/hooks` and `.git/config` out of every `write` list in `[agent.filesystem]` and out of every `fs:write` permit, so the agent can’t add a hook or a command to the configuration. The `write` grant on `.git` in `[tool.git.filesystem]` is the `git` tool’s own, and it’s expected.
    
-   Treat the `override_config` effect as running a program. `git -c core.sshCommand=<program> push` runs `<program>`. Forbid `override_config` unless you need it:
    
    ```text
    @id("no_git_config_override")
    forbid (principal, action in Tool::git::Action::"*", resource)
    when { context.input.effects.contains(Tool::git::Effect::"override_config") };
    ```
    

## What a grammar can’t see

A grammar reads the command line, and nothing else. It doesn’t see:

-   **Environment variables.** A variable in the tool’s own `env`, such as `GIT_SSH_COMMAND`, changes what `git` does, and the grammar reads the same action and effects.
-   **Configuration files.** `.git/config` can set `core.sshCommand` or `core.hooksPath`, and an `[alias]` entry in `.cargo/config.toml` can make `cargo t` run another cargo command.
-   **Child processes**, as in [What a grammar governs](#what-a-grammar-governs), and **another name or a copy of the program**, as in [Which program files a grammar binds](#which-program-files-a-grammar-binds).
-   **Another spelling of a command word.** A command word matches only its exact case. If a program also accepts `EMPTYTRASH` for `emptyTrash`, that line is `unmodeled`, and a forbid on the `emptyTrash` action doesn’t apply to it.

The effects are what the command line states, not what the program does. Write rules that stay safe when a command does more than its words say.

## Startup refusals

`run` refuses invalid grammar definitions and tool configuration before the workload starts. Each message says what is wrong. Most of these refusals come before it writes any box state. The check that `program` on `PATH` reaches the tool’s file comes after `run` opens each tool’s program file. [`[tool.<name>.grammar]`](/docs/user-guide/box/reference/configuration/index.md#toolnamegrammar) lists each refusal with its message.

An unavailable server program does not stop startup. A later server-start request can be refused when its required grammar binding is unavailable, as described in [which program files a grammar binds](#which-program-files-a-grammar-binds).

## See also

-   [`[tool.<name>.grammar]`](/docs/user-guide/box/reference/configuration/index.md#toolnamegrammar): the configuration reference and every startup refusal.
-   [Tool grammar actions](/docs/user-guide/box/reference/policy-actions/index.md#tool-grammar-actions): every field a rule can read.
-   [`shell:spawn`](/docs/user-guide/box/reference/shell/index.md#shellspawn): how the Shell decides a program of the surrounding OS, and when a grammar decides it instead.
-   [What a temporal rule observes](/docs/user-guide/box/reference/policy-actions/index.md#what-a-temporal-rule-observes): the events a grammar action records.