#!/usr/bin/env python3
"""Check that every strands-ts spec file has a section in PARITY.md.

Usage:
    python3 strands-rs/docs/parity-sweep.py [--harness] [--ts-root DIR] [--parity FILE] [--write]

`--ts-root` is a strands-ts tree (default: `strands-ts` in this checkout, or `$STRANDS_TS_ROOT`).
`--harness` checks `harness-rs/docs/PARITY.md` against `harness-ts` instead; its spec paths are
relative to `harness-ts/test/`, and `integration/` specs are the integration ones.
The script reads files only. It prints the summary, then problems and warnings.

Problems are mistakes in PARITY.md itself, and make it exit 1: a spec with more than one section,
a malformed `Ported / total`, ported above total, ported below total with no `Not ported yet` or
`Won't port`, an out-of-scope section with no `Reason`, or a field the format doesn't have.
Warnings are TS changes PARITY.md has not caught up with yet, and never fail the run, so a TS
change does not block on Rust docs: a spec with no section, a section naming a path that is no
longer a spec, and `stale:` sections whose total differs from the TS case count (for a
` (hand count, N call sites)` total, whose N differs). `--write` replaces the block between the
`parity-sweep` markers at the top of PARITY.md with the summary.

Section conventions: a `### ` heading, then `- Rust tests:`, `- Ported / total:`, and, when they
have something to say, `- Not ported yet:`, `- Won't port:` and (out-of-scope sections) `- Reason:`;
a long value is nested bullets.
- The heading lists spec paths in backticks. `{a,b}` expands; a bare file name is relative to
  the directory of the previous path in the same heading; `dir/**` covers every spec under `dir/`.
- `P / T` in `Ported / total` counts ported and total TS cases for the specs in the section,
  optionally followed by `(+p / t `it.each`)` and ` (hand count, N call sites)`.
- `out of scope` in `Ported / total` marks specs outside v0.1; `Reason` gives the reason, either
  a link to the RFC decision (`0022-rust-sdk.md#decision-v01-scope`) or a plain reason such as
  `browser-only`.
- Sections naming no spec file (conformance fixtures) are skipped, apart from the field check.
"""

import argparse
import json
import os
import re
import sys
from dataclasses import dataclass
from pathlib import Path

BEGIN = "<!-- parity-sweep:begin -->"
END = "<!-- parity-sweep:end -->"
SPEC_RE = re.compile(r"\.(test|test\.node|test\.browser|test-d)\.ts$")
CASE_RE = re.compile(r"^\s*(it|test)(\.(each|skip|only|concurrent|todo|fails|skipIf|runIf)(<.*>)?(\([^)]*\))?)*\s*[(`]")
COUNT_RE = re.compile(r"(\d+) / (\d+)(?: \(\+(\d+) / (\d+) `it\.each`\))?(?: \(hand count, (\d+) call sites\))?")
ITEM_RE = re.compile(r"^( *)- (.*)$")
FIELDS = ("Rust tests", "Ported / total", "Not ported yet", "Won't port", "Reason")
TOKEN_RE = re.compile(r"`([^`]+)`")


@dataclass(frozen=True)
class Tree:
    """Where a TS package keeps its specs, and which PARITY.md maps them."""

    package: str  # the TS package directory, and the `--ts-root` default
    name: str  # the `name` in its package.json
    parity: str  # the PARITY.md that maps it, relative to the repo root
    spec_root: str  # spec paths in PARITY.md are relative to this directory of the package
    integ_prefix: str  # spec paths under this prefix are integration specs
    flag: str  # how to select this tree on the command line


STRANDS = Tree("strands-ts", "@strands-agents/sdk", "strands-rs/docs/PARITY.md", "", "test/", "")
HARNESS = Tree(
    "harness-ts", "@strands-agents/harness", "harness-rs/docs/PARITY.md", "test", "integration/", " --harness"
)


def list_specs(spec_root, tree):
    if tree is HARNESS:
        specs = spec_root.rglob("*.ts")
        return sorted(path.relative_to(spec_root).as_posix() for path in specs if SPEC_RE.search(path.name))
    specs = []
    for base in ("src", "test/integ"):
        for path in sorted((spec_root / base).rglob("*.ts")):
            rel = path.relative_to(spec_root).as_posix()
            if not SPEC_RE.search(rel):
                continue
            if base == "src" and "/__tests__/" not in rel:
                continue
            specs.append(rel)
    return sorted(specs)


