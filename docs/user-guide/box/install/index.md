Use [Homebrew](#install-with-homebrew) or [install Box in your home directory](#install-for-your-account) with `install.sh`. On an Apple silicon Mac, you can also [install one copy for all users](#install-for-all-users-on-a-mac) with the `.pkg`. To build `box` yourself, see [Build from source](#build-from-source).

## Requirements

An Apple Silicon Mac with macOS 15 or later. On Linux, ARM64 or x86\_64, you need glibc 2.34 or later, `libgcc`, Python 3, `curl`, and GNU utilities (`coreutils`, `diffutils`, `findutils`, `tar`, `gzip`, `awk`, `sed`, and `grep`). See [How Linux differs](/docs/user-guide/box/limitations/index.md#how-linux-differs) for what is different from a Mac. The install script refuses Intel Macs, older macOS versions, and other Linux architectures.

The install script downloads releases from GitHub with `curl`. You can run it without administrator access, a GitHub account, Rust, or a checkout of the source.

Install your agent, such as Claude Code, and set up its credentials first. The installer does neither.

## Install

Install `box` with Homebrew:

```sh
brew install --cask strands-agents/tap/box
```

[Install with Homebrew](#install-with-homebrew) says what this adds and how to upgrade and uninstall.

### Install for your account

To install Box for your account without administrator access, run:

```sh
curl -fsSL https://raw.githubusercontent.com/strands-agents/box/d989775f26fddcd3e36d62eac1f2f673a8ff0369/install.sh | sh
```

Example output of the installer on a Mac:

```text
Downloading box-cli-v0.3.0-aarch64-apple-darwin.tar.gz...
Verified checksum, archive, and Apple signature
Installed box 0.3.0.
Added box to $PATH in /Users/you/.zshrc
Open a new terminal, or run: export PATH="$HOME/.local/bin:$PATH"

box run <profile>       # Start an agent in a box, from your project
box profile <command>   # Create, show, and remove profiles

Example next steps (Claude Code with Bedrock):

box profile create claude --with bedrock   # Then set its model and sign in to Bedrock
box run claude                             # Run from your project

box sends usage telemetry to telemetry.strandsagents.com
To opt out, run: box telemetry off
To learn more: https://github.com/strands-agents/box/blob/d989775f26fddcd3e36d62eac1f2f673a8ff0369/CLI_TELEMETRY.md
```

In a color terminal, a progress bar replaces the `Downloading` and `Installed` lines. On Linux, the check line is `Verified checksum and archive`, because there are no Apple checks. The telemetry lines appear only while telemetry is on, so if you’ve already [turned it off](/docs/user-guide/box/reference/cli/index.md#box-telemetry), a new install keeps that choice and leaves them out.

Open a new terminal and run `command -v box`. For a script installation, it should show `.local/bin/box` in your home directory. Check the version:

```console
$ box --version
box 0.3.0
```

The installer checks the download before it changes your installed release. If a check fails, or the new release doesn’t start, you keep the release you had.

Next, [create a Claude Code profile](/docs/user-guide/box/quickstart/index.md#2-create-a-claude-code-profile).

## What the installer adds

Each release gets its own folder in `~/.strands/box/packages`, and `current` points to the one you use. The installer links `~/.local/bin/box` to the `box` in `current`. The rest of `~/.strands/box` is in [Where Box keeps its files](/docs/user-guide/box/reference/files/index.md).

Only `box` goes in `~/.local/bin`, and an agent in a box can’t write there. If that folder isn’t on your `PATH`, the installer adds it to your shell’s startup files and prints each file it changes:

| Shell | Files |
| --- | --- |
| zsh | `~/.zshrc`, or `$ZDOTDIR/.zshrc` when `ZDOTDIR` is set |
| bash | `~/.bashrc`, and the first of `~/.bash_profile`, `~/.bash_login`, or `~/.profile` that exists (`~/.bash_profile` if none does) |
| fish | `~/.config/fish/conf.d/box.fish`, under `$XDG_CONFIG_HOME` when that is set |

The installer reads your shell from `SHELL`. If `SHELL` is unset, it uses zsh on macOS and bash on Linux.

## Upgrade or choose a version

To upgrade to the latest release, run the install command again. To install another release, run the installer again with its number in `BOX_VERSION`:

```sh
curl -fsSL https://raw.githubusercontent.com/strands-agents/box/d989775f26fddcd3e36d62eac1f2f673a8ff0369/install.sh | BOX_VERSION=0.3.1 sh
```

It switches `current` to that release, prints `Updated box 0.3.0 to 0.3.1.`, and then shows the same welcome as a first install. When you have that release already, it prints `box 0.3.1 is already installed.` and keeps your release, without the welcome. If you installed with any of the other [installer variables](#installer-variables), set them again.

Without `BOX_VERSION`, the installer takes the latest stable release. A pre-release, such as `0.3.0-preview.1` or `0.3.0-linux-preview.1`, is never the latest, so the installer picks one only when `BOX_VERSION` names it.

A release with no `box` archive for your computer stops the installer, which names the archive it couldn’t find. Releases before `0.3.0-preview.1` have no `box` archive at all.

box 0.2.2 and earlier installed into `~/.box`. The installer upgrades such an install the same way: it points `~/.local/bin/box` at the new release and leaves `~/.box` as it is. `box` no longer reads `~/.box`, so create your profiles again, and delete `~/.box` when you no longer need it.

On macOS, the installer accepts the current Box signing identity and the legacy CLI identity for older releases. Both must pass the same Apple publisher, signature, and notarization checks. You don’t need `BOX_ALLOW_UNSIGNED` to install a genuine older release.

The macOS CLI shares its code-signing identity with Box Core, the engine that runs workloads. Permissions based on that identity and certificate can apply to either program.

Old releases stay in `~/.strands/box/packages/`. Installing one you already have switches `current` back to it without touching its folder. To free the space, delete an old release’s folder, but not the one `current` points to.

## Install from a fork or an unsigned build

To install from another public repository, such as your own fork, name it in `BOX_GITHUB_REPO`. On macOS, a release that isn’t signed by the Box publisher, such as a fork’s own build, also needs `BOX_ALLOW_UNSIGNED=1`:

```sh
curl -fsSL https://raw.githubusercontent.com/strands-agents/box/d989775f26fddcd3e36d62eac1f2f673a8ff0369/install.sh |
  BOX_GITHUB_REPO=your-account/box BOX_ALLOW_UNSIGNED=1 sh
```

`BOX_ALLOW_UNSIGNED=1` skips Apple’s signature and Gatekeeper checks, and the installer says so with `Allowing unsigned release; Apple signature and Gatekeeper checks are skipped.` Use it only for a release you trust. The installer still checks the checksum, archive contents, metadata, and binary version.

## Manage PATH without the installer

```sh
curl -fsSL https://raw.githubusercontent.com/strands-agents/box/d989775f26fddcd3e36d62eac1f2f673a8ff0369/install.sh |
  BOX_NO_MODIFY_PATH=1 sh
```

This leaves your shell’s startup files alone, so put `~/.local/bin` on your `PATH` in your own setup.

## Install for all users on a Mac

On an Apple silicon Mac, use the `.pkg` to install one copy of Box for everyone on that Mac. You need administrator access to install or upgrade this copy. Each user runs `box` with their own account permissions. To install only for yourself, use [`install.sh`](#install-for-your-account).

1.  Open the [Box releases](https://github.com/strands-agents/box/releases) and choose a release that includes `box-cli-<tag>-aarch64-apple-darwin.pkg`.
2.  Download the `.pkg`, open it in macOS Installer, and authorize the installation when prompted. If you manage a fleet of Macs, you can deploy the same file through Jamf. The package carries Apple’s notarization ticket so macOS can verify it offline. Your organization’s software policy still applies.
3.  Run `/Library/Strands/Box/cli/box --version` to check the shared copy. To select it when you type `box`, put `/Library/Strands/Box/cli` first on your `PATH`. The package leaves `PATH` as it is.

To upgrade, install the next release’s `.pkg`. The `cli` link selects the new release’s files. Profiles and run records stay in each user’s home directory. To reclaim disk space, remove inactive directories under `/Library/Strands/Box/cli-versions` after users have stopped Box. Keep the directory selected by `readlink /Library/Strands/Box/cli`.

## Install with Homebrew

On macOS and Linux, install `box` from the [Strands Homebrew tap](https://github.com/strands-agents/homebrew-tap):

```sh
brew install --cask strands-agents/tap/box
```

This adds the tap, trusts the `box` cask, and puts `box` in Homebrew’s `bin` folder. For Linux, see [Linux requirements](/docs/user-guide/box/reference/linux-requirements/index.md). To install by the short name `box`, see the tap’s [Install by short name](https://github.com/strands-agents/homebrew-tap#install-by-short-name).

`box` keeps a box from changing the release folder of the `box` you run, in Homebrew’s Caskroom, but not the rest of Homebrew’s prefix. The default prefix (`/opt/homebrew`, `/usr/local`, or `/home/linuxbrew/.linuxbrew`) is outside your home, so a write rule over your home doesn’t reach it. A prefix inside your home, such as `~/.linuxbrew`, is reached by such a rule too. Either way, keep your write grants and `permit` rules out of `$(brew --prefix)` ([Keep write rules narrow](/docs/user-guide/box/policies/index.md#keep-write-rules-narrow)).

Run `command -v box` to check that your shell selects `bin/box` in the directory printed by `brew --prefix`. Then check the version:

```console
$ box --version
box 0.3.1
```

`box` sends usage telemetry. To opt out, run `box telemetry off`. [Usage telemetry](https://github.com/strands-agents/box/blob/d989775f26fddcd3e36d62eac1f2f673a8ff0369/CLI_TELEMETRY.md) says what it sends. Next, [create a Claude Code profile](/docs/user-guide/box/quickstart/index.md#2-create-a-claude-code-profile), and skip that page’s install step.

### Upgrade with Homebrew

```sh
brew update
brew upgrade --cask box
```

The cask follows Box’s stable releases and skips pre-releases. A new release reaches the tap when the tap’s bump pull request for it is merged. The installer variables, such as `BOX_VERSION`, don’t apply.

### Uninstall with Homebrew

```sh
brew uninstall --cask box
```

This removes `box` and its release files. Your profiles, packs, storage, and run records stay in `~/.strands/box`. To remove them too, delete that folder.

## Build from source

To run your own build, you need [Rust](https://rustup.rs/) and [`just`](https://github.com/casey/just) as well. Build `box` and the Box Core helpers it runs, and put them on your `PATH`:

```sh
git clone https://github.com/strands-agents/box.git
cd box
just build-cli
export PATH="$PWD/target/debug:$PATH"
```

The build uses the packs and starters in the checkout’s `resources/`. The `export` lasts only in this terminal, so add `target/debug` to your `PATH` in your shell’s startup file to keep it. [CONTRIBUTING.md](https://github.com/strands-agents/box/blob/d989775f26fddcd3e36d62eac1f2f673a8ff0369/CONTRIBUTING.md) has more on building from source.

## Uninstall

If a device management policy would reinstall the `.pkg`, exclude this Mac from that deployment first. As an administrator, remove the `/Library/Strands/Box/cli` link and the package trees in `/Library/Strands/Box/cli-versions`. Run `sudo pkgutil --forget org.strandsagents.box.cli` to remove the installation receipt. Remove the directory from your `PATH` if you added it. Users keep their profiles and run records.

For an `install.sh` installation, remove its releases and link:

```sh
rm -rf ~/.strands/box/packages
rm ~/.local/bin/box
```

That keeps your profiles, packs, storage, and run records in `~/.strands/box`. To remove those too, delete `~/.strands/box` instead. If the installer edited a zsh or bash startup file, remove the lines from `# >>> Box PATH >>>` to `# <<< Box PATH <<<`. For fish, delete `conf.d/box.fish` in your fish config folder, `~/.config/fish` or `$XDG_CONFIG_HOME/fish`.

## Installer variables

`install.sh` reads these from the environment, and refuses arguments on its command line.

| Variable | What it does |
| --- | --- |
| `BOX_VERSION` | The release to install, such as `0.3.0` or its tag `v0.3.0`. Without it, the latest stable release. |
| `BOX_GITHUB_REPO` | The public GitHub repository that supplies releases, as `owner/repo`. Without it, `strands-agents/box`. |
| `BOX_ALLOW_UNSIGNED` | `1` skips Apple’s signature and Gatekeeper checks on macOS. It has no effect on Linux. |
| `BOX_NO_MODIFY_PATH` | `1` leaves your shell’s startup files alone. |