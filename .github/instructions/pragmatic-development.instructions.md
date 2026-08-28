---
name: "Pragmatic Development"
description: "Prefer simple, correct, maintainable solutions for TypeScript, JavaScript, HTML, CSS, and related project files."
applyTo: "**/*.ts,**/*.tsx,**/*.js,**/*.jsx,**/*.mjs,**/*.cjs,**/*.html,**/*.css,**/*.scss,**/*.json"
---

# Pragmatic development

* Prefer the smallest correct change that fully satisfies the current requirement.
* Inspect the workspace and follow existing patterns before introducing new ones.
* Prefer platform APIs, browser APIs, the Obsidian API, and existing dependencies before adding custom abstractions or new packages.
* Do not add wrappers, interfaces, configuration, extension points, or generalized frameworks without a current need.
* Preserve behavior outside the requested scope and avoid speculative refactoring.
* Do not trade correctness, readability, error handling, accessibility, security, or performance merely to reduce line count.
* Verify changes with the relevant scripts available in `package.json`; do not claim success without evidence.

## Project memory

The project memory is stored in `.github/AI_CONTEXT.md`.

* Read the project memory before planning changes that span multiple files, affect architecture, or require understanding project-wide behavior.
* Do not create or initially populate the project memory automatically. Initial creation is handled explicitly by the `init-ai-context` skill.
* If the file does not exist, is empty, or contains only placeholders, continue using the workspace as the source of truth without modifying the file.
* Update an initialized project memory when creating or changing:
  * major modules or module responsibilities
  * architecture or important data flows
  * state ownership or lifecycle behavior
  * persistent settings or custom file formats
  * compatibility requirements
  * build, lint, test, or release commands
  * important non-obvious technical decisions
  * known constraints or recurring traps
* Do not update it for formatting changes, minor fixes, local implementation details, or information that is immediately obvious from the code.
* Keep the file concise, factual, and current.
* Replace obsolete information instead of maintaining a change history.
* Never invent missing information.
* Source code and configuration remain authoritative when they conflict with the project memory.