def count_cases(spec_root, spec):
    text = (spec_root / spec).read_text(encoding="utf-8")
    return sum(1 for line in text.splitlines() if CASE_RE.match(line))


def expand_braces(token):
    match = re.search(r"\{([^{}]*)\}", token)
    if not match:
        return [token]
    head, tail = token[: match.start()], token[match.end() :]
    return [out for part in match.group(1).split(",") for out in expand_braces(head + part + tail)]


def cell_paths(cell):
    paths = []
    previous_dir = None
    for token in TOKEN_RE.findall(cell):
        for path in expand_braces(token.strip()):
            if "/" not in path and previous_dir is not None:
                path = f"{previous_dir}/{path}"
            if not (SPEC_RE.search(path) or path.endswith("/**")):
                continue
            paths.append(path)
            previous_dir = path.rsplit("/", 1)[0] if "/" in path else None
    return paths


def spec_sections(parity_text):
    """(heading line number, [heading, *FIELDS values], field problems) for each `### ` section."""
    sections = []
    for number, line in enumerate(parity_text.splitlines(), start=1):
        if line.startswith("#"):
            sections.append((number, line.partition(" ")[2], []) if line.startswith("### ") else None)
            continue
        if not sections or sections[-1] is None:
            continue
        item = ITEM_RE.match(line)
        if item:
            sections[-1][2].append([len(item.group(1)), item.group(2)])
        elif line.strip() and sections[-1][2]:
            sections[-1][2][-1][1] += " " + line.strip()
    rows = []
    for number, heading, items in filter(None, sections):
        fields, name = {}, None
        for indent, text in items:
            if indent == 0:
                name, _, value = text.partition(":")
                fields[name] = value.strip()
            elif name:
                fields[name] = f"{fields[name]} {text}".strip()
        field_problems = [
            f"unknown field `{field}`; use `Not ported yet`, `Won't port` or `Reason`"
            for field in fields
            if field not in FIELDS
        ]
        if not fields.get("Ported / total"):
            field_problems.append("no `Ported / total` value")
        rows.append((number, [heading] + [fields.get(field, "") for field in FIELDS], field_problems))
    return rows


def resolve(paths, specs):
    resolved = []
    unknown = []
    for path in paths:
        if path.endswith("/**"):
            prefix = path[:-2]
            matched = [spec for spec in specs if spec.startswith(prefix)]
        else:
            matched = [path] if path in specs else []
        if matched:
            resolved.extend(matched)
        else:
            unknown.append(path)
    return resolved, unknown


