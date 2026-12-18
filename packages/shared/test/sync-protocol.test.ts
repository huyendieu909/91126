import { describe, it, expect } from 'vitest';
import {
  formatLowDiskTelegramAlert,
  mergeRemoteZonesIntoLocal,
  orderLanPeersForFile,
  planEphemeralRelayCleanup,
  reconcileLocalDeviceAcks,
  runWithConcurrency,
} from '../src/sync-protocol.js';
import type { FileIndexEntry, LocalZoneBinding, ReachableLanPeer } from '../src/types.js';

describe('sync-protocol shared helpers', () => {
  it('runWithConcurrency processes all items within concurrency limit', async () => {
    let active = 0;
    let maxActive = 0;
    const out: number[] = [];
    await runWithConcurrency([1, 2, 3, 4, 5], 2, async (n) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 5));
      out.push(n * 2);
      active -= 1;
    });
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(out.sort((a, b) => a - b)).toEqual([2, 4, 6, 8, 10]);
  });

  it('reconcileLocalDeviceAcks records ACK for matching ACTIVE and missing DELETED entries', () => {
    const remoteEntries: FileIndexEntry[] = [
      {
        relativePath: 'a.txt',
        status: 'ACTIVE',
        sha256: 'hash-a',
        size: 10,
        modifiedAt: '2026-01-01T00:00:00Z',
        updatedBy: 'PC-1',
        driveFileId: 'id-a',
        syncedDevices: ['PC-1'],
      },
      {
        relativePath: 'b.txt',
        status: 'DELETED',
        sha256: '-',
        size: 0,
        modifiedAt: '2026-01-01T00:00:00Z',
        updatedBy: 'PC-1',
        driveFileId: '-',
        syncedDevices: ['PC-1'],
      },
    ];
    const localActiveMap = new Map<string, FileIndexEntry>([
      ['a.txt', { ...remoteEntries[0], updatedBy: 'Phone' }],
    ]);

    const { finalEntriesMap, syncedDevicesAckChanged } = reconcileLocalDeviceAcks(
      remoteEntries,
      localActiveMap,
      'Phone',
    );
    expect(syncedDevicesAckChanged).toBe(true);
    expect(finalEntriesMap.get('a.txt')?.syncedDevices).toEqual(['PC-1', 'Phone']);
    expect(finalEntriesMap.get('b.txt')?.syncedDevices).toEqual(['PC-1', 'Phone']);
  });

  it('planEphemeralRelayCleanup purges Drive blobs and DELETED tombstones when all >=2 devices ACK', () => {
    const entries: FileIndexEntry[] = [
      {
        relativePath: 'done.txt',
        status: 'ACTIVE',
        sha256: 'h1',
        size: 5,
        modifiedAt: '2026-01-01T00:00:00Z',
        updatedBy: 'PC-1',
        driveFileId: 'blob-1',
        syncedDevices: ['PC-1', 'Phone'],
      },
      {
        relativePath: 'gone.txt',
        status: 'DELETED',
        sha256: '-',
        size: 0,
        modifiedAt: '2026-01-01T00:00:00Z',
        updatedBy: 'PC-1',
        driveFileId: '-',
        syncedDevices: ['PC-1', 'Phone'],
      },
      {
        relativePath: 'pending.txt',
        status: 'ACTIVE',
        sha256: 'h2',
        size: 5,
        modifiedAt: '2026-01-01T00:00:00Z',
        updatedBy: 'PC-1',
        driveFileId: 'blob-2',
        syncedDevices: ['PC-1'],
      },
    ];

    const plan = planEphemeralRelayCleanup(entries, ['PC-1', 'Phone']);
    expect(plan.relayBlobsToDelete).toEqual([{ relativePath: 'done.txt', driveFileId: 'blob-1' }]);
    expect(plan.purgedTombstonePaths).toEqual(['gone.txt']);
    expect(plan.updatedEntries.map((e) => `${e.relativePath}:${e.driveFileId}`)).toEqual([
      'done.txt:-',
      'pending.txt:blob-2',
    ]);
  });

  it('orderLanPeersForFile prioritizes updatedBy, then syncedDevices, then lowest latency', () => {
    const peers: ReachableLanPeer[] = [
      { deviceName: 'Other-Fast', endpoint: 'http://10.0.0.2:8384', latencyMs: 5, zoneIds: ['z'] },
      { deviceName: 'Synced-Slow', endpoint: 'http://10.0.0.3:8384', latencyMs: 50, zoneIds: ['z'] },
      { deviceName: 'Owner', endpoint: 'http://10.0.0.4:8384', latencyMs: 100, zoneIds: ['z'] },
    ];
    const ordered = orderLanPeersForFile(peers, {
      updatedBy: 'Owner',
      syncedDevices: ['Owner', 'Synced-Slow'],
    });
    expect(ordered.map((p) => p.deviceName)).toEqual(['Owner', 'Synced-Slow', 'Other-Fast']);
  });

  it('mergeRemoteZonesIntoLocal updates metadata, adds new zones, and removes deleted non-default zones', () => {
    const localZones: LocalZoneBinding[] = [
      {
        zoneId: 'default-zone',
        zoneName: 'Default',
        joined: true,
        localFolderPath: '/sync/default',
        driveFolderId: 'df',
        listFileDriveId: null,
        lastSyncedRevision: 1,
        lastSyncedAt: null,
        memberDevices: ['PC'],
      },
      {
        zoneId: 'old-zone',
        zoneName: 'Old',
        joined: true,
        localFolderPath: '/sync/old',
        driveFolderId: 'oz',
        listFileDriveId: null,
        lastSyncedRevision: 1,
        lastSyncedAt: null,
        memberDevices: ['PC'],
      },
    ];

    const res = mergeRemoteZonesIntoLocal({
      localZones,
      remoteZones: [
        {
          zoneId: 'default-zone',
          zoneName: 'Default',
          createdAt: '2026-01-01T00:00:00Z',
          createdBy: 'PC',
          memberDevices: ['PC', 'Phone'],
          driveFolderId: 'df',
          lastRevision: 2,
        },
        {
          zoneId: 'new-zone',
          zoneName: 'New',
          createdAt: '2026-01-01T00:00:00Z',
          createdBy: 'Phone',
          memberDevices: ['Phone'],
          driveFolderId: 'nz',
          lastRevision: 0,
        },
      ],
      hasRemoteRegistry: true,
      activeZoneId: 'old-zone',
    });

    expect(res.changed).toBe(true);
    expect(res.activeZoneDeleted).toBe(true);
    expect(res.deletedZoneIds).toEqual(['old-zone']);
    expect(res.zones.map((z) => z.zoneId)).toEqual(['default-zone', 'new-zone']);
    expect(res.zones[0].memberDevices).toEqual(['PC', 'Phone']);
  });

  it('formatLowDiskTelegramAlert includes disk metrics and blocked paths preview', () => {
    const msg = formatLowDiskTelegramAlert({
      deviceName: 'Android-Phone',
      isMobile: true,
      zoneName: 'Photos',
      availableBytes: 50 * 1024 * 1024,
      requiredBytes: 150 * 1024 * 1024,
      blockedPaths: ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg'],
    });
    expect(msg).toContain('Cảnh Báo Đầy Bộ Nhớ');
    expect(msg).toContain('50 MB');
    expect(msg).toContain('150 MB');
    expect(msg).toContain('(+1 file khác)');
  });
});
