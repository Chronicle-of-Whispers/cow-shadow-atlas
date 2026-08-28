import * as obsidianApi from 'obsidian';
import type { LanguageSetting } from './main';
import deAt from '../locales/de-at.json';
import enUs from '../locales/en-us.json';

// Locales are bundled into main.js on purpose: Obsidian only installs
// main.js/manifest.json/styles.css from a release, so extra files next to the
// plugin would be missing after a community-store install.
const LOCALES: Record<string, Record<string, unknown>> = {
    'de-at': deAt,
    'en-us': enUs,
};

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

/**
 * Return the label set for the resolved language, falling back to English.
 */
export function readLocales(_setting: LanguageSetting): Record<string, unknown>
{
    return LOCALES[resolveLanguage(_setting)] ?? LOCALES['en-us'];
}
