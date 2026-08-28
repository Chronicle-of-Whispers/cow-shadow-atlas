import { App, Component, MarkdownRenderer, TFile } from 'obsidian';

/** A single autocomplete suggestion for an object's "Popover-Link" or "Obsidian-Link" field. */
export interface ObsidianLinkSuggestion {
  label: string;
  value: string;
  sub?: string;
}

/**
 * Bridges a map object's "Popover-Link" / "Obsidian-Link" / description fields
 * to the vault: autocomplete suggestions (pages + headings, or any vault
 * file), opening links, and rendering linked pages / free-text markdown into
 * a popover using Obsidian's own Markdown renderer and theme.
 *
 * Extracted from CowShadowAtlasView so the view stays focused on map/viewer lifecycle.
 * The instance keeps its own cache of Obsidian's compiled stylesheets; call
 * {@link invalidateThemeCache} on a `css-change` workspace event.
 */
export class ObsidianLinkProvider {
  /**
   * Cached copies of Obsidian's compiled stylesheets as constructable
   * `CSSStyleSheet`s, adopted into each popover's isolated shadow root so
   * rendered content matches the active theme. Invalidated on `css-change`.
   */
  private obsidianSheets: CSSStyleSheet[] | null = null;
  /** Resolved `--*` theme variables of <body>, cached alongside the stylesheets. */
  private themeVariables: Array<[string, string]> | null = null;

  constructor(
    private app: App,
    /** Component that owns rendered markdown (for lifecycle cleanup). */
    private component: Component,
    /** Resolves the current map file's path, used as the link source path. */
    private getSourcePath: () => string,
    /** Resolves a localized label by id. */
    private label: (id: string) => string,
  ) {}

  /** Drop cached stylesheet copies so newly opened popovers pick up a theme change. */
  invalidateThemeCache(): void {
    this.obsidianSheets = null;
    this.themeVariables = null;
  }

  /**
   * Build autocomplete suggestions for an object's "Popover-Link" field.
   * Returns matching markdown pages and, when a page is already chosen via
   * "Page#", the headings inside that page. Each suggestion's `value` is an
   * Obsidian link text usable directly with `openLinkText`.
   */
  getSuggestions(query: string): ObsidianLinkSuggestion[] {
    const q = (query ?? '').trim();
    const files = this.app.vault.getMarkdownFiles();
    const results: ObsidianLinkSuggestion[] = [];

    // When the user has typed "Page#partialHeading", suggest headings of that page.
    const hashIdx = q.indexOf('#');
    if (hashIdx >= 0) {
      const pageName = q.slice(0, hashIdx).trim();
      const headingQuery = q.slice(hashIdx + 1).trim().toLowerCase();
      const file = files.find(
        (f) => f.basename.toLowerCase() === pageName.toLowerCase(),
      );
      if (file) {
        const cache = this.app.metadataCache.getFileCache(file);
        const headings = cache?.headings ?? [];
        for (const h of headings) {
          if (headingQuery && !h.heading.toLowerCase().includes(headingQuery)) continue;
          results.push({
            label: `${file.basename} › ${h.heading}`,
            value: `${file.basename}#${h.heading}`,
            sub: `H${h.level}`,
          });
          if (results.length >= 50) break;
        }
        return results;
      }
    }

    // Otherwise suggest pages by name/path.
    const ql = q.toLowerCase();
    for (const f of files) {
      if (ql && !f.basename.toLowerCase().includes(ql) && !f.path.toLowerCase().includes(ql)) {
        continue;
      }
      results.push({ label: f.basename, value: f.basename, sub: f.parent?.path || '/' });
      if (results.length >= 50) break;
    }
    return results;
  }

