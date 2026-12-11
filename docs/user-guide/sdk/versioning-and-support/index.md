## Overview

The Strands Harness SDK is an open-source project that follows semantic versioning. This page explains the versioning approach, experimental features, and deprecation policies that guide SDK development.

## Semantic Versioning

The SDK adheres to [Semantic Versioning 2.0.0](https://semver.org/) with the following version format: `MAJOR.MINOR.PATCH`

-   **Major (X.0.0)**: Breaking changes, feature removals, or API changes that affect existing code
-   **Minor (1.Y.0)**: New features, deprecation warnings, and backward-compatible additions
-   **Patch (1.1.Z)**: Bug fixes, security patches, and documentation updates

### Stability Guarantee

For SDKs at version 1.0 or later, existing code should continue to work without modification after a minor or patch upgrade. Breaking changes are reserved for major releases and are accompanied by migration guidance.

The Rust SDK is a developer preview. Before 1.0, breaking changes land in a `0.MINOR.0` release. A `0.x.PATCH` release remains backward compatible within its minor line. Pin the minor version you have tested until the crate reaches 1.0.

## Exceptions to Strict Versioning

### Rapidly Evolving AI Standards

The AI ecosystem evolves rapidly, with new standards and protocols emerging regularly. The SDK integrates with several that are still changing:

-   OpenTelemetry GenAI Semantic Conventions
-   Model Context Protocol (MCP)
-   Agent-to-Agent (A2A) protocols

**Best Practice**: When using features that depend on rapidly evolving standards, pinning to a specific minor version in production applications ensures stability.

### Opt-In Breaking Changes

Small breaking changes that follow the “pay for play” principle may be included in minor versions. This principle states: programs can call new APIs to access new features, but programs that choose not to do so are unaffected: old code continues to work as it did before.

**When This Applies:**

-   The breaking change is gated behind new functionality that must be explicitly adopted
-   Existing code paths remain completely unaffected
-   The change is only encountered when actively using the new feature
-   The change is obvious and directly tied to newly added functionality

**Example**: Adding optional fields to a configuration object that only affects users who adopt a new tool or feature.

See also: [Raymond Chen on “pay for play” in API design](https://devblogs.microsoft.com/oldnewthing/20260127-00/?p=112018)

## Experimental Features

### What Are Experimental Features?

Experimental features are new capabilities released in the `strands.experimental` module (Python) or under experimental namespaces (TypeScript). The Rust SDK’s entire public API remains in developer preview while its version is below 1.0. These features enable:

-   Testing innovative ideas with real-world feedback
-   Rapid iteration based on community input
-   Feature design validation before committing to long-term support

### Using Experimental Features

Production Use

Experimental features are designed for testing, prototyping, and providing feedback. They are **not covered by semantic versioning guarantees** and may change between minor versions.

If you choose to use experimental features in production:

-   Pin to a specific minor version (e.g., `strands-agents==1.5.0`)
-   Test thoroughly before upgrading
-   Monitor release notes for changes

### Graduation Process

Experimental features graduate to the main SDK when they meet stability criteria:

-   API is stable with no breaking changes expected
-   Full test coverage and documentation
-   Validated by real-world use cases
-   Positive community feedback

**Timeline:**

-   **Version X.Y-1**: Feature exists only in experimental module
-   **Version X.Y**: Feature graduates to main SDK; experimental version deprecated with migration guide
-   **Version X.Y+1**: Experimental version removed

## Deprecation Policy

Features are deprecated responsibly to provide adequate time for migration to newer alternatives.

### Process

1.  **Introduce Alternative**: A new, improved way to accomplish the same goal is released
2.  **Deprecate Old Way**: The old feature emits deprecation warnings with clear migration guidance
3.  **Remove in Major Version**: In stable SDKs, the deprecated feature is removed in the next major version. Before Rust reaches 1.0, a removal lands in a `0.MINOR.0` release, not a patch.

### Timeline Example

-   **Version 1.Y**: New feature introduced; old feature marked deprecated with warnings
-   **Version 1.Y+1**: (Optional) Enhanced warnings with migration examples
-   **Version 2.0**: Deprecated feature removed

### Deprecation Warnings

(( tab "Python" ))
```python
import warnings

@warnings.deprecated(
    "deprecated_function() is deprecated and will be removed in v2.0.0. "
    "Use new_function() instead. See: https://strandsagents.com/...",
    category=DeprecationWarning,
    stacklevel=2
)
def deprecated_function():
    pass
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
/**
 * @deprecated deprecated_function() is deprecated and will be removed in v2.0.0.
 * Use new_function() instead. See: https://strandsagents.com/...
 */
export const deprecated_function = () => {}
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
#[deprecated(
    since = "1.8.0",
    note = "Use new_function(); this function will be removed in 2.0.0."
)]
fn deprecated_function() {}
```
(( /tab "Rust" ))

## Guiding Principles

### Predictability

-   Clear version transitions between deprecation and removal
-   Stable features are never removed in minor or patch versions after the SDK reaches 1.0
-   Migration tools and clear error messages when feasible

### Transparency

-   Deprecation timelines specified in all warnings
-   Complete migration documentation
-   Regular communication through release notes and changelogs

### Stability

-   Backward compatibility within major versions for stable SDK releases
-   Advance notice for breaking changes
-   Multiple minor versions between deprecation and removal

### Community-Driven

-   Open discussions for significant changes
-   Feedback incorporated into feature design
-   Collaborative approach to SDK evolution

## Release Cadence

-   **Patch releases**: As needed for critical bug fixes and security patches
-   **Minor releases**: Regular cadence for new features and deprecation warnings
-   **Major releases**: With advance notice and detailed migration guides

## Staying Informed

Stay up-to-date with SDK changes through these channels:

-   **Release Notes**: Check [GitHub Releases](https://github.com/strands-agents/harness-sdk/releases) for detailed changelogs
-   **Deprecation Warnings**: Monitor warnings in application logs
-   **Discussions**: Join conversations about proposed changes in [GitHub Discussions](https://github.com/strands-agents/harness-sdk/discussions)
-   **Documentation**: Migration guides are published with each major release

## Get Involved

The Strands Harness SDK is an open-source project that welcomes community contributions. Here’s how to participate:

-   **Ask Questions**: Start a [GitHub Discussion](https://github.com/strands-agents/harness-sdk/discussions) or ask in [Discord](https://discord.gg/strands)
-   **Report Issues**: Submit bug reports or feature requests via [GitHub Issues](https://github.com/strands-agents/harness-sdk/issues)
-   **Contribute Code**: Review the [Contributing Guide](/docs/contribute/contributing/core-sdk/index.md) to get started
-   **Share Feedback**: Your input on versioning and support policies helps shape the SDK’s future

## Implementation

### Python

- [harness-sdk/strands-py/src/strands/__init__.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/__init__.py)

### TypeScript

- [harness-sdk/strands-ts/src/index.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/index.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/lib.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/lib.rs)
