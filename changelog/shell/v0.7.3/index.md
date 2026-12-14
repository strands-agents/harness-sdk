# Shell v0.7.3

Released 2026-12-14
Release: https://github.com/strands-agents/shell/releases/tag/v0.7.3 · Package: https://github.com/strands-agents/shell/releases/tag/v0.7.3

## Features
- add rev, reversing lines by UTF-8 character (https://github.com/strands-agents/shell/pull/291)
- set $SHELL to /bin/sh (https://github.com/strands-agents/shell/pull/283)
- add paste with -d and -s (https://github.com/strands-agents/shell/pull/298)
- add hostname (https://github.com/strands-agents/shell/pull/277)
- report Shell pull requests ready for human review (https://github.com/strands-agents/shell/pull/427)
- add nl with -b, -n, -w and -s (https://github.com/strands-agents/shell/pull/297)
- add comm with -1/-2/-3 and --output-delimiter (https://github.com/strands-agents/shell/pull/301)
- add md5sum with -c/--check (https://github.com/strands-agents/shell/pull/292)
- add $RANDOM (https://github.com/strands-agents/shell/pull/275)
- add sha256sum with -c/--check (https://github.com/strands-agents/shell/pull/290)
- add seq with -s, -w, -f and decimal steps (https://github.com/strands-agents/shell/pull/282)
- label pull requests by review risk (https://github.com/strands-agents/shell/pull/437)
- add tac with -s and -b (https://github.com/strands-agents/shell/pull/287)
- add fold with -w, -s and -b (https://github.com/strands-agents/shell/pull/296)
- let Box maintainers request Strandly pull request changes (https://github.com/strands-agents/shell/pull/440)
- add yes, stopping at a closed pipe or the timeout (https://github.com/strands-agents/shell/pull/295)
- add tree with -a, -d, -L, -I, -f and --noreport (https://github.com/strands-agents/shell/pull/293)
- add du with -s, -h, -a, -c, -d/--max-depth, -b and -k (https://github.com/strands-agents/shell/pull/289)
- add stat with -c/--format, --printf, -L and -t (https://github.com/strands-agents/shell/pull/284)

## Fixes
- fail -p when the operand exists but isn't a directory (https://github.com/strands-agents/shell/pull/417)
- strip IFS whitespace around the value when a name is given (https://github.com/strands-agents/shell/pull/345)
- allow risk label jobs to update pull requests (https://github.com/strands-agents/shell/pull/438)
- scope credentials to the authenticated request (https://github.com/strands-agents/shell/pull/436)
- keep every fd's writes when two redirects open one file (https://github.com/strands-agents/shell/pull/424)
- expand the command's arguments only once (https://github.com/strands-agents/shell/pull/425)
- let shell functions see their prefix assignments (https://github.com/strands-agents/shell/pull/423)
- continue after a failed operand (https://github.com/strands-agents/shell/pull/435)
- accept blanks around a variable's number in arithmetic (https://github.com/strands-agents/shell/pull/404)

## Other
- run automated Strands reviews on Shell pull requests (https://github.com/strands-agents/shell/pull/415)
- standardize pull request descriptions (https://github.com/strands-agents/shell/pull/420)
- bump napi-derive from 3.6.13 to 3.7.2 (https://github.com/strands-agents/shell/pull/410)
- bump toml from 1.2.1+spec-1.1.0 to 1.2.3+spec-1.1.0 (https://github.com/strands-agents/shell/pull/412)
- bump url from 2.5.8 to 2.5.9 (https://github.com/strands-agents/shell/pull/400)
- let the review prepare job label pull requests (https://github.com/strands-agents/shell/pull/422)
- ask bot PRs for one maintainer approval, like any other PR (https://github.com/strands-agents/shell/pull/426)
- remove the line-by-line review checkbox from the PR template (https://github.com/strands-agents/shell/pull/433)
- bump actions/checkout from 6.1.0 to 7.0.1 (https://github.com/strands-agents/shell/pull/431)
- read the reviewed commit however the review cites it (https://github.com/strands-agents/shell/pull/434)
- bump aws-actions/configure-aws-credentials from cabfdba3510de1431bac9dba27511d97497fc100 to 61815dcd50bd041e203e49132bacad1fd04d2708 (https://github.com/strands-agents/shell/pull/430)
- report same-day human approvals for Shell pull requests (https://github.com/strands-agents/shell/pull/441)
- ignore jaq major updates until the jq command is ported (https://github.com/strands-agents/shell/pull/187)
- bump aws-actions/configure-aws-credentials from 5.1.1 to 6.3.2 (https://github.com/strands-agents/shell/pull/439)
- add the API review label check from harness-sdk (https://github.com/strands-agents/shell/pull/450)
