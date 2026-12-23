# Announcement banner

The announcement banner appears on every page and uses the newest published blog post by default. New blog posts
replace older banner content automatically the next time the site builds.

Add one YAML file per announcement when the banner should link to something other than the latest blog post. Unless it
sets `expires`, the newest item wins. A manual announcement with the same date as a blog post takes precedence as an
explicit override.

A manual announcement is shown for 14 days from its `date`, then the banner returns to the newest blog post. To keep it
up after updating its content, bump `date`. Set `expires` to pin the announcement through a specific day; without it, a
newer blog post can replace the announcement before its default window ends.

```yaml
title: "Strands Decider 2B is here: a small, open source decision model from Strands Labs."
href: "/blog/introducing-strands-decider/" # site path or full URL
linkText: "Read the post" # optional, defaults to "Learn more"
date: 2026-10-01
expires: 2026-10-19 # optional, pins the announcement through this day
```

To link several posts at once (for example, two launches on the same day), add `links` instead of `href`. The banner
then rotates through the links one at a time instead of showing `title` and `linkText`, and screen readers announce
`title` for the group. Rotation holds while the banner is hovered or focused, stops after a press, and is off for
visitors who prefer reduced motion.

A newer blog post does not replace a `links` announcement. It is added as the first link until the announcement's
window ends. Announcements with `expires` are pinned as written and do not get the newer post.

```yaml
links:
  - title: "Introducing Strands Decider v2"
    href: "/blog/introducing-strands-decider-v2/"
  - title: "Strands Box now supports Claude Code, Codex, and Kiro"
    href: "/blog/strands-box-cli/"
```

## When to add one

Add a manual announcement for content outside the blog, or when a campaign should override a blog post:

1. Add a YAML file here, linking to the changelog, release notes, or blog post.
2. Set `date` to the launch day.
3. Deploy the site.
