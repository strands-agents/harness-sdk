# /// script
# requires-python = ">=3.10"
# dependencies = [
#     "pydoc-markdown>=4.8.2",
# ]
# ///
"""Generate markdown documentation for strands-agents SDK using pydoc-markdown.

This script generates per-module markdown files in the .build/api-docs/python/ directory.

Usage:
    uv run scripts/api-generation-python.py   # if uv is available
    pip install pydoc-markdown && python scripts/api-generation-python.py  # fallback
"""

import ast
import importlib.util
import shutil
from pathlib import Path

import docspec
from pydoc_markdown import PydocMarkdown
from pydoc_markdown.contrib.loaders.python import PythonLoader
from pydoc_markdown.contrib.processors.crossref import CrossrefProcessor
from pydoc_markdown.contrib.processors.filter import FilterProcessor
from pydoc_markdown.contrib.processors.smart import SmartProcessor
from pydoc_markdown.contrib.renderers.markdown import MarkdownRenderer
from pydoc_markdown.contrib.source_linkers.git import GitSourceLinker

BIDI_PACKAGE = "strands.bidi"
BIDI_PUBLIC_MODULES = ("agent", "hooks", "io", "models", "types")
DEPRECATED_BIDI_PACKAGE = "strands.experimental.bidi"
CONTEXT_MANAGER_PACKAGE = "strands.context_manager"

# Facade modules that re-export their surface; each gets one page assembled from the defining modules.
PUBLIC_API_MODULES = (*(f"{BIDI_PACKAGE}.{name}" for name in BIDI_PUBLIC_MODULES), CONTEXT_MANAGER_PACKAGE)

# Exported names whose documentation lives on a differently named object: a singleton's class.
DOCUMENTED_DEFINITIONS = {"Offload": "_OffloadNamespace"}


def _read_module_tree(source_root: Path, module_name: str) -> ast.Module:
    *parent_parts, module_stem = module_name.split(".")
    package_path = source_root.joinpath(*parent_parts, module_stem, "__init__.py")
    module_path = package_path if package_path.exists() else source_root.joinpath(*parent_parts, f"{module_stem}.py")
    return ast.parse(module_path.read_text(encoding="utf-8"), filename=str(module_path))


def _package_name(source_root: Path, module_name: str) -> str:
    """Return the package that relative imports in the module resolve against."""
    if source_root.joinpath(*module_name.split("."), "__init__.py").exists():
        return module_name
    return module_name.rpartition(".")[0]


def _read_all_exports(module_tree: ast.Module, module_name: str) -> list[str]:
    for statement in module_tree.body:
        if not isinstance(statement, ast.Assign):
            continue
        if not any(isinstance(target, ast.Name) and target.id == "__all__" for target in statement.targets):
            continue

        exports = ast.literal_eval(statement.value)
        if isinstance(exports, list) and all(isinstance(export, str) for export in exports):
            return exports
        break

    raise ValueError(f"{module_name} must declare __all__ as a list of strings")


def _read_lazy_exports(module_tree: ast.Module) -> set[str]:
    exports = set()
    for statement in module_tree.body:
        if not isinstance(statement, ast.FunctionDef) or statement.name != "__getattr__":
            continue
        if not statement.args.args:
            continue

        parameter_name = statement.args.args[0].arg
        for node in ast.walk(statement):
            if not isinstance(node, ast.If) or not isinstance(node.test, ast.Compare):
                continue
            comparison = node.test
            if (
                isinstance(comparison.left, ast.Name)
                and comparison.left.id == parameter_name
                and len(comparison.ops) == 1
                and isinstance(comparison.ops[0], ast.Eq)
                and len(comparison.comparators) == 1
                and isinstance(comparison.comparators[0], ast.Constant)
                and isinstance(comparison.comparators[0].value, str)
            ):
                exports.add(comparison.comparators[0].value)
    return exports


def _resolve_import(package: str, imported_module: ast.ImportFrom) -> str:
    if imported_module.level:
        relative_name = "." * imported_module.level + (imported_module.module or "")
        return importlib.util.resolve_name(relative_name, package)
    if imported_module.module:
        return imported_module.module
    raise ValueError(f"{package} contains an unsupported import")


def _read_imports(module_tree: ast.Module, package: str) -> dict[str, tuple[str, str]]:
    imports = {}
    for node in ast.walk(module_tree):
        if not isinstance(node, ast.ImportFrom):
            continue
        source_module = _resolve_import(package, node)
        for imported_name in node.names:
            if imported_name.name == "*":
                continue
            imports[imported_name.asname or imported_name.name] = (source_module, imported_name.name)
    return imports


