# Agent skills

Pi skills bundled with this app: one folder per skill with a `SKILL.md` containing
`name` and `description` frontmatter. `pi-computer-use/` documents the bundled
desktop tools. Its executable extension is the pinned application dependency
`@injaneity/pi-computer-use`, not a dependency of the user's global Pi.

The embedded Pi loads this directory and `<app-home>/data/agent/skills/` only.
It ignores global Pi/Claude/Agents skill directories and skill/package paths in
Pi settings. Skill directories and files must remain inside these roots; symlinks
are rejected. Use `read_skill` to read a discovered skill or its text references.

When packaging, copy this directory to `Contents/Resources/skills` alongside the
worker, helper assets and the application's production Node dependencies. No
absolute path to a developer's skill directory is required.
