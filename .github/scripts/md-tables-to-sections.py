#!/usr/bin/env python3
"""Turn the long tables in the parity maps and divergence logs into markdown sections.

Usage:
    python3 .github/scripts/md-tables-to-sections.py [--check] [FILE ...]
    python3 .github/scripts/md-tables-to-sections.py --resolve FILE

Each table row becomes a heading (the row's first cell, or its topic) and one bullet per
remaining cell, labelled with the column header. A cell longer than LONG characters that has
more than one sentence becomes nested bullets, one per sentence. Prettier wraps the result at
120 columns with the flags `npm run format:md` uses.

The script checks its own output before writing: it parses the sections back and fails unless
every cell, in order, equals the table's cell, and the text outside the table is unchanged.

`--resolve FILE` is for an open PR that still edits the table after this conversion landed on
main. Run it while `git merge origin/main` stops on FILE: it converts the merge base and the
branch's side, then three-way merges them with main's side.
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(
    subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True).stdout.strip()
    or Path(__file__).resolve().parents[2]
)
LONG = 300
PRETTIER = [
    "npx",
    "--yes",
    "prettier@3.9.10",
    "--parser",
    "markdown",
    "--prose-wrap",
    "always",
    "--print-width",
    "120",
    "--embedded-language-formatting",
    "off",
]


@dataclass
class Layout:
    header: tuple  # the table's column headers, which identify the table to convert
    heading: str | None  # the column that becomes each row's heading; None makes each row a bullet
    group: str | None = None  # a column whose runs of equal values get one heading above the rows
    wrapper: str | None = None  # a heading placed above all the sections
    level: int = 3  # the heading level of each row


PARITY = Layout(("TS spec", "Rust tests", "Ported / total", "Gaps"), "TS spec", wrapper="## Spec files")
LAYOUTS = {
    "strands-rs/docs/PARITY.md": PARITY,
    "harness-rs/docs/PARITY.md": PARITY,
    "strands-rs/docs/DIVERGENCES.md": Layout(
        ("Area", "Topic", "Difference", "Reason", "Wire impact"), "Topic", group="Area"
    ),
    "strands-py/docs/DIVERGENCES.md": Layout(
        ("Area", "Topic", "Difference", "Reason", "Wire impact"), "Topic", group="Area"
    ),
    # No topic column: one heading per area, and each row is a bullet with its other cells nested under it.
    "harness-rs/docs/DIVERGENCES.md": Layout(
        ("Area", "Difference", "Reason", "Wire impact"), None, group="Area", wrapper="## Differences"
    ),
}


# Code spans that hold backticks but open with a single backtick, so they already render wrongly and prettier
# would drop their spaces. They get double-backtick delimiters before the conversion.
FIXES = (
    (
        "`Provide either `principal` or `principal_resolver`, not both`",
        "``Provide either `principal` or `principal_resolver`, not both``",
    ),
    ("`Provide either `action_schema` or `tools``", "`` Provide either `action_schema` or `tools` ``"),
)


# Tables


def split_row(line):
    """The cells of a table line, with `\\|` unescaped (GFM unescapes it in code spans too)."""
    body = line.strip()
    body = body[1:] if body.startswith("|") else body
    body = body[:-1] if body.endswith("|") and not body.endswith("\\|") else body
    cells = re.split(r"(?<!\\)\|", body)
    return [cell.strip().replace("\\|", "|") for cell in cells]


def find_table(lines, header):
    """The start and end line index of the table whose header row is `header`."""
    for index, line in enumerate(lines):
        if line.startswith("|") and tuple(split_row(line)) == header:
            end = index + 2
            while end < len(lines) and lines[end].startswith("|"):
                end += 1
            return index, end
    return None


# Sentences


ABBREVIATIONS = ("e.g.", "i.e.", "vs.", "cf.", "etc.")
NOT_A_START = re.compile(r"^(\d+[.)]\s|[-+*>#|]|\s)")


def sentences(text):
    """`text` split after each `. ` that ends a sentence outside code, brackets and quotes."""
    if text.count('"') % 2:
        quotes = False  # unbalanced quotes: ignore them rather than guess
    else:
        quotes = True
    parts, start, depth, in_quote, index = [], 0, 0, False, 0
    while index < len(text):
        char = text[index]
        if char == "`":
            run = len(text[index:]) - len(text[index:].lstrip("`"))
            close = text.find("`" * run, index + run)
            index = (close + run) if close != -1 else len(text)
            continue
        if char in "([":
            depth += 1
        elif char in ")]":
            depth = max(depth - 1, 0)
        elif char == '"' and quotes:
            in_quote = not in_quote
        elif (
            char == "."
            and text[index + 1 : index + 2] == " "
            and depth == 0
            and not in_quote
            and not text[:index + 1].endswith(ABBREVIATIONS)
        ):
            rest = text[index + 2 :]
            if rest[:1] and (rest[0].isupper() or rest[0] in '`"[(') and not NOT_A_START.match(rest):
                parts.append(text[start : index + 1])
                start = index + 2
        index += 1
    parts.append(text[start:])
    assert " ".join(parts) == text, text
    return parts


# Rendering


def render(header, rows, layout):
    """The sections for `rows`, unwrapped; prettier wraps them."""
    if layout.heading is None:
        return render_bullets(header, rows, layout)
    out = []
    if layout.wrapper:
        out += [layout.wrapper, ""]
    level = layout.level
    group_value = None
    for row in rows:
        cells = dict(zip(header, row, strict=False))
        if layout.group:
            if cells[layout.group] != group_value:
                group_value = cells[layout.group]
                out += ["#" * (level - 1) + " " + group_value, ""]
        out += ["#" * level + " " + cells[layout.heading], ""]
        for name in header:
            if name in (layout.heading, layout.group) or not cells[name]:
                continue
            value = cells[name]
            parts = sentences(value) if len(value) > LONG else [value]
            if len(parts) == 1:
                out.append(f"- {name}: {value}")
            else:
                out.append(f"- {name}:")
                out += [f"  - {part}" for part in parts]
        out.append("")
    return out


def render_bullets(header, rows, layout):
    """One heading per `layout.group` run; each row a bullet of its first other cell, the rest nested."""
    out = [layout.wrapper, ""] if layout.wrapper else []
    lead, *rest = [name for name in header if name != layout.group]
    group_value = None
    for row in rows:
        cells = dict(zip(header, row, strict=False))
        if cells[layout.group] != group_value:
            group_value = cells[layout.group]
            out += ([""] if out[-1:] != [""] else []) + ["#" * layout.level + " " + group_value, ""]
        if not cells[lead]:
            raise SystemExit(f"a `{group_value}` row has an empty `{lead}`")
        out.append(f"- {cells[lead]}")
        out += [f"  - {name}: {cells[name]}" for name in rest if cells[name]]
    return out + [""]


def prettier(text):
    # package-lock.json resolves prettier from the public registry; a private default registry may need a login.
    env = {**os.environ, "npm_config_registry": "https://registry.npmjs.org/"}
    result = subprocess.run(PRETTIER, input=text, capture_output=True, text=True, check=True, env=env)
    return result.stdout


# Parsing the sections back


ITEM = re.compile(r"^( *)- (.*)$")


def parse_bullets(lines, header, layout):
    """The rows that `render_bullets` produced, read from wrapped lines."""
    lead = next(name for name in header if name != layout.group)
    rows, group_value, current = [], None, None
    for line in lines:
        if line.startswith("#" * layout.level + " "):
            group_value = line.partition(" ")[2]
            continue
        match = ITEM.match(line)
        if match and not match.group(1):
            rows.append({layout.group: group_value, lead: match.group(2)})
            current = lead
        elif match:
            current, _, value = match.group(2).partition(":")
            rows[-1][current] = value.strip()
        elif line.strip() and rows and current:
            rows[-1][current] += " " + line.strip()
    return [[row.get(name, "") for name in header] for row in rows]


def parse(lines, header, layout):
    """The rows that `render` produced, read from wrapped section lines."""
    if layout.heading is None:
        return parse_bullets(lines, header, layout)
    rows, cells, group_value, items = [], None, None, []

    def finish():
        if cells is None:
            return
        for indent, text in items:
            if indent == 0:
                name, _, value = text.partition(":")
                cells[name] = value.strip()
                current = name
            else:
                cells[current] = (cells[current] + " " + text).strip()
        rows.append([cells.get(name, "") for name in header])

    for line in lines:
        if line.startswith("#"):
            marks, _, title = line.partition(" ")
            if len(marks) == layout.level - 1 and layout.group:
                finish()
                cells, items = None, []
                group_value = title
            elif len(marks) == layout.level:
                finish()
                cells, items = {layout.heading: title}, []
                if layout.group:
                    cells[layout.group] = group_value
            continue
        match = ITEM.match(line)
        if match and cells is not None:
            items.append((len(match.group(1)) // 2, match.group(2)))
        elif line.strip() and items:
            indent, text = items[-1]
            items[-1] = (indent, text + " " + line.strip())
    finish()
    return rows


# Converting a file


def convert(relative, text):
    """`text` with its table replaced by sections, or None when it has no such table."""
    layout = LAYOUTS[relative]
    for old, new in FIXES:
        text = text.replace(old, new)
    lines = text.split("\n")
    found = find_table(lines, layout.header)
    if found is None:
        return None
    start, end = found
    header = layout.header
    rows = [split_row(line) for line in lines[start + 2 : end]]
    for row in rows:
        if len(row) != len(header):
            raise SystemExit(f"{relative}: a row has {len(row)} cells, not {len(header)}: {row[0]}")
    if layout.group:
        seen, previous = set(), None
        for row in rows:
            value = row[header.index(layout.group)]
            if value != previous and value in seen:
                raise SystemExit(f"{relative}: rows of `{value}` are not next to each other")
            seen.add(value)
            previous = value
    sections = prettier("\n".join(render(header, rows, layout))).rstrip("\n").split("\n")
    back = parse(sections, header, layout)
    if len(back) != len(rows):
        raise SystemExit(f"{relative}: {len(rows)} rows became {len(back)} sections")
    differences = [
        f"  table:    {old_cell}\n  sections: {new_cell}"
        for old, new in zip(rows, back, strict=True)
        for old_cell, new_cell in zip(old, new, strict=False)
        if old_cell != new_cell
    ]
    if differences:
        summary = f"{relative}: {len(differences)} cell(s) differ after the round trip"
        raise SystemExit(summary + "\n" + "\n".join(differences))
    before, after = lines[:start], lines[end:]
    while after and not after[0].strip():
        after = after[1:]
    joined = before + sections + ([""] + after if after else [""])
    return "\n".join(joined)


def resolve(relative):
    """Three-way merge `relative` during a merge of main into a branch that edits the table."""

    def show(rev):
        shown = subprocess.run(["git", "show", f"{rev}:{relative}"], cwd=ROOT, capture_output=True, text=True)
        if shown.returncode:
            raise SystemExit(f"{relative}: not in {rev}; resolve it by hand")
        return shown.stdout

    merging = subprocess.run(["git", "rev-parse", "-q", "--verify", "MERGE_HEAD"], cwd=ROOT, capture_output=True)
    if merging.returncode:
        raise SystemExit("--resolve runs while `git merge origin/main` stops on a conflict; no merge is in progress")
    base_rev = subprocess.run(
        ["git", "merge-base", "HEAD", "MERGE_HEAD"], cwd=ROOT, capture_output=True, text=True, check=True
    ).stdout.strip()
    sides = {}
    for name, rev in (("base", base_rev), ("ours", "HEAD"), ("theirs", "MERGE_HEAD")):
        text = show(rev)
        sides[name] = convert(relative, text) or text
    with tempfile.TemporaryDirectory() as tmp:
        paths = {}
        for name, text in sides.items():
            paths[name] = Path(tmp, name)
            paths[name].write_text(text, encoding="utf-8")
        merged = subprocess.run(
            ["git", "merge-file", "-p", str(paths["ours"]), str(paths["base"]), str(paths["theirs"])],
            capture_output=True,
            text=True,
        )
    (ROOT / relative).write_text(merged.stdout, encoding="utf-8")
    if merged.returncode:
        print(f"{relative}: {merged.returncode} conflict(s) left in the sections; fix them, then git add it")
        return 1
    print(f"{relative}: merged; check it, then git add it")
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("files", nargs="*", default=sorted(LAYOUTS))
    parser.add_argument("--check", action="store_true", help="convert and verify without writing")
    parser.add_argument("--resolve", action="store_true", help="three-way merge during a merge of main")
    args = parser.parse_args()
    status = 0
    for relative in args.files:
        if relative not in LAYOUTS:
            raise SystemExit(f"{relative}: not one of {', '.join(sorted(LAYOUTS))}")
        if args.resolve:
            status |= resolve(relative)
            continue
        path = ROOT / relative
        converted = convert(relative, path.read_text(encoding="utf-8"))
        if converted is None:
            print(f"{relative}: no table to convert")
            continue
        print(f"{relative}: converted and verified")
        if not args.check:
            path.write_text(converted, encoding="utf-8")
    return status


if __name__ == "__main__":
    sys.exit(main())
