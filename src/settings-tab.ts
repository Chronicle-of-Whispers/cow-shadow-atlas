import { App, Notice, PluginSettingTab, Setting, setIcon } from 'obsidian';
import type { SettingDefinitionItem } from 'obsidian';
import type CowShadowAtlas from './main';
import type { LayerTemplate } from './main';
import { extName } from './shared/vault-fs';
import { mimeTypeForExtension } from './shared/mime';

const PIN_REORDER_DATA_TYPE = 'application/x-cow-shadow-atlas-pin-index';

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

    private portRangeHint(_value: number): string | void
    {
        if (!Number.isInteger(_value) || _value < 1024 || _value > 65535)
            return '1024 – 65535';
    }

    getSettingDefinitions(): SettingDefinitionItem[]
    {
        const s = this.plugin.settings;
        const t = (k: string) => this.plugin.label(k);

        return [
            {
                name: t('settingsLanguageName'),
                desc: t('settingsLanguageDesc'),
                control: {
                    type: 'dropdown',
                    key: 'language',
                    // Endonyms and locale codes keep their own capitalization.
                    options: { 'auto': t('settingsLanguageAuto'), 'en-us': 'English (US)', 'de-at': 'Deutsch (AT)' },
                },
            },
            {
                name: t('settingsMapStyleName'),
                desc: t('settingsMapStyleDesc'),
                control: {
                    type: 'dropdown',
                    key: 'mapStyle',
                    options: { obsidian: t('settingsMapStyleObsidian'), default: t('settingsMapStyleDefault') },
                },
            },
            {
                type: 'group',
                heading: t('settingsServerHeading'),
                items: [
                    {
                        name: t('settingsPortModeName'),
                        desc: t('settingsPortModeDesc'),
                        control: {
                            type: 'dropdown',
                            key: 'portMode',
                            options: { fixed: t('settingsPortModeFixed'), range: t('settingsPortModeRange') },
                        },
                    },
                    {
                        name: t('settingsPortName'),
                        desc: t('settingsPortDesc'),
                        visible: () => s.portMode === 'fixed',
                        control: { type: 'number', key: 'fixedPort', defaultValue: 8000, placeholder: '8000', validate: (v) => this.portRangeHint(v) },
                    },
                    {
                        name: t('settingsPortRangeStartName'),
                        desc: t('settingsPortRangeStartDesc'),
                        visible: () => s.portMode === 'range',
                        control: { type: 'number', key: 'portRangeStart', defaultValue: 8000, placeholder: '8000', validate: (v) => this.portRangeHint(v) },
                    },
                    {
                        name: t('settingsPortRangeEndName'),
                        desc: t('settingsPortRangeEndDesc'),
                        visible: () => s.portMode === 'range',
                        control: { type: 'number', key: 'portRangeEnd', defaultValue: 8099, placeholder: '8099', validate: (v) => this.portRangeHint(v) },
                    },
                    {
                        name: t('settingsLanName'),
                        desc: t('settingsLanDesc'),
                        control: { type: 'toggle', key: 'allowLanAccess' },
                    },
                ],
            },
            {
                type: 'group',
                heading: t('settingsMapDefaultsHeading'),
                items: [
                    {
                        name: t('settingsDefaultLiveViewName'),
                        desc: t('settingsDefaultLiveViewDesc'),
                        control: { type: 'toggle', key: 'defaultLiveView' },
                    },
                    {
                        name: t('settingsMapHistoryLimitName'),
                        desc: t('settingsMapHistoryLimitDesc'),
                        control: { type: 'number', key: 'mapShareHistoryLimit', defaultValue: 5, min: 1, max: 100 },
                    },
                    {
                        name: t('settingsOverlayHistoryLimitName'),
                        desc: t('settingsOverlayHistoryLimitDesc'),
                        control: { type: 'number', key: 'overlayShareHistoryLimit', defaultValue: 5, min: 1, max: 100 },
                    },
                    {
                        name: t('settingsInlineShareButtonName'),
                        desc: t('settingsInlineShareButtonDesc'),
                        control: { type: 'toggle', key: 'showInlineShareButton' },
                    },
                ],
            },
            {
                type: 'group',
                heading: t('settingsLayerTemplatesHeading'),
                items: [{
                    name: '',
                    desc: t('settingsLayerTemplatesDesc'),
                    searchable: false,
                    render: (setting) => this.renderLayerTemplates(setting),
                }],
            },
            {
                type: 'group',
                heading: t('settingsPinShapesHeading'),
                items: [{
                    name: '',
                    desc: t('settingsPinShapesDesc'),
                    searchable: false,
                    render: (setting) => this.renderPinShapes(setting),
                }],
            },
            {
                type: 'group',
                heading: t('settingsOtherHeading'),
                items: [
                    {
                        name: t('settingsApplyChangesName'),
                        desc: t('settingsApplyChangesDesc'),
                        render: (setting) => {
                            setting.addButton((b) => b
                                .setButtonText(t('settingsRestartServer'))
                                .setCta()
                                .onClick(() => {
                                    if (s.portMode === 'range' && s.portRangeEnd < s.portRangeStart) {
                                        new Notice(t('settingsPortRangeInvalid'));
                                        return;
                                    }
                                    void this.plugin.restartServer().then(() => this.update());
                                }));
                        },
                    },
                    {
                        name: t('settingsCurrentAddressName'),
                        desc: `${t('settingsCurrentAddressDesc')} ${this.plugin.getCowShadowAtlasServer()?.getShareInfo()?.url ?? ''}`,
                        visible: () => !!this.plugin.getCowShadowAtlasServer(),
                    },
                ],
            },
        ];
    }

    /** Persist a declarative control's value and run the setting's side effects. */
    async setControlValue(_key: string, _value: unknown): Promise<void>
    {
        (this.plugin.settings as unknown as Record<string, unknown>)[_key] = _value;
        await this.plugin.saveSettings();

        switch (_key) {
            case 'language':
                await this.plugin.loadLocales();
                new Notice(this.plugin.label('settingsLanguageUpdated'));
                this.update(); // re-render the settings tab in the new language
                break;
            case 'mapStyle':
                this.plugin.applyMapStyleToOpenViews();
                break;
            case 'showInlineShareButton':
                this.plugin.onInlineShareButtonSettingChanged();
                break;
            case 'portMode':
                // Shows/hides the fixed-port vs. port-range fields.
                this.refreshDomState();
                break;
        }
    }

    // Turn a declarative setting row into a full-width block and return the element
    // custom UI should be drawn into.
    private createBlockHost(_setting: Setting): HTMLElement
    {
        _setting.settingEl.addClass('cow-shadow-atlas-settings-block-row');
        return _setting.settingEl.createDiv({ cls: 'cow-shadow-atlas-settings-block' });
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

    private renderLayerTemplates(_setting: Setting): () => void
    {
        const s = this.plugin.settings;
        const t = (k: string) => this.plugin.label(k);

        // Hosted inside the row itself: content appended to the group's listEl is
        // wiped when the declarative renderer rebuilds the group's items.
        const host = this.createBlockHost(_setting);
        const listEl = host.createDiv();
        this.renderTemplateRows(listEl);

        new Setting(host)
            .addButton((b) => b
                .setButtonText(t('settingsAddLayer'))
                .onClick(() => {
                    s.layerTemplates.push({ name: `Layer ${s.layerTemplates.length + 1}`, visible: true, playerVisible: true });
                    void this.plugin.saveSettings().then(() => this.renderTemplateRows(listEl));
                }));

        return () => host.remove();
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

    private renderPinShapes(_setting: Setting): () => void
    {
        const t = (k: string) => this.plugin.label(k);

        const containerEl = this.createBlockHost(_setting);

        const dropzone = containerEl.createDiv({ cls: 'cow-shadow-atlas-pin-dropzone' });
        dropzone.setText(t('settingsPinDropHint'));
        dropzone.setAttribute('tabindex', '0');
        dropzone.setAttribute('role', 'button');

        const fileInput = containerEl.createEl('input', { type: 'file' });
        fileInput.accept = '.svg,.png,.jpg,.jpeg,.webp,.gif';
        fileInput.multiple = true;
        fileInput.addClass('cow-shadow-atlas-invisible');

        const gridEl = containerEl.createDiv({ cls: 'cow-shadow-atlas-pin-grid' });

        const addFiles = (files: FileList | File[]) => {
            void this.handlePinFiles(files, gridEl).catch((error) => {
                console.error('Cow Shadow Atlas: failed to add pin icon', error);
                const details = error instanceof Error ? error.message : String(error);
                new Notice(`${t('settingsPinAddFailed')} ${details}`);
            });
        };

        dropzone.addEventListener('click', () => fileInput.click());
        dropzone.addEventListener('keydown', (e: KeyboardEvent) => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
        });

        // Listen on the whole pin block so files dropped over the existing icon
        // grid work too. DataTransfer.files can be empty in Electron while the
        // equivalent file entries are still available through items.
        containerEl.addEventListener('dragover', (e) => {
            if (!this.hasDraggedFiles(e.dataTransfer)) return;
            e.preventDefault();
            e.stopPropagation();
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
            dropzone.addClass('is-drop-target');
        });
        containerEl.addEventListener('dragleave', (e) => {
            const next = e.relatedTarget;
            if (!(next instanceof Node) || !containerEl.contains(next)) dropzone.removeClass('is-drop-target');
        });
        containerEl.addEventListener('drop', (e) => {
            const files = this.getDroppedFiles(e.dataTransfer);
            if (!files.length) return;
            e.preventDefault();
            e.stopPropagation();
            dropzone.removeClass('is-drop-target');
            addFiles(files);
        });
        fileInput.addEventListener('change', () => {
            if (fileInput.files?.length) addFiles(fileInput.files);
            fileInput.value = '';
        });

        this.renderPinTiles(gridEl);

        new Setting(containerEl)
            .addButton((b) => b
                .setButtonText(t('settingsPinResetDefaults'))
                .onClick(() => {
                    void (async () => {
                        await this.plugin.resetPinShapesToDefaults();
                        this.plugin.applyPinShapesToOpenViews();
                        this.renderPinTiles(gridEl);
                    })();
                }));

        return () => containerEl.remove();
    }

    private hasDraggedFiles(dataTransfer: DataTransfer | null): boolean
    {
        if (!dataTransfer) return false;
        return Array.from(dataTransfer.types).includes('Files')
            || Array.from(dataTransfer.items).some((item) => item.kind === 'file');
    }

    private getDroppedFiles(dataTransfer: DataTransfer | null): File[]
    {
        if (!dataTransfer) return [];
        const files = Array.from(dataTransfer.files);
        if (files.length) return files;
        return Array.from(dataTransfer.items)
            .filter((item) => item.kind === 'file')
            .map((item) => item.getAsFile())
            .filter((file): file is File => file !== null);
    }

    // Read every dropped/selected file, validate + upload it via
    // addPinFromBinary() (which enforces the actual type/size limits), and
    // re-render the grid once all of them settled.
    private async handlePinFiles(files: FileList | File[], gridEl: HTMLElement): Promise<void>
    {
        for (const file of Array.from(files)) {
            const buf = await file.arrayBuffer();
            const inferredMimeType = mimeTypeForExtension(extName(file.name), '');
            // Prefer the accepted extension's canonical MIME type. Desktop file
            // managers can provide aliases such as image/x-png or text/xml,
            // which the pin store intentionally rejects.
            const mimeType = inferredMimeType || file.type.toLowerCase();
            // Re-wrap the bytes in this window's Blob realm. Electron may hand us
            // a File originating in another window, which createObjectURL rejects.
            const objUrl = URL.createObjectURL(new Blob([buf], { type: mimeType }));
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
            const def = await this.plugin.addPinFromBinary(name, mimeType, buf, aspect);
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
            removeBtn.addEventListener('click', () => {
                void (async () => {
                    await this.plugin.removePinShape(pin.id);
                    this.plugin.applyPinShapesToOpenViews();
                    this.renderPinTiles(gridEl);
                })();
            });

            // Drag-and-drop reorder (mouse); the arrow buttons above cover
            // keyboard/non-drag access to the same operation.
            tile.addEventListener('dragstart', (e) => {
                e.dataTransfer?.setData(PIN_REORDER_DATA_TYPE, String(pos));
                if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
                tile.addClass('is-dragging');
            });
            tile.addEventListener('dragend', () => tile.removeClass('is-dragging'));
            tile.addEventListener('dragover', (e) => { e.preventDefault(); tile.addClass('is-drop-target'); });
            tile.addEventListener('dragleave', () => tile.removeClass('is-drop-target'));
            tile.addEventListener('drop', (e) => {
                e.preventDefault();
                tile.removeClass('is-drop-target');
                const rawFrom = e.dataTransfer?.getData(PIN_REORDER_DATA_TYPE) ?? '';
                const from = Number(rawFrom);
                if (rawFrom !== '' && Number.isInteger(from) && from !== pos) {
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