  /**
   * Build autocomplete suggestions for an object's "Obsidian-Link" field.
   * Unlike {@link getSuggestions}, this matches any vault file (not just
   * markdown pages) so links can target other file types, e.g. other .samap
   * maps. Each suggestion's `value` is the file's vault path.
   */
  getFileSuggestions(query: string): ObsidianLinkSuggestion[] {
    const q = (query ?? '').trim().toLowerCase();
    const results: ObsidianLinkSuggestion[] = [];
    for (const f of this.app.vault.getFiles()) {
      if (q && !f.basename.toLowerCase().includes(q) && !f.path.toLowerCase().includes(q)) {
        continue;
      }
      results.push({ label: f.basename, value: f.path, sub: f.extension });
      if (results.length >= 50) break;
    }
    return results;
  }

  /**
   * Open the markdown page (and optional heading) referenced by an object's
   * popover link in a new pane next to the map. Returns false (with the label
   * to show) when the link is empty so the caller can surface a notice.
   */
  openLink(value: string): { ok: boolean; emptyLabel?: string } {
    const link = (value ?? '').trim();
    if (!link) {
      return { ok: false, emptyLabel: this.label('noPopoverLink') };
    }
    void this.app.workspace.openLinkText(link, this.getSourcePath(), true);
    return { ok: true };
  }

  /**
   * Open the vault file referenced by an object's Obsidian link (any file
   * type, e.g. another .samap map) in a new pane next to the map. Returns
   * false (with the label to show) when the link is empty so the caller can
   * surface a notice.
   */
  openFileLink(value: string): { ok: boolean; emptyLabel?: string } {
    const link = (value ?? '').trim();
    if (!link) {
      return { ok: false, emptyLabel: this.label('noObsidianLink') };
    }
    void this.app.workspace.openLinkText(link, this.getSourcePath(), true);
    return { ok: true };
  }

  /**
   * Render the linked markdown page (or a specific heading section) into the
   * given element using Obsidian's own Markdown renderer, so the object's
   * hover popup shows the page the way it looks in Obsidian.
   */
  async renderLink(value: string, targetEl: HTMLElement): Promise<void> {
    targetEl.empty();
    const link = (value ?? '').trim();
    if (!link) return;

    const resolved = await this.resolveLink(link);
    if (!resolved) {
      targetEl.createEl('em', { text: this.label('linkPageNotFound') });
      return;
    }

    await MarkdownRenderer.render(this.app, resolved.markdown, targetEl, resolved.sourcePath, this.component);
  }

  /**
   * Resolve an object's popover link to its markdown (a full page, or a single
   * heading section for "Page#Heading"). Returns null when the page is missing.
   */
  private async resolveLink(value: string): Promise<{ markdown: string; sourcePath: string } | null> {
    const link = (value ?? '').trim();
    if (!link) return null;

    const hashIdx = link.indexOf('#');
    const pageName = hashIdx >= 0 ? link.slice(0, hashIdx).trim() : link;
    const headingName = hashIdx >= 0 ? link.slice(hashIdx + 1).trim() : '';

    const file = this.app.metadataCache.getFirstLinkpathDest(pageName, this.getSourcePath());
    if (!(file instanceof TFile)) return null;

    let markdown = await this.app.vault.cachedRead(file);
    if (headingName) {
      const section = this.extractHeadingSection(file, markdown, headingName);
      if (section != null) markdown = section;
    }
    return { markdown, sourcePath: file.path };
  }

  /**
   * Assemble a map object's popover content (label heading + free-text
   * description + linked page/section) into a single markdown string, ready to
   * share with players as an HTML overlay.
   */
  async buildObjectShareMarkdown(obj: { label?: string; description?: string; popoverUrl?: string }): Promise<string> {
    const parts: string[] = [];
    const desc = (obj.description ?? '').trim();
    if (desc) parts.push(desc);
    const resolved = await this.resolveLink(obj.popoverUrl ?? '');
    if (resolved?.markdown?.trim()) parts.push(resolved.markdown.trim());
    return parts.join('\n\n');
  }

  /**
   * Render an object's free-text description into the given element using
   * Obsidian's own Markdown renderer, so manual markup in popovers looks (and
   * behaves) just like a page — callouts, wikilinks, embeds, tags and all.
   */
  async renderMarkdown(text: string, targetEl: HTMLElement): Promise<void> {
    targetEl.empty();
    const markdown = (text ?? '').trim();
    if (!markdown) return;
    await MarkdownRenderer.render(this.app, markdown, targetEl, this.getSourcePath(), this.component);
  }