def _resolve_definition(source_root: Path, module_name: str, symbol_name: str) -> tuple[str, str]:
    """Follow a chain of re-exports to the module that defines the symbol."""
    visited = set()
    while (module_name, symbol_name) not in visited:
        visited.add((module_name, symbol_name))
        imports = _read_imports(_read_module_tree(source_root, module_name), _package_name(source_root, module_name))
        if symbol_name not in imports:
            return module_name, DOCUMENTED_DEFINITIONS.get(symbol_name, symbol_name)
        module_name, symbol_name = imports[symbol_name]
    raise ValueError(f"{module_name} re-exports {symbol_name} in a cycle")


def _read_public_sources(source_root: Path, module_name: str) -> dict[str, dict[str, str]]:
    """Map each defining module to the names it defines, keyed by definition name and valued by exported name."""
    module_tree = _read_module_tree(source_root, module_name)
    public_names = set(_read_all_exports(module_tree, module_name)) | _read_lazy_exports(module_tree)
    imports = _read_imports(module_tree, _package_name(source_root, module_name))

    missing_names = public_names - imports.keys()
    if missing_names:
        missing = ", ".join(sorted(missing_names))
        raise ValueError(f"{module_name} exports symbols without source imports: {missing}")

    public_sources: dict[str, dict[str, str]] = {}
    for public_name in public_names:
        source_module, definition_name = _resolve_definition(source_root, *imports[public_name])
        public_sources.setdefault(source_module, {})[definition_name] = public_name
    return public_sources


def _read_public_api(source_root: Path) -> dict[str, dict[str, dict[str, str]]]:
    return {module_name: _read_public_sources(source_root, module_name) for module_name in PUBLIC_API_MODULES}


def _invert_public_api(public_api: dict[str, dict[str, dict[str, str]]]) -> dict[str, tuple[str, dict[str, str]]]:
    """Key the public API by defining module, so the render loop can look each one up."""
    public_sources: dict[str, tuple[str, dict[str, str]]] = {}
    for public_module, source_modules in public_api.items():
        for source_module, symbols in source_modules.items():
            if source_module in public_sources:
                owner, _ = public_sources[source_module]
                raise ValueError(f"{source_module} defines public API for both {owner} and {public_module}")
            public_sources[source_module] = (public_module, symbols)
    return public_sources


def _collect_facade_modules(modules: list[docspec.Module]) -> dict[str, docspec.Module]:
    """Hold on to the facade modules, which the processors drop for holding nothing but re-exports."""
    facade_modules = {module.name: module for module in modules if module.name in PUBLIC_API_MODULES}
    unloaded_facades = set(PUBLIC_API_MODULES) - facade_modules.keys()
    if unloaded_facades:
        unloaded = ", ".join(sorted(unloaded_facades))
        raise ValueError(f"facade modules were not loaded: {unloaded}")
    return facade_modules


def _select_public_members(module: docspec.Module, symbols: dict[str, str]) -> None:
    """Keep only the mapped members of a defining module, under the names the facade exports."""
    available_symbols = {member.name for member in module.members}
    missing_symbols = symbols.keys() - available_symbols
    if missing_symbols:
        missing = ", ".join(sorted(missing_symbols))
        raise ValueError(f"{module.name} does not define mapped symbols: {missing}")

    # The facade's docstring introduces the page; a private module's would describe internals.
    module.docstring = None
    module.members = [member for member in module.members if member.name in symbols]
    for member in module.members:
        member.name = symbols[member.name]


def _render_facade_intro(renderer: MarkdownRenderer, module: docspec.Module) -> list[str]:
    """Render the facade's own docstring, which opens its page with the public overview and example."""
    if not module.docstring:
        return []
    intro = docspec.Module(name=module.name, location=module.location, docstring=module.docstring, members=[])
    return [renderer.render_to_string([intro])]


def _render_public_section(renderer: MarkdownRenderer, module: docspec.Module, public_module: str) -> str:
    """Render a defining module as one section of its facade's page, under the facade's module path."""
    # A renamed definition is a namespace instance, so a `class X()` signature would invite calling it. The
    # toggle covers the whole module, so a module holding a renamed definition should define nothing else public.
    renderer.classdef_code_block = not any(member.name in DOCUMENTED_DEFINITIONS for member in module.members)
    try:
        return renderer.render_to_string([module]).replace(module.name, public_module)
    finally:
        renderer.classdef_code_block = True


class CustomGitSourceLinker(GitSourceLinker):
    """Custom source linker that returns 'Defined in: [path:line](url)' format."""

    def get_source_url(self, obj: docspec.ApiObject) -> str | None:
        # Get the base URL from parent
        url = super().get_source_url(obj)
        if not url or not obj.location:
            return None

        # Extract path relative to src/
        path = obj.location.filename
        if "src/" in path:
            path = "src/" + path.split("src/")[-1]

        lineno = obj.location.lineno
        return f"Defined in: [{path}:{lineno}]({url})"


