import { App, normalizePath } from 'obsidian';
import * as obsidianApi from 'obsidian';
import type { LanguageSetting } from './main';

// `getLanguage()` was added in Obsidian 1.8.7 (the plugin's minAppVersion), but
// the published `obsidian` npm types lag behind and don't declare it yet, so it
// is resolved from the module namespace instead of being statically imported.
function getObsidianLanguage(): string
{
    const fn = (obsidianApi as Record<string, unknown>).getLanguage;
    return typeof fn === 'function' ? String((fn as () => string)()) : '';
}

/**
 * Resolve the active language code from the user setting. 'auto' derives the
 * language from Obsidian's configured display language.
 */
export function resolveLanguage(_setting: LanguageSetting): string
{
    if (_setting === 'en-us' || _setting === 'de-at') return _setting;
    return getObsidianLanguage().toLowerCase().startsWith('de') ? 'de-at' : 'en-us';
}

/**
 * The embedded MapViewer element speaks a simple 'de'|'en' language code.
 * Map the resolved plugin language onto it.
 */
export function viewerLanguage(_setting: LanguageSetting): string
{
    return resolveLanguage(_setting) === 'de-at' ? 'de' : 'en';
}

async function readLocaleFile(_app: App, _manifestDir: string | undefined, _lang: string): Promise<Record<string, unknown> | null>
{
    const localesFile = normalizePath(`${_manifestDir}/locales/${_lang}.json`);
    try {
        return JSON.parse(await _app.vault.adapter.read(localesFile));
    } catch (e) {
        console.error(`Shadow Atlas: failed to load locale '${_lang}'`, e);
        return null;
    }
}

/**
 * Read the label file for the resolved language, falling back to English and
 * then to an empty set. Uses the vault adapter (async, no blocking disk I/O on
 * the UI thread) and never throws — a missing/corrupt locale file must not be
 * able to abort onload().
 */
export async function readLocales(_app: App, _manifestDir: string | undefined, _setting: LanguageSetting): Promise<Record<string, unknown>>
{
    const lang = resolveLanguage(_setting);
    return await readLocaleFile(_app, _manifestDir, lang)
        ?? (lang === 'en-us' ? null : await readLocaleFile(_app, _manifestDir, 'en-us'))
        ?? {};
}
