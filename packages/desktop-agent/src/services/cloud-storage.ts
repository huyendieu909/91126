import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  DEFAULT_ZONE_ID,
  parseListFile,
  serializeListFile,
  type ListFileDocument,
  type ZonesRegistryDocument,
} from '@foldersync/shared';

export type TransferProgressCallback = (loadedBytes: number, totalBytes: number) => void;

export interface CloudStorageProvider {
  isReady(): Promise<boolean>;
  readRemoteListFile(zoneId?: string): Promise<ListFileDocument | null>;
  writeRemoteListFile(doc: ListFileDocument, zoneId?: string): Promise<string>;
  uploadFile(
    localFilePath: string,
    relativePath: string,
    existingDriveFileId?: string,
    zoneId?: string,
    onProgress?: TransferProgressCallback,
  ): Promise<string>;
  downloadFile(
    driveFileId: string,
    destinationPath: string,
    onProgress?: TransferProgressCallback,
  ): Promise<void>;
  deleteRemoteFile(driveFileId: string): Promise<void>;
  readZonesRegistry?(): Promise<ZonesRegistryDocument>;
  writeZonesRegistry?(doc: ZonesRegistryDocument): Promise<void>;
  ensureZoneFolder?(zoneId: string, zoneName: string): Promise<string>;
  deleteZoneData?(zoneId: string, driveFolderId?: string | null): Promise<void>;
}

/**
 * Bộ lưu trữ đám mây giả lập trong bộ nhớ (tuân thủ 100% chuẩn CloudStorageProvider của Google Drive)
 * Dùng cho kiểm thử tự động đồng bộ đa thiết bị (2-Node / 3-Node / Multi-Zone Sync Tests).
 */
export class InMemoryCloudProvider implements CloudStorageProvider {
  private readonly zoneListFiles = new Map<string, string>();
  private readonly blobs = new Map<string, Buffer>();
  private readonly blobZoneMap = new Map<string, string>();
  private zonesRegistry: ZonesRegistryDocument = {
    updatedAt: new Date(0).toISOString(),
    zones: [],
  };

  public async isReady(): Promise<boolean> {
    return true;
  }

  public async readRemoteListFile(zoneId = DEFAULT_ZONE_ID): Promise<ListFileDocument | null> {
    const md = this.zoneListFiles.get(zoneId);
    if (!md) {
      return null;
    }
    return parseListFile(md);
  }

  public async writeRemoteListFile(
    doc: ListFileDocument,
    zoneId = DEFAULT_ZONE_ID,
  ): Promise<string> {
    this.zoneListFiles.set(zoneId, serializeListFile(doc));
    return `mem_list_${zoneId}`;
  }

  public async uploadFile(
    localFilePath: string,
    _relativePath: string,
    existingDriveFileId?: string,
    zoneId = DEFAULT_ZONE_ID,
    onProgress?: TransferProgressCallback,
  ): Promise<string> {
    const content = await fs.readFile(localFilePath);
    const total = content.byteLength;
    onProgress?.(0, total);
    if (total > 0) {
      onProgress?.(Math.floor(total / 2), total);
    }
    const id =
      existingDriveFileId && existingDriveFileId !== '-' && this.blobs.has(existingDriveFileId)
        ? existingDriveFileId
        : `drive_${zoneId}_${crypto.randomUUID()}`;
    this.blobs.set(id, Buffer.from(content));
    this.blobZoneMap.set(id, zoneId);
    onProgress?.(total, total);
    return id;
  }

  public async downloadFile(
    driveFileId: string,
    destinationPath: string,
    onProgress?: TransferProgressCallback,
  ): Promise<void> {
    const buf = this.blobs.get(driveFileId);
    if (!buf) {
      throw new Error(`Remote file not found in cloud storage: ${driveFileId}`);
    }
    const total = buf.byteLength;
    onProgress?.(0, total);
    if (total > 0) {
      onProgress?.(Math.floor(total / 2), total);
    }
    await fs.mkdir(path.dirname(destinationPath), { recursive: true });
    await fs.writeFile(destinationPath, buf);
    onProgress?.(total, total);
  }

  public async deleteRemoteFile(driveFileId: string): Promise<void> {
    this.blobs.delete(driveFileId);
    this.blobZoneMap.delete(driveFileId);
  }

  public async readZonesRegistry(): Promise<ZonesRegistryDocument> {
    return JSON.parse(JSON.stringify(this.zonesRegistry)) as ZonesRegistryDocument;
  }

  public async writeZonesRegistry(doc: ZonesRegistryDocument): Promise<void> {
    this.zonesRegistry = JSON.parse(JSON.stringify(doc)) as ZonesRegistryDocument;
  }

  public async ensureZoneFolder(zoneId: string, _zoneName: string): Promise<string> {
    return `mem_folder_${zoneId}`;
  }

  public async deleteZoneData(zoneId: string): Promise<void> {
    if (!zoneId || zoneId === DEFAULT_ZONE_ID) return;
    this.zoneListFiles.delete(zoneId);
    for (const [blobId, zId] of [...this.blobZoneMap.entries()]) {
      if (zId === zoneId) {
        this.blobs.delete(blobId);
        this.blobZoneMap.delete(blobId);
      }
    }
  }

  public getStoredFileCount(zoneId?: string): number {
    if (!zoneId) {
      return this.blobs.size;
    }
    let count = 0;
    for (const z of this.blobZoneMap.values()) {
      if (z === zoneId) count += 1;
    }
    return count;
  }
}
