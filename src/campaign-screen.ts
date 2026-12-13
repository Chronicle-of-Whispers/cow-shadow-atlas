import { Component, Menu, TAbstractFile, TFile } from 'obsidian';
import type CowShadowAtlas from './main';

// Lucide "monitor" icon, used as a mask so it follows the theme's accent color.
const MARKER_ICON = `url("data:image/svg+xml,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/></svg>'
)}")`;

/**
 * The campaign screen: one map players see whenever no map is actively shared,
 * instead of the "waiting for the game master" text. Set/cleared from a .samap's
 * file menu, persisted in the settings and marked in the file explorer.
 */
export class CampaignScreen extends Component {

    // Constructed stylesheet holding the file-explorer marker rule. The rule has
    // to target the map's path, so it can't live in styles.css; an adopted sheet
    // survives the explorer re-rendering its items, unlike a class on the element.
    private readonly markerSheet = new CSSStyleSheet();

    constructor(private readonly plugin: CowShadowAtlas) {
        super();
    }

    onload()
    {
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, this.markerSheet];

        this.registerEvent(this.plugin.app.workspace.on('file-menu', (_menu, _file) => this.addMenuItem(_menu, _file)));
        // Map ids survive renames, but the marker targets the path. MapFileManager's
        // rename handler (registered earlier) has already updated the registry here.
        this.registerEvent(this.plugin.app.vault.on('rename', () => this.refreshMarker()));
    }

    onunload()
    {
        document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== this.markerSheet);
    }

    getMapId(): string
    {
        return this.plugin.settings.campaignScreenMapId;
    }

    /** Push the persisted campaign screen to the server; call once maps are registered. */
    restore()
    {
        const mapId = this.getMapId();
        if (mapId && !this.plugin.getCowShadowAtlasServer()?.getRegisteredMapInformation(mapId)) {
            // The map is gone (deleted while Obsidian was closed).
            this.set('');
            return;
        }
        this.plugin.getCowShadowAtlasServer()?.setCampaignScreenMap(mapId);
        this.refreshMarker();
    }

    /** Make the given map the campaign screen ('' clears it); replaces any previous one. */
    set(_mapId: string)
    {
        this.plugin.settings.campaignScreenMapId = _mapId;
        void this.plugin.saveSettings();
        this.plugin.getCowShadowAtlasServer()?.setCampaignScreenMap(_mapId);
        this.refreshMarker();
    }

    private addMenuItem(_menu: Menu, _file: TAbstractFile)
    {
        if (!(_file instanceof TFile) || _file.extension !== 'samap') return;
        const mapId = this.plugin.getCowShadowAtlasServer()?.getRegisteredMapInformationByPath(_file.path)?.id;
        if (!mapId) return;
        const isCurrent = mapId === this.getMapId();
        _menu.addItem((item) => {
            item
                .setTitle(this.plugin.label(isCurrent ? 'fileMenuUnsetCampaignScreen' : 'fileMenuSetCampaignScreen'))
                .setIcon(isCurrent ? 'monitor-off' : 'monitor')
                .onClick(() => this.set(isCurrent ? '' : mapId));
        });
    }

    private refreshMarker()
    {
        const path = this.plugin.getCowShadowAtlasServer()?.getRegisteredMapInformation(this.getMapId())?.filePath;
        this.markerSheet.replaceSync(path ? `
            .nav-file-title[data-path="${CSS.escape(path)}"] .nav-file-title-content::after {
                content: '';
                display: inline-block;
                width: 1em;
                height: 1em;
                margin-inline-start: var(--size-4-1);
                vertical-align: middle;
                background-color: var(--interactive-accent);
                -webkit-mask: ${MARKER_ICON} center / contain no-repeat;
                mask: ${MARKER_ICON} center / contain no-repeat;
            }` : '');
    }
}
