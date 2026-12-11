# Shell v0.7.2

Released 2026-12-02
Release: https://github.com/strands-agents/shell/releases/tag/v0.7.2 · Package: https://github.com/strands-agents/shell/releases/tag/v0.7.2

## Fixes
- follow relative redirects from a URL with no path (https://github.com/strands-agents/shell/pull/344)
- honor redirects on command -v and command -V (https://github.com/strands-agents/shell/pull/346)
- reject an unparseable -n count and accept a leading - (https://github.com/strands-agents/shell/pull/349)
- match quoted parts of a pattern literally (https://github.com/strands-agents/shell/pull/351)
- decode \\x, \\e and \\u escapes and write octal escapes as bytes (https://github.com/strands-agents/shell/pull/350)
- keep going past a failing operand in cat and mkdir (https://github.com/strands-agents/shell/pull/354)
- give the CLI an 8 MiB stack on every platform (https://github.com/strands-agents/shell/pull/411)
- exit 2 when a binary operator has no right operand (https://github.com/strands-agents/shell/pull/347)
- reject a non-integer operand of an integer operator (https://github.com/strands-agents/shell/pull/348)
- make while read over a redirected file linear in its size (https://github.com/strands-agents/shell/pull/378)
- ignore set -e inside a body run left of && or || (https://github.com/strands-agents/shell/pull/355)
- expand the command's arguments only once (https://github.com/strands-agents/shell/pull/352)
- pipe a group or subshell into a loop, group or subshell (https://github.com/strands-agents/shell/pull/359)
- let regular builtins see their prefix assignments (https://github.com/strands-agents/shell/pull/353)
- apply path restrictions consistently to URL grants (https://github.com/strands-agents/shell/pull/414)

## Other
- bump regex from 1.13.1 to 1.13.2 (https://github.com/strands-agents/shell/pull/395)
- bump bytes from 1.12.1 to 1.12.2 (https://github.com/strands-agents/shell/pull/396)