  /**
   * Style a popover's isolated shadow root like an Obsidian reading view.
   *
   * The map-viewer renders popover content inside a nested shadow root (so its
   * styles stay encapsulated). Obsidian's CSS — including custom properties —
   * does not cross that boundary on its own, so we (1) adopt copies of its
   * compiled stylesheets and (2) pin the active theme's resolved CSS variables
   * onto the content element.
   */
  applyMarkdownTheme(root: ShadowRoot, content: HTMLElement): void {
    // Adopt Obsidian's compiled stylesheets so component classes (.markdown-rendered,
    // .callout, .tag, …) render exactly as in the app. The nested shadow root keeps
    // these rules from leaking onto the map-viewer's own UI.
    try {
      const adopting = root as ShadowRoot & { adoptedStyleSheets: CSSStyleSheet[] };
      adopting.adoptedStyleSheets = [...adopting.adoptedStyleSheets, ...this.getObsidianSheets()];
    } catch {
      // adoptedStyleSheets unsupported — the copied variables below still help.
    }

    // Custom properties don't inherit across the shadow boundary, so resolve the
    // active theme's variables on <body> and pin them onto the content element.
    for (const [prop, value] of this.getThemeVariables()) {
      content.style.setProperty(prop, value);
    }

    content.classList.add(
      'cow-shadow-atlas-popover-content',
      document.body.classList.contains('theme-light') ? 'theme-light' : 'theme-dark',
    );
  }

  /**
   * Resolve every `--*` custom property set on <body>. Enumerating the full
   * computed style is expensive (themes define hundreds of variables) and the
   * result only changes with the theme, so it is cached like the stylesheets.
   */
  private getThemeVariables(): Array<[string, string]> {
    if (this.themeVariables) return this.themeVariables;
    const bodyStyle = getComputedStyle(document.body);
    const vars: Array<[string, string]> = [];
    for (let i = 0; i < bodyStyle.length; i++) {
      const prop = bodyStyle.item(i);
      if (prop.startsWith('--')) vars.push([prop, bodyStyle.getPropertyValue(prop)]);
    }
    this.themeVariables = vars;
    return vars;
  }

  /**
   * Build (and cache) copies of every accessible Obsidian stylesheet as
   * constructable `CSSStyleSheet`s, ready to adopt into a popover's shadow root.
   * The cache is cleared on `css-change` (theme/snippet edits).
   */
  private getObsidianSheets(): CSSStyleSheet[] {
    if (this.obsidianSheets) return this.obsidianSheets;
    const sheets: CSSStyleSheet[] = [];
    for (const styleSheet of Array.from(document.styleSheets)) {
      try {
        let css = '';
        for (const rule of Array.from(styleSheet.cssRules)) css += rule.cssText + '\n';
        const sheet = new CSSStyleSheet() as CSSStyleSheet & { replaceSync(text: string): void };
        sheet.replaceSync(css);
        sheets.push(sheet);
      } catch {
        // Cross-origin or otherwise inaccessible stylesheet — skip it.
      }
    }
    this.obsidianSheets = sheets;
    return sheets;
  }

  /**
   * Slice out a single heading's section (from the heading down to the next
   * heading of the same or a higher level). Returns null if not found.
   */
  private extractHeadingSection(file: TFile, markdown: string, headingName: string): string | null {
    const headings = this.app.metadataCache.getFileCache(file)?.headings ?? [];
    const idx = headings.findIndex(
      (h) => h.heading.toLowerCase() === headingName.toLowerCase(),
    );
    if (idx < 0) return null;

    const start = headings[idx].position.start.offset;
    const level = headings[idx].level;
    let end = markdown.length;
    for (let i = idx + 1; i < headings.length; i++) {
      if (headings[i].level <= level) {
        end = headings[i].position.start.offset;
        break;
      }
    }
    return markdown.slice(start, end).trim();
  }
}
