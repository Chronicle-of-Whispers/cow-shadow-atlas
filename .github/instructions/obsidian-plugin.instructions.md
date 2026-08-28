---
name: "Obsidian Plugin Development"
description: "Apply Obsidian community-plugin conventions to TypeScript, JavaScript, HTML, CSS, manifest, and package changes."
applyTo: "**/*.ts,**/*.tsx,**/*.js,**/*.jsx,**/*.mjs,**/*.cjs,**/*.html,**/*.css,**/*.scss,**/manifest.json,**/versions.json,**/package.json"
---

# Obsidian plugin development

* Use TypeScript for new source code and preserve strict type safety.
* Prefer the public `obsidian` API and current type definitions. Do not rely on undocumented internals unless explicitly requested and clearly justified.
* Keep the plugin entry point focused on lifecycle and registration; move feature logic into focused modules when that improves cohesion.
* Register app events, DOM events, intervals, and other disposable resources through the appropriate `registerEvent`, `registerDomEvent`, `registerInterval`, or component lifecycle helpers.
* Persist settings with `loadData()` and `saveData()`, and provide typed defaults plus validation for persisted values.
* Build DOM safely. Prefer Obsidian DOM helpers or `textContent`; do not inject untrusted user or vault content with `innerHTML`, `outerHTML`, or `insertAdjacentHTML`.
* Use Obsidian CSS variables and existing UI components where practical. Avoid hard-coded theme colors and preserve compatibility with light, dark, and custom themes.
* Use semantic controls, labels, keyboard-accessible interactions, and predictable focus behavior.
* Avoid Node.js and Electron APIs unless the feature is intentionally desktop-only and `manifest.json` reflects that.
* Keep startup work light. Defer heavy work, avoid unnecessary full-vault scans, batch storage access, and debounce expensive event-driven operations.
* Default to local operation. Add network access, telemetry, or external services only when required, disclosed, and explicitly controlled by the user.
* Keep `manifest.json`, `versions.json`, and release compatibility metadata consistent when changing versions or minimum API requirements.
* Use the project's existing build, lint, and test scripts to verify changes.