def generate_docs():
    input_path = Path("../strands-py/src")
    output_path = "./.build/api-docs/python"

    """Generate markdown documentation for all strands modules."""
    output_dir = Path(output_path)

    # Delete existing output directory to ensure clean generation
    if output_dir.exists():
        shutil.rmtree(output_dir)
        print(f"Deleted existing output directory: {output_dir}")

    output_dir.mkdir(exist_ok=True, parents=True)

    # Configure the session
    session = PydocMarkdown()

    # Configure the Python loader
    loader = PythonLoader(
        search_path=[str(input_path)],
        packages=["strands"],
    )
    session.loaders = [loader]

    # Configure processors (filter, crossref, smart)
    smart_processor = SmartProcessor()
    session.processors = [
        FilterProcessor(skip_empty_modules=True),
        CrossrefProcessor(),
        smart_processor,
    ]

    # Configure the renderer
    renderer = MarkdownRenderer(
        render_module_header=False,
        descriptive_class_title="",
        add_module_prefix=True,
        render_toc=False,
        source_linker=CustomGitSourceLinker(
            root="../strands-py/src",
            url_template="https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/{path}#L{lineno}",
            use_branch=False,
        ),
        source_format="{url}",  # URL already contains the full formatted string
    )
    session.renderer = renderer

    # Load and process modules
    modules = session.load_modules()
    facade_modules = _collect_facade_modules(modules)
    session.process(modules)
    # The filter drops the facades before the smart processor reaches them, so format their docstrings here.
    smart_processor.process(list(facade_modules.values()), None)

    public_api = _read_public_api(input_path)
    public_sources = _invert_public_api(public_api)

    # A defining module the processors dropped would silently take its facade's symbols off the page.
    undocumented_sources = public_sources.keys() - {module.name for module in modules}
    if undocumented_sources:
        undocumented = ", ".join(sorted(undocumented_sources))
        raise ValueError(f"public API is defined by modules that are not documented: {undocumented}")

    # Modules to exclude from documentation
    excluded_modules = {
        "strands.agent",  # Not useful, just re-exports
        "strands.experimental.context_manager",  # Deprecated alias for strands.context_manager
    }

    # Generate index file
    module_files = []
    public_sections = {
        module_name: _render_facade_intro(renderer, facade_modules[module_name]) for module_name in public_api
    }

    # Write each module to a separate file
    for module in modules:
        module_name = module.name

        if module_name == DEPRECATED_BIDI_PACKAGE or module_name.startswith(f"{DEPRECATED_BIDI_PACKAGE}."):
            continue

        # Facade modules hold only re-exports; their page is assembled from the defining modules below.
        if module_name in public_api or module_name == BIDI_PACKAGE:
            continue

        if module_name in public_sources:
            public_module, public_symbols = public_sources[module_name]
            _select_public_members(module, public_symbols)
            rendered = _render_public_section(renderer, module, public_module)
            if rendered.strip():
                public_sections[public_module].append(rendered)
            continue

        if module_name.startswith(f"{BIDI_PACKAGE}."):
            continue

        # Skip modules with underscore (private/internal modules)
        # Check if any part of the module path starts with underscore
        if any(part.startswith("_") for part in module_name.split(".")):
            print(f"Skipping private module: {module_name}")
            continue

        # Skip explicitly excluded modules
        if module_name in excluded_modules:
            print(f"Skipping excluded module: {module_name}")
            continue

        # Parse module path: strands.agent.base -> strands.agent.base.mdx
        filename = f"{module_name}.mdx"
        filepath = output_dir / filename
        slug = f"docs/api/python/{module_name}"

        # Render single module
        content = renderer.render_to_string([module])

        content = f"""
---
title: {module_name}
slug:  {slug}
editUrl: false
---
{content}
""".strip()

        if content.strip():  # Only write non-empty files
            # Because we're writing MDX we need to escape brackets so that it's not variable interpolation
            content = content.replace("{", "\\{").replace("<A2A", "&gt;A2A")
            filepath.write_text(content, encoding="utf-8")
            module_files.append((module_name, str(filepath.relative_to(output_dir))))
            print(f"Generated: {filepath}")

    for module_name, sections in public_sections.items():
        if not sections:
            continue

        filepath = output_dir / f"{module_name}.mdx"
        slug = f"docs/api/python/{module_name}"
        rendered_sections = "\n\n".join(sections)
        content = f"""
---
title: {module_name}
slug:  {slug}
editUrl: false
---
{rendered_sections}
""".strip()
        content = content.replace("{", "\\{").replace("<A2A", "&gt;A2A")
        filepath.write_text(content, encoding="utf-8")
        module_files.append((module_name, str(filepath.relative_to(output_dir))))
        print(f"Generated: {filepath}")

    print(f"\nTotal modules documented: {len(module_files)}")


if __name__ == "__main__":
    generate_docs()