def sweep(ts_root, parity_text, tree=STRANDS):
    ts_root = ts_root / tree.spec_root
    specs = list_specs(ts_root, tree)
    spec_set = set(specs)
    owners = {}
    problems = []
    warnings = []
    stale = []
    in_scope_specs = set()
    out_of_scope_specs = set()
    declared = {"unit": [0, 0], "integ": [0, 0]}
    source_total = 0
    for number, cells, field_problems in spec_sections(parity_text):
        problems.extend(f"line {number}: {problem}" for problem in field_problems)
        if not cells[2]:
            continue
        paths = cell_paths(cells[0])
        if not paths:
            continue
        resolved, unknown = resolve(paths, spec_set)
        for path in unknown:
            warnings.append(f"line {number}: `{path}` is not a spec file")
        if not resolved:
            continue
        for spec in resolved:
            owners.setdefault(spec, []).append(number)
        status = cells[2]
        count = COUNT_RE.fullmatch(status)
        if count:
            pairs = [(count.group(1), count.group(2)), (count.group(3) or 0, count.group(4) or 0)]
            if any(int(ported) > int(total) for ported, total in pairs):
                problems.append(f"line {number}: ported is above total: {status}")
            missing = any(int(ported) < int(total) for ported, total in pairs)
            if missing and not (cells[3] or cells[4]):
                problems.append(f"line {number}: {status} but no `Not ported yet` or `Won't port` names the rest")
            kind = "integ" if all(spec.startswith(tree.integ_prefix) for spec in resolved) else "unit"
            declared[kind][0] += int(count.group(1))
            declared[kind][1] += int(count.group(2))
            in_scope_specs.update(resolved)
            sites = sum(count_cases(ts_root, spec) for spec in resolved)
            source_total += sites
            expected = int(count.group(5) or count.group(2))
            if sites != expected:
                stale.append(f"line {number}: {cells[0]}: counted at {expected}, TS has {sites} cases")
            continue
        if status.startswith("out of scope"):
            if not cells[5].strip():
                problems.append(f"line {number}: out-of-scope section gives no reason")
            out_of_scope_specs.update(resolved)
            continue
        problems.append(f"line {number}: `Ported / total` is neither `P / T` nor `out of scope`: {status}")
    for spec in specs:
        lines = owners.get(spec)
        if not lines:
            warnings.append(f"`{spec}` has no section")
        elif len(lines) > 1:
            problems.append(f"`{spec}` has {len(lines)} sections (lines {', '.join(map(str, lines))})")
    integ = [spec for spec in specs if spec.startswith(tree.integ_prefix)]
    unit = [spec for spec in specs if not spec.startswith(tree.integ_prefix)]
    summary = [
        BEGIN,
        f"Sweep (`python3 strands-rs/docs/parity-sweep.py{tree.flag} --write`):",
        "",
        "| | Count |",
        "|---|---|",
        f"| TS spec files | {len(specs)} ({len(unit)} unit, {len(integ)} integ) |",
        f"| In-scope spec files | {len(in_scope_specs)} |",
        f"| Out-of-scope spec files | {len(out_of_scope_specs)} |",
        f"| TS cases in in-scope rows | {declared['unit'][1] + declared['integ'][1]} "
        f"({declared['unit'][1]} unit, {declared['integ'][1]} integ) |",
        f"| Ported cases | {declared['unit'][0] + declared['integ'][0]} "
        f"({declared['unit'][0]} unit, {declared['integ'][0]} integ) |",
        f"| `it(...)`/`test(...)` call sites in in-scope specs | {source_total} |",
        "",
        "The last row counts call sites in the TS source; `it.each` tables and `describe.each` blocks "
        "count once there, while row totals count the cases they generate where the porter expanded them.",
        END,
    ]
    return "\n".join(summary), problems, warnings + [f"stale: {line}" for line in stale]


def write_summary(parity_path, parity_text, summary):
    if BEGIN in parity_text and END in parity_text:
        head, rest = parity_text.split(BEGIN, 1)
        _, tail = rest.split(END, 1)
        updated = head + summary + tail
    else:
        lines = parity_text.split("\n", 2)
        updated = "\n".join([lines[0], "", summary, lines[2] if len(lines) > 2 else ""])
    parity_path.write_text(updated, encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    repo = Path(__file__).resolve().parents[2]
    parser.add_argument("--harness", action="store_true", help="check harness-rs/docs/PARITY.md against harness-ts")
    parser.add_argument("--ts-root", help="the TS package (default: strands-ts, or harness-ts with --harness)")
    parser.add_argument("--parity", help="the PARITY.md to check (default: the one for the TS package)")
    parser.add_argument("--write", action="store_true", help="update the summary block in PARITY.md")
    args = parser.parse_args()
    tree = HARNESS if args.harness else STRANDS
    env_root = None if args.harness else os.environ.get("STRANDS_TS_ROOT")
    ts_root = Path(args.ts_root or env_root or repo / tree.package)
    package = ts_root / "package.json"
    if not package.is_file() or json.loads(package.read_text(encoding="utf-8")).get("name") != tree.name:
        parser.error(f"{ts_root} is not a {tree.package} tree (no package.json named {tree.name})")
    parity_path = Path(args.parity or repo / tree.parity)
    parity_text = parity_path.read_text(encoding="utf-8")
    summary, problems, warnings = sweep(ts_root, parity_text, tree)
    print(summary)
    actions = os.environ.get("GITHUB_ACTIONS") == "true"
    for problem in problems:
        print(f"::error file={tree.parity}::{problem}" if actions else f"problem: {problem}")
    for warning in warnings:
        print(warning if warning.startswith("stale: ") else f"warning: {warning}")
    if args.write:
        write_summary(parity_path, parity_text, summary)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
