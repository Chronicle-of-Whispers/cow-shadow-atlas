import type { FogData, ServerApi, MapViewerStorageAdapter } from '../types/types';

/**
 * Bridges the MapViewer StorageAdapter interface to a single map's hidden
 * resource folder (.cow-shadow-atlas/<id>) via the plugin's file-management layer.
 * One instance is bound to exactly one map id, so the storage keys passed by
 * the engine (e.g. "<id>-fog" / "<id>-objects") are not needed for routing.
 */
export class ServerStorageAdapter implements MapViewerStorageAdapter {
  constructor(
    private server: ServerApi,
    private mapId: string,
    private isLiveViewEnabled: () => boolean,
  ) {}

  async saveObjects(_key: string, data: unknown): Promise<void> {
    await this.server.saveMapObjects(this.mapId, data, this.isLiveViewEnabled());
  }

  async loadObjects(_key: string): Promise<unknown> {
    return await this.server.getMapObjects(this.mapId);
  }

  async saveFog(_key: string, data: FogData): Promise<void> {
    await this.server.saveMapFog(this.mapId, data, this.isLiveViewEnabled());
  }

  async loadFog(_key: string): Promise<FogData | null> {
    return await this.server.getMapFog(this.mapId);
  }
}
