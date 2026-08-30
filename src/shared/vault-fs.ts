/******************************************************************************************************
* Description       : Vault-scoped file access for everything the plugin persists (map definitions,
*                     map resources, uploaded pin icons). Every path handled here is RELATIVE to the
*                     vault root and all I/O goes through Obsidian's DataAdapter, so the plugin can
*                     never reach a file outside the vault.
/*****************************************************************************************************/

import type { DataAdapter } from 'obsidian';

/** Collapse separators and strip leading/trailing slashes from a vault-relative path. */
export function normalizeVaultPath(_path: string | null | undefined): string
{
    return String(_path ?? '')
        .replace(/\\/g, '/')
        .replace(/\/{2,}/g, '/')
        .replace(/^\/+|\/+$/g, '');
}

/** Join vault-relative path segments, dropping empty ones. */
export function joinPath(..._segments: (string | null | undefined)[]): string
{
    return _segments.map(normalizeVaultPath).filter((s) => s.length > 0).join('/');
}

/** Parent folder of a vault-relative path ('' when it sits in the vault root). */
export function dirName(_path: string): string
{
    const normalized = normalizeVaultPath(_path);
    const index = normalized.lastIndexOf('/');
    return index === -1 ? '' : normalized.slice(0, index);
}

/** Last segment (file name incl. extension) of a vault-relative path. */
export function baseName(_path: string): string
{
    const normalized = normalizeVaultPath(_path);
    const index = normalized.lastIndexOf('/');
    return index === -1 ? normalized : normalized.slice(index + 1);
}

/** File extension incl. the leading dot ('' when there is none). */
export function extName(_path: string): string
{
    const name = baseName(_path);
    const index = name.lastIndexOf('.');
    return index <= 0 ? '' : name.slice(index);
}

export type BinaryContent = ArrayBuffer | ArrayBufferView;

export interface VaultFileStats
{
    type: 'file' | 'folder';
    size: number;
    mtimeMs: number;
}

/** DataAdapter.writeBinary only accepts a standalone ArrayBuffer. */
function toArrayBuffer(_data: BinaryContent): ArrayBuffer
{
    // `instanceof ArrayBuffer` is not safe here: files dropped into Obsidian can
    // originate in another Electron window/realm. Such an ArrayBuffer still is a
    // perfectly valid buffer, but fails the local realm's instanceof check and
    // was consequently mistaken for an ArrayBufferView below. Accessing its
    // non-existent `.buffer` property then threw before DataAdapter saw the data.
    if (!ArrayBuffer.isView(_data))
        return _data;
    return _data.buffer.slice(_data.byteOffset, _data.byteOffset + _data.byteLength) as ArrayBuffer;
}

/**
 * Thin wrapper around Obsidian's DataAdapter with the few conveniences the rest
 * of the plugin needs (quiet deletes, recursive mkdir/copy, atomic writes).
 */
export class VaultFs
{
    constructor(private readonly adapter: DataAdapter) {}

    /** File metadata, or null when the path does not exist / cannot be read. */
    async stat(_path: string): Promise<VaultFileStats | null>
    {
        try
        {
            const stat = await this.adapter.stat(normalizeVaultPath(_path));
            if (!stat) return null;
            return { type: stat.type, size: stat.size, mtimeMs: stat.mtime };
        }
        catch
        {
            return null;
        }
    }

    exists(_path: string): Promise<boolean>
    {
        return this.adapter.exists(normalizeVaultPath(_path));
    }

    readText(_path: string): Promise<string>
    {
        return this.adapter.read(normalizeVaultPath(_path));
    }

    /** Raw bytes as a Buffer (callers rely on Buffer's readUInt32LE / base64). */
    async readBinary(_path: string): Promise<Buffer>
    {
        return Buffer.from(await this.adapter.readBinary(normalizeVaultPath(_path)));
    }

    writeText(_path: string, _text: string): Promise<void>
    {
        return this.adapter.write(normalizeVaultPath(_path), _text);
    }

    writeBinary(_path: string, _data: BinaryContent): Promise<void>
    {
        return this.adapter.writeBinary(normalizeVaultPath(_path), toArrayBuffer(_data));
    }

    /** Create a folder and every missing parent. */
    async mkdir(_path: string): Promise<void>
    {
        const normalized = normalizeVaultPath(_path);
        if (!normalized) return;
        let current = '';
        for (const segment of normalized.split('/'))
        {
            current = current ? `${current}/${segment}` : segment;
            if (await this.adapter.exists(current)) continue;
            try { await this.adapter.mkdir(current); }
            catch { /* created concurrently by another write */ }
        }
    }

    /** Delete a file; a missing file is not an error. */
    async remove(_path: string): Promise<void>
    {
        try { await this.adapter.remove(normalizeVaultPath(_path)); }
        catch { /* already gone */ }
    }

    /** Delete a folder and its content; a missing folder is not an error. */
    async removeDir(_path: string): Promise<void>
    {
        try { await this.adapter.rmdir(normalizeVaultPath(_path), true); }
        catch { /* already gone */ }
    }

    /** Recursively copy a folder's content into (a newly created) target folder. */
    async copyDir(_from: string, _to: string): Promise<void>
    {
        const from = normalizeVaultPath(_from);
        const to = normalizeVaultPath(_to);
        await this.mkdir(to);
        const listed = await this.adapter.list(from);
        for (const file of listed.files)
            await this.adapter.copy(file, joinPath(to, baseName(file)));
        for (const folder of listed.folders)
            await this.copyDir(folder, joinPath(to, baseName(folder)));
    }

    /**
     * Write via a temporary file and move it into place. A plain write leaves a
     * truncated file behind when it is interrupted (crash, cloud sync), which for
     * objects.json means the whole object graph is silently lost on the next load.
     *
     * Only for paths Obsidian does not index (e.g. inside a dot folder): the rename
     * makes Obsidian report an already existing target as deleted.
     */
    async writeAtomic(_path: string, _content: string | BinaryContent): Promise<void>
    {
        const target = normalizeVaultPath(_path);
        const tmpPath = `${target}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`;
        try
        {
            if (typeof _content === 'string')
                await this.writeText(tmpPath, _content);
            else
                await this.writeBinary(tmpPath, _content);

            try
            {
                await this.adapter.rename(tmpPath, target);
            }
            catch
            {
                // Some adapters refuse to rename onto an existing file; retry after
                // dropping the old one (no longer atomic, but still never truncating).
                await this.remove(target);
                await this.adapter.rename(tmpPath, target);
            }
        }
        catch (e)
        {
            await this.remove(tmpPath);
            throw e;
        }
    }
}
