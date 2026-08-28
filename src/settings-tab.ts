import { App, Notice, PluginSettingTab, Setting, setIcon } from 'obsidian';
import type CowShadowAtlas from './main';
import type { LanguageSetting, LayerTemplate, MapStyleSetting, PortMode } from './main';

export class SettingTab extends PluginSettingTab
{
    private plugin: CowShadowAtlas;

    constructor(_app: App, _plugin: CowShadowAtlas)
    {
        super(_app, _plugin);
        this.plugin = _plugin;
    }

    // Validate a port value: must be an integer in the unprivileged range.
    private parsePort(_value: string): number | null
    {
        const n = parseInt(_value, 10);
        if (isNaN(n) || n < 1024 || n > 65535) return null;
        return n;
    }

    display(): void
    {
        const { containerEl } = this;
        containerEl.empty();

        const s = this.plugin.settings;
        const t = (k: string) => this.plugin.label(k);

        new Setting(containerEl)
            .setName(t('settingsLanguageName'))
            .setDesc(t('settingsLanguageDesc'))
            .addDropdown((dd) => dd
                .addOption('auto', t('settingsLanguageAuto'))
                .addOption('en-us', 'English (US)')
                .addOption('de-at', 'Deutsch (AT)')
                .setValue(s.language)
                .onChange(async (v) => {
                    s.language = v as LanguageSetting;
                    await this.plugin.saveSettings();
                    await this.plugin.loadLocales();
                    new Notice(t('settingsLanguageUpdated'));
                    this.display(); // re-render the settings tab in the new language
                }));

        new Setting(containerEl)
            .setName(t('settingsMapStyleName'))
            .setDesc(t('settingsMapStyleDesc'))
            .addDropdown((dd) => dd
                .addOption('obsidian', t('settingsMapStyleObsidian'))
                .addOption('default', t('settingsMapStyleDefault'))
                .setValue(s.mapStyle)
                .onChange(async (v) => {
                    s.mapStyle = v as MapStyleSetting;
                    await this.plugin.saveSettings();
                    this.plugin.applyMapStyleToOpenViews();
                }));

        new Setting(containerEl).setName(t('settingsServerHeading')).setHeading();

        new Setting(containerEl)
            .setName(t('settingsPortModeName'))
            .setDesc(t('settingsPortModeDesc'))
            .addDropdown((dd) => dd
                .addOption('fixed', t('settingsPortModeFixed'))
                .addOption('range', t('settingsPortModeRange'))
                .setValue(s.portMode)
                .onChange(async (v) => {
                    s.portMode = v as PortMode;
                    await this.plugin.saveSettings();
                    this.display(); // re-render so the relevant port fields show
                }));

        if (s.portMode === 'fixed') {
            new Setting(containerEl)
                .setName(t('settingsPortName'))
                .setDesc(t('settingsPortDesc'))
                .addText((tx) => tx
                    .setPlaceholder('8000')
                    .setValue(String(s.fixedPort))
                    .onChange(async (v) => {
                        const n = this.parsePort(v);
                        if (n != null) { s.fixedPort = n; await this.plugin.saveSettings(); }
                    }));
        } else {
            new Setting(containerEl)
                .setName(t('settingsPortRangeStartName'))
                .setDesc(t('settingsPortRangeStartDesc'))
                .addText((tx) => tx
                    .setPlaceholder('8000')
                    .setValue(String(s.portRangeStart))
                    .onChange(async (v) => {
                        const n = this.parsePort(v);
                        if (n != null) { s.portRangeStart = n; await this.plugin.saveSettings(); }
                    }));

            new Setting(containerEl)
                .setName(t('settingsPortRangeEndName'))
                .setDesc(t('settingsPortRangeEndDesc'))
                .addText((tx) => tx
                    .setPlaceholder('8099')
                    .setValue(String(s.portRangeEnd))
                    .onChange(async (v) => {
                        const n = this.parsePort(v);
                        if (n != null) { s.portRangeEnd = n; await this.plugin.saveSettings(); }
                    }));
        }

        new Setting(containerEl)
            .setName(t('settingsLanName'))
            .setDesc(t('settingsLanDesc'))
            .addToggle((tg) => tg
                .setValue(s.allowLanAccess)
                .onChange(async (v) => {
                    s.allowLanAccess = v;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl).setName(t('settingsMapDefaultsHeading')).setHeading();

        new Setting(containerEl)
            .setName(t('settingsDefaultLiveViewName'))
            .setDesc(t('settingsDefaultLiveViewDesc'))
            .addToggle((tg) => tg
                .setValue(s.defaultLiveView)
                .onChange(async (v) => {
                    s.defaultLiveView = v;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName(t('settingsMapHistoryLimitName'))
            .setDesc(t('settingsMapHistoryLimitDesc'))
            .addText((tx) => tx
                .setPlaceholder('5')
                .setValue(String(s.mapShareHistoryLimit ?? 5))
                .onChange(async (v) => {
                    const n = parseInt(v, 10);
                    if (!isNaN(n) && n > 0) {
                        s.mapShareHistoryLimit = Math.min(100, n);
                        await this.plugin.saveSettings();
                    }
                }));

        new Setting(containerEl)
            .setName(t('settingsOverlayHistoryLimitName'))
            .setDesc(t('settingsOverlayHistoryLimitDesc'))
            .addText((tx) => tx
                .setPlaceholder('5')
                .setValue(String(s.overlayShareHistoryLimit ?? 5))
                .onChange(async (v) => {
                    const n = parseInt(v, 10);
                    if (!isNaN(n) && n > 0) {
                        s.overlayShareHistoryLimit = Math.min(100, n);
                        await this.plugin.saveSettings();
                    }
                }));

        new Setting(containerEl)
            .setName(t('settingsInlineShareButtonName'))
            .setDesc(t('settingsInlineShareButtonDesc'))
            .addToggle((tg) => tg
                .setValue(!!s.showInlineShareButton)
                .onChange(async (v) => {
                    s.showInlineShareButton = v;
                    await this.plugin.saveSettings();
                    this.plugin.onInlineShareButtonSettingChanged();
                }));

        this.renderLayerTemplates(containerEl);

        this.renderPinShapes(containerEl);

        new Setting(containerEl).setName(t('settingsOtherHeading')).setHeading();

        new Setting(containerEl)
            .setName(t('settingsApplyChangesName'))
            .setDesc(t('settingsApplyChangesDesc'))
            .addButton((b) => b
                .setButtonText(t('settingsRestartServer'))
                .setCta()
                .onClick(async () => {
                    if (s.portMode === 'range' && s.portRangeEnd < s.portRangeStart) {
                        new Notice(t('settingsPortRangeInvalid'));
                        return;
                    }
                    await this.plugin.restartServer();
                    this.display(); // refresh the status line below
                }));

        // current status line
        const info = this.plugin.getCowShadowAtlasServer()?.getShareInfo?.();
        if (info) {
            new Setting(containerEl)
                .setName(t('settingsCurrentAddressName'))
                .setDesc(`${t('settingsCurrentAddressDesc')} ${info.url}`);
        }
    }

    // ── Layer templates ─────────────────────────────────────────────────────────

    // Build the combined layer list (object-layer templates interleaved with the
    // single, always-present Fog entry) in front-to-back order (index 0 on top).
    private buildCombined(): Array<{ kind: 'fog' } | { kind: 'layer'; index: number }>
    {
        const s = this.plugin.settings;
        const layers = s.layerTemplates || [];
        const fogPos = Math.max(0, Math.min(s.fogTemplatePosition ?? layers.length, layers.length));
        const combined: Array<{ kind: 'fog' } | { kind: 'layer'; index: number }> = [];
        let li = 0;
        for (let slot = 0; slot < layers.length + 1; slot++) {
            if (slot === fogPos) combined.push({ kind: 'fog' });
            else { combined.push({ kind: 'layer', index: li }); li++; }
        }
        return combined;
    }

    // Persist a rebuilt combined list back into layerTemplates + fogTemplatePosition.
    private async commitCombined(combined: Array<{ kind: 'fog' } | { kind: 'layer'; index: number }>): Promise<void>
    {
        const s = this.plugin.settings;
        const newLayers: LayerTemplate[] = [];
        let fogPos = 0;
        combined.forEach((e, idx) => {
            if (e.kind === 'fog') fogPos = idx;
            else newLayers.push(s.layerTemplates[e.index]);
        });
        s.layerTemplates = newLayers;
        s.fogTemplatePosition = fogPos;
        await this.plugin.saveSettings();
    }

    private async moveCombined(from: number, to: number): Promise<void>
    {
        const combined = this.buildCombined();
        if (to < 0 || to >= combined.length) return;
        const [moved] = combined.splice(from, 1);
        combined.splice(to, 0, moved);
        await this.commitCombined(combined);
    }

    private async deleteCombined(pos: number): Promise<void>
    {
        const combined = this.buildCombined();
        if (combined[pos]?.kind !== 'layer') return;
        combined.splice(pos, 1);
        await this.commitCombined(combined);
    }

    private renderLayerTemplates(containerEl: HTMLElement): void
    {
        const s = this.plugin.settings;
        const t = (k: string) => this.plugin.label(k);

        new Setting(containerEl).setName(t('settingsLayerTemplatesHeading')).setHeading();
        new Setting(containerEl).setDesc(t('settingsLayerTemplatesDesc'));

        const listEl = containerEl.createDiv();
        this.renderTemplateRows(listEl);

        new Setting(containerEl)
            .addButton((b) => b
                .setButtonText(t('settingsAddLayer'))
                .onClick(async () => {
                    s.layerTemplates.push({ name: `Layer ${s.layerTemplates.length + 1}`, visible: true, playerVisible: true });
                    await this.plugin.saveSettings();
                    this.renderTemplateRows(listEl);
                }));
    }

    private renderTemplateRows(listEl: HTMLElement): void
    {
        listEl.empty();
        const s = this.plugin.settings;
        const t = (k: string) => this.plugin.label(k);
        const combined = this.buildCombined();

        combined.forEach((entry, pos) => {
            const row = new Setting(listEl);

            if (entry.kind === 'fog') {
                // Mirror the object-layer rows exactly so the columns line up: a
                // disabled name input (identical to the layer rows, just not
                // editable), two toggles, the reorder arrows and an invisible
                // delete placeholder.
                row.addText((tx) => {
                    tx.setValue(t('settingsFogLayerName'));
                    tx.inputEl.disabled = true;
                    tx.inputEl.addClass('cow-shadow-atlas-layer-name-input');
                });
                row.addToggle((tg) => tg
                    .setTooltip(t('settingsLayerVisibleEditor'))
                    .setValue(s.fogTemplateVisible !== false)
                    .onChange(async (v) => { s.fogTemplateVisible = v; await this.plugin.saveSettings(); }));
                // Fog is always shown to players (no separate player-visibility
                // concept exists for fog), so this slot is a disabled placeholder.
                row.addToggle((tg) => tg
                    .setTooltip(t('settingsFogPlayersAlways'))
                    .setValue(true)
                    .setDisabled(true));
            } else {
                const layer = s.layerTemplates[entry.index];
                row.addText((tx) => {
                    tx.setPlaceholder(t('settingsLayerNamePlaceholder'))
                        .setValue(layer.name)
                        .onChange(async (v) => { layer.name = v; await this.plugin.saveSettings(); });
                    // Grow the input to the full control width so its start lines up
                    // with the Fog label above/below.
                    tx.inputEl.addClass('cow-shadow-atlas-layer-name-input');
                });
                row.addToggle((tg) => tg
                    .setTooltip(t('settingsLayerVisibleEditor'))
                    .setValue(layer.visible)
                    .onChange(async (v) => { layer.visible = v; await this.plugin.saveSettings(); }));
                row.addToggle((tg) => tg
                    .setTooltip(t('settingsLayerVisiblePlayers'))
                    .setValue(layer.playerVisible)
                    .onChange(async (v) => { layer.playerVisible = v; await this.plugin.saveSettings(); }));
            }

            row.addExtraButton((b) => b
                .setIcon('arrow-up')
                .setTooltip(t('settingsMoveUp'))
                .setDisabled(pos === 0)
                .onClick(async () => { await this.moveCombined(pos, pos - 1); this.renderTemplateRows(listEl); }));
            row.addExtraButton((b) => b
                .setIcon('arrow-down')
                .setTooltip(t('settingsMoveDown'))
                .setDisabled(pos === combined.length - 1)
                .onClick(async () => { await this.moveCombined(pos, pos + 1); this.renderTemplateRows(listEl); }));

            if (entry.kind === 'layer') {
                row.addExtraButton((b) => b
                    .setIcon('trash')
                    .setTooltip(t('settingsDeleteLayer'))
                    .onClick(async () => { await this.deleteCombined(pos); this.renderTemplateRows(listEl); }));
            } else {
                // Invisible placeholder so the arrows line up with the object rows.
                row.addExtraButton((b) => {
                    b.setIcon('trash').setDisabled(true);
                    b.extraSettingsEl.addClass('cow-shadow-atlas-invisible');
                });
            }
        });
    }

    // ── Pin shapes ─────────────────────────────────────────────────────────────

    private renderPinShapes(containerEl: HTMLElement): void
    {
        const t = (k: string) => this.plugin.label(k);

        new Setting(containerEl).setName(t('settingsPinShapesHeading')).setHeading();
        new Setting(containerEl).setDesc(t('settingsPinShapesDesc'));

        const dropzone = containerEl.createDiv({ cls: 'cow-shadow-atlas-pin-dropzone' });
        dropzone.setText(t('settingsPinDropHint'));
        dropzone.setAttribute('tabindex', '0');
        dropzone.setAttribute('role', 'button');

        const fileInput = containerEl.createEl('input', { type: 'file' }) as HTMLInputElement;
        fileInput.accept = '.svg,image/*';
        fileInput.multiple = true;
        fileInput.addClass('cow-shadow-atlas-invisible');

        const gridEl = containerEl.createDiv({ cls: 'cow-shadow-atlas-pin-grid' });

        dropzone.addEventListener('click', () => fileInput.click());
        dropzone.addEventListener('keydown', (e: KeyboardEvent) => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
        });
        dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.addClass('is-drop-target'); });
        dropzone.addEventListener('dragleave', () => dropzone.removeClass('is-drop-target'));
        dropzone.addEventListener('drop', (e) => {
            e.preventDefault();
            dropzone.removeClass('is-drop-target');
            if (e.dataTransfer?.files?.length) void this.handlePinFiles(e.dataTransfer.files, gridEl);
        });
        fileInput.addEventListener('change', () => {
            if (fileInput.files?.length) void this.handlePinFiles(fileInput.files, gridEl);
            fileInput.value = '';
        });

        this.renderPinTiles(gridEl);

        new Setting(containerEl)
            .addButton((b) => b
                .setButtonText(t('settingsPinResetDefaults'))
                .onClick(async () => {
                    await this.plugin.resetPinShapesToDefaults();
                    this.plugin.applyPinShapesToOpenViews();
                    this.renderPinTiles(gridEl);
                }));
    }

    // Read every dropped/selected file, validate + upload it via
    // addPinFromBinary() (which enforces the actual type/size limits), and
    // re-render the grid once all of them settled.
    private async handlePinFiles(files: FileList | File[], gridEl: HTMLElement): Promise<void>
    {
        for (const file of Array.from(files)) {
            const buf = await file.arrayBuffer();
            const objUrl = URL.createObjectURL(file);
            let aspect = 1;
            try {
                const img = new Image();
                img.src = objUrl;
                await img.decode();
                if (img.naturalWidth && img.naturalHeight) aspect = img.naturalWidth / img.naturalHeight;
            } catch (e) {
                console.error('Cow Shadow Atlas: could not determine pin image dimensions', e);
            } finally {
                URL.revokeObjectURL(objUrl);
            }
            const name = file.name.replace(/\.[^./\\]+$/, '');
            const def = await this.plugin.addPinFromBinary(name, file.type, buf, aspect);
            if (def) this.plugin.applyPinShapesToOpenViews();
        }
        this.renderPinTiles(gridEl);
    }

    private renderPinTiles(gridEl: HTMLElement): void
    {
        gridEl.empty();
        const t = (k: string) => this.plugin.label(k);
        const s = this.plugin.settings;
        const defsById = new Map(this.plugin.buildPinShapeDefs().map((d) => [d.id, d]));

        s.pinShapes.forEach((pin, pos) => {
            const tile = gridEl.createDiv({ cls: 'cow-shadow-atlas-pin-tile' });
            tile.setAttribute('draggable', 'true');
            const displayName = pin.nameKey ? t(pin.nameKey) : pin.name;
            tile.setAttribute('aria-label', displayName);

            const preview = tile.createDiv({ cls: 'cow-shadow-atlas-pin-preview' });
            const def = defsById.get(pin.id);
            if (def?.src) {
                const img = preview.createEl('img');
                img.src = def.src;
                img.alt = '';
            } else if (def?.svg) {
                const parsed = new DOMParser().parseFromString(
                    def.svg.replace(/\{\{COLOR\}\}/g, 'var(--text-muted)'),
                    'image/svg+xml',
                ).documentElement;
                preview.appendChild(document.importNode(parsed, true));
            }

            tile.createDiv({ cls: 'cow-shadow-atlas-pin-tile-label', text: displayName });

            const actions = tile.createDiv({ cls: 'cow-shadow-atlas-pin-tile-actions' });
            const leftBtn = actions.createEl('button', { cls: 'clickable-icon' });
            setIcon(leftBtn, 'arrow-left');
            leftBtn.setAttribute('aria-label', t('settingsMoveLeft'));
            leftBtn.disabled = pos === 0;
            leftBtn.addEventListener('click', () => void this.movePin(pos, pos - 1).then(() => this.renderPinTiles(gridEl)));

            const rightBtn = actions.createEl('button', { cls: 'clickable-icon' });
            setIcon(rightBtn, 'arrow-right');
            rightBtn.setAttribute('aria-label', t('settingsMoveRight'));
            rightBtn.disabled = pos === s.pinShapes.length - 1;
            rightBtn.addEventListener('click', () => void this.movePin(pos, pos + 1).then(() => this.renderPinTiles(gridEl)));

            const removeBtn = actions.createEl('button', { cls: 'clickable-icon' });
            setIcon(removeBtn, 'trash');
            removeBtn.setAttribute('aria-label', t('settingsPinRemove'));
            removeBtn.addEventListener('click', async () => {
                await this.plugin.removePinShape(pin.id);
                this.plugin.applyPinShapesToOpenViews();
                this.renderPinTiles(gridEl);
            });

            // Drag-and-drop reorder (mouse); the arrow buttons above cover
            // keyboard/non-drag access to the same operation.
            tile.addEventListener('dragstart', (e) => {
                e.dataTransfer?.setData('text/plain', String(pos));
                tile.addClass('is-dragging');
            });
            tile.addEventListener('dragend', () => tile.removeClass('is-dragging'));
            tile.addEventListener('dragover', (e) => { e.preventDefault(); tile.addClass('is-drop-target'); });
            tile.addEventListener('dragleave', () => tile.removeClass('is-drop-target'));
            tile.addEventListener('drop', (e) => {
                e.preventDefault();
                tile.removeClass('is-drop-target');
                const from = Number(e.dataTransfer?.getData('text/plain'));
                if (Number.isFinite(from) && from !== pos) {
                    void this.movePin(from, pos).then(() => this.renderPinTiles(gridEl));
                }
            });
        });
    }

    private async movePin(from: number, to: number): Promise<void>
    {
        const s = this.plugin.settings;
        if (to < 0 || to >= s.pinShapes.length || from === to) return;
        const [moved] = s.pinShapes.splice(from, 1);
        s.pinShapes.splice(to, 0, moved);
        await this.plugin.saveSettings();
        this.plugin.applyPinShapesToOpenViews();
    }
}
