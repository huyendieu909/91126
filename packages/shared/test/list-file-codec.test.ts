import { describe, it, expect } from 'vitest';
import {
  computeZoneDeleteQuorum,
  diffListFiles,
  evaluateMassDeleteGuard,
  parseListFile,
  parseZonesRegistry,
  serializeListFile,
  serializeZonesRegistry,
  type FileIndexEntry,
  type ListFileDocument,
} from '../src/index.js';

describe('ListFileCodec (serialize, parse & diff)', () => {
  it('serializes and parses list-file.md accurately (round-trip)', () => {
    const doc: ListFileDocument = {
      lastUpdatedAt: '2026-11-09T17:20:00.000Z',
      updatedByDevice: 'Linux-PC',
      revision: 7,
      entries: [
        {
          relativePath: 'notes/todo.txt',
          sha256: '8f434346648f6b96df89dda901c5176b',
          size: 1024,
          modifiedAt: '2026-11-09T17:19:00.000Z',
          status: 'ACTIVE',
          updatedBy: 'Android-Phone',
          driveFileId: 'drive_123',
        },
        {
          relativePath: 'docs/ke-hoach.pdf',
          sha256: 'e3b0c44298fc1c149afbf4c8996fb924',
          size: 245120,
          modifiedAt: '2026-11-09T17:15:00.000Z',
          status: 'ACTIVE',
          updatedBy: 'Linux-PC',
          driveFileId: 'drive_456',
        },
        {
          relativePath: 'old/deleted-file.docx',
          sha256: '-',
          size: 0,
          modifiedAt: '2026-11-09T17:10:00.000Z',
          status: 'DELETED',
          updatedBy: 'Windows-PC',
          driveFileId: '-',
        },
      ],
    };

    const markdown = serializeListFile(doc);
    expect(markdown).toContain('# 📋 Danh Sách File Đồng Bộ (FolderSync Index)');
    expect(markdown).toContain('`docs/ke-hoach.pdf`');

    const parsed = parseListFile(markdown);
    expect(parsed.lastUpdatedAt).toBe(doc.lastUpdatedAt);
    expect(parsed.updatedByDevice).toBe('Linux-PC');
    expect(parsed.revision).toBe(7);
    expect(parsed.entries).toHaveLength(3);
    // Sorted alphabetically by relativePath
    expect(parsed.entries[0].relativePath).toBe('docs/ke-hoach.pdf');
    expect(parsed.entries[1].relativePath).toBe('notes/todo.txt');
    expect(parsed.entries[2].status).toBe('DELETED');
  });

  it('diffs local entries against remote list-file.md accurately (download, upload, delete, conflict)', () => {
    const baseline = {
      'same.txt': 'hash_same',
      'remote_edited.txt': 'hash_v1',
      'local_edited.txt': 'hash_v1',
      'conflict.txt': 'hash_v1',
      'deleted_on_remote.txt': 'hash_del',
    };

    const localEntries: FileIndexEntry[] = [
      {
        relativePath: 'same.txt',
        sha256: 'hash_same',
        size: 10,
        modifiedAt: '2026-11-09T10:00:00.000Z',
        status: 'ACTIVE',
        updatedBy: 'Linux-PC',
        driveFileId: 'id_same',
      },
      {
        relativePath: 'remote_edited.txt',
        sha256: 'hash_v1',
        size: 10,
        modifiedAt: '2026-11-09T10:00:00.000Z',
        status: 'ACTIVE',
        updatedBy: 'Linux-PC',
        driveFileId: 'id_rem',
      },
      {
        relativePath: 'local_edited.txt',
        sha256: 'hash_v2_local',
        size: 20,
        modifiedAt: '2026-11-09T12:00:00.000Z',
        status: 'ACTIVE',
        updatedBy: 'Linux-PC',
        driveFileId: 'id_loc',
      },
      {
        relativePath: 'new_local.txt',
        sha256: 'hash_new_local',
        size: 15,
        modifiedAt: '2026-11-09T12:05:00.000Z',
        status: 'ACTIVE',
        updatedBy: 'Linux-PC',
        driveFileId: '-',
      },
      {
        relativePath: 'conflict.txt',
        sha256: 'hash_local_conflict',
        size: 30,
        modifiedAt: '2026-11-09T13:00:00.000Z',
        status: 'ACTIVE',
        updatedBy: 'Linux-PC',
        driveFileId: 'id_conf',
      },
      {
        relativePath: 'deleted_on_remote.txt',
        sha256: 'hash_del',
        size: 12,
        modifiedAt: '2026-11-09T09:00:00.000Z',
        status: 'ACTIVE',
        updatedBy: 'Linux-PC',
        driveFileId: 'id_del',
      },
    ];

    const remoteDoc: ListFileDocument = {
      lastUpdatedAt: '2026-11-09T14:00:00.000Z',
      updatedByDevice: 'Windows-PC',
      revision: 3,
      entries: [
        {
          relativePath: 'same.txt',
          sha256: 'hash_same',
          size: 10,
          modifiedAt: '2026-11-09T10:00:00.000Z',
          status: 'ACTIVE',
          updatedBy: 'Linux-PC',
          driveFileId: 'id_same',
        },
        {
          relativePath: 'remote_edited.txt',
          sha256: 'hash_v2_remote',
          size: 25,
          modifiedAt: '2026-11-09T12:30:00.000Z',
          status: 'ACTIVE',
          updatedBy: 'Windows-PC',
          driveFileId: 'id_rem_v2',
        },
        {
          relativePath: 'local_edited.txt',
          sha256: 'hash_v1',
          size: 10,
          modifiedAt: '2026-11-09T10:00:00.000Z',
          status: 'ACTIVE',
          updatedBy: 'Linux-PC',
          driveFileId: 'id_loc',
        },
        {
          relativePath: 'new_remote.txt',
          sha256: 'hash_new_remote',
          size: 50,
          modifiedAt: '2026-11-09T12:40:00.000Z',
          status: 'ACTIVE',
          updatedBy: 'Windows-PC',
          driveFileId: 'id_new_rem',
        },
        {
          relativePath: 'conflict.txt',
          sha256: 'hash_remote_conflict',
          size: 35,
          modifiedAt: '2026-11-09T14:00:00.000Z', // Newer than local
          status: 'ACTIVE',
          updatedBy: 'Windows-PC',
          driveFileId: 'id_conf_rem',
        },
        {
          relativePath: 'deleted_on_remote.txt',
          sha256: '-',
          size: 0,
          modifiedAt: '2026-11-09T13:30:00.000Z',
          status: 'DELETED',
          updatedBy: 'Windows-PC',
          driveFileId: '-',
        },
      ],
    };

    const diff = diffListFiles(localEntries, remoteDoc, baseline);

    expect(diff.toDownload.map((e) => e.relativePath)).toEqual([
      'new_remote.txt',
      'remote_edited.txt',
    ]);
    expect(diff.toUpload.map((e) => e.relativePath)).toEqual([
      'local_edited.txt',
      'new_local.txt',
    ]);
    expect(diff.toDeleteLocally.map((e) => e.relativePath)).toEqual(['deleted_on_remote.txt']);
    expect(diff.conflicts).toHaveLength(1);
    expect(diff.conflicts[0].relativePath).toBe('conflict.txt');
    expect(diff.conflicts[0].winner).toBe('REMOTE');
  });

  it('computes 2/3 delete quorum and preserves deleteVotes in zones-registry serialization', () => {
    expect(computeZoneDeleteQuorum(['A'], ['A'])).toMatchObject({
      memberCount: 1,
      voteCount: 1,
      requiredVotes: 1,
      reached: true,
    });
    expect(computeZoneDeleteQuorum(['A', 'B'], ['A'])).toMatchObject({
      memberCount: 2,
      voteCount: 1,
      requiredVotes: 2,
      reached: false,
    });
    expect(computeZoneDeleteQuorum(['A', 'B'], ['A', 'B'])).toMatchObject({
      memberCount: 2,
      voteCount: 2,
      requiredVotes: 2,
      reached: true,
    });
    // Phieu cua 'Ghost' (khong con trong memberDevices) bi loai bo
    expect(computeZoneDeleteQuorum(['A', 'B', 'C'], ['A', 'Ghost'])).toMatchObject({
      memberCount: 3,
      validVotes: ['A'],
      voteCount: 1,
      requiredVotes: 2,
      reached: false,
    });
    expect(computeZoneDeleteQuorum(['A', 'B', 'C'], ['A', 'C'])).toMatchObject({
      memberCount: 3,
      voteCount: 2,
      requiredVotes: 2,
      reached: true,
    });
    expect(computeZoneDeleteQuorum(['A', 'B', 'C', 'D'], ['A', 'B'])).toMatchObject({
      requiredVotes: 3,
      reached: false,
    });

    const regJson = serializeZonesRegistry({
      updatedAt: '2026-11-19T10:00:00.000Z',
      zones: [
        {
          zoneId: 'zone-work',
          zoneName: 'Work',
          driveFolderId: 'fld_1',
          listFileDriveId: null,
          createdAt: '2026-11-19T09:00:00.000Z',
          createdBy: 'Linux-PC',
          memberDevices: ['Linux-PC', 'Windows-PC', 'Android-Phone'],
          deleteVotes: ['Linux-PC', 'Linux-PC'],
        },
      ],
    });
    const reparsed = parseZonesRegistry(regJson);
    expect(reparsed.zones[0].deleteVotes).toEqual(['Linux-PC']);
  });

  it('uses baselineHashes in Case 1 when local list-file.md is deleted along with files, and preserves newer remote edits', () => {
    const baseline = {
      'deleted_local_with_list.txt': 'hash_1',
      'edited_remotely.txt': 'hash_2_old',
    };
    const remoteDoc: ListFileDocument = {
      lastUpdatedAt: '2026-11-20T09:00:00.000Z',
      updatedByDevice: 'Windows-PC',
      revision: 5,
      entries: [
        {
          relativePath: 'deleted_local_with_list.txt',
          sha256: 'hash_1',
          size: 100,
          modifiedAt: '2026-11-20T08:00:00.000Z',
          status: 'ACTIVE',
          updatedBy: 'Linux-PC',
          driveFileId: '-',
        },
        {
          relativePath: 'edited_remotely.txt',
          sha256: 'hash_2_newer',
          size: 120,
          modifiedAt: '2026-11-20T09:00:00.000Z',
          status: 'ACTIVE',
          updatedBy: 'Windows-PC',
          driveFileId: 'drive_2',
        },
        {
          relativePath: 'brand_new_remote.txt',
          sha256: 'hash_3',
          size: 80,
          modifiedAt: '2026-11-20T09:00:00.000Z',
          status: 'ACTIVE',
          updatedBy: 'Windows-PC',
          driveFileId: 'drive_3',
        },
      ],
    };

    // localEntries is empty (e.g., list-file.md was deleted alongside the files)
    const diff = diffListFiles([], remoteDoc, baseline);
    expect(diff.toMarkDeletedRemotely.map((e) => e.relativePath)).toEqual([
      'deleted_local_with_list.txt',
    ]);
    expect(diff.toDownload.map((e) => e.relativePath)).toEqual([
      'brand_new_remote.txt',
      'edited_remotely.txt',
    ]);
  });

  it('evaluates evaluateMassDeleteGuard thresholds accurately for full wipe + new files and >= 80% ratio', () => {
    const makeEntry = (relativePath: string): FileIndexEntry => ({
      relativePath,
      sha256: `h_${relativePath}`,
      size: 10,
      modifiedAt: '2026-11-20T09:00:00.000Z',
      status: 'ACTIVE',
      updatedBy: 'Linux-PC',
      driveFileId: '-',
    });
    const makeDeleted = (relativePath: string): FileIndexEntry => ({
      relativePath,
      sha256: '-',
      size: 0,
      modifiedAt: '2026-11-20T09:05:00.000Z',
      status: 'DELETED',
      updatedBy: 'Linux-PC',
      driveFileId: '-',
    });

    // Deleting 1/2 files does not trigger (below minBaselineForFullWipe = 3)
    const smallEval = evaluateMassDeleteGuard({
      baselineHashes: { 'a.txt': 'h1', 'b.txt': 'h2' },
      diff: {
        toDownload: [],
        toUpload: [],
        toDeleteLocally: [],
        toMarkDeletedRemotely: [makeDeleted('a.txt')],
        conflicts: [],
      },
    });
    expect(smallEval.triggered).toBe(false);

    // Full wipe of 3/3 baseline files + copying 2 new files triggers guard cleanly
    const wipeAndAddEval = evaluateMassDeleteGuard({
      baselineHashes: { '1.txt': 'h1', '2.txt': 'h2', '3.txt': 'h3' },
      diff: {
        toDownload: [],
        toUpload: [makeEntry('new1.txt'), makeEntry('new2.txt')],
        toDeleteLocally: [],
        toMarkDeletedRemotely: [
          makeDeleted('1.txt'),
          makeDeleted('2.txt'),
          makeDeleted('3.txt'),
        ],
        conflicts: [],
      },
    });
    expect(wipeAndAddEval.triggered).toBe(true);
    expect(wipeAndAddEval.baselineCount).toBe(3);
    expect(wipeAndAddEval.missingCount).toBe(3);
    expect(wipeAndAddEval.addedCount).toBe(2);

    // 4/5 = 80% triggers
    const ratio80Eval = evaluateMassDeleteGuard({
      baselineHashes: { '1': 'a', '2': 'b', '3': 'c', '4': 'd', '5': 'e' },
      diff: {
        toDownload: [],
        toUpload: [],
        toDeleteLocally: [],
        toMarkDeletedRemotely: [
          makeDeleted('1'),
          makeDeleted('2'),
          makeDeleted('3'),
          makeDeleted('4'),
        ],
        conflicts: [],
      },
    });
    expect(ratio80Eval.triggered).toBe(true);

    // 3/5 = 60% does NOT trigger
    const ratio60Eval = evaluateMassDeleteGuard({
      baselineHashes: { '1': 'a', '2': 'b', '3': 'c', '4': 'd', '5': 'e' },
      diff: {
        toDownload: [],
        toUpload: [],
        toDeleteLocally: [],
        toMarkDeletedRemotely: [makeDeleted('1'), makeDeleted('2'), makeDeleted('3')],
        conflicts: [],
      },
    });
    expect(ratio60Eval.triggered).toBe(false);
  });

  it('preserves lanAuthSecret and normalizes lanPeers in zones-registry serialization', () => {
    const raw = serializeZonesRegistry({
      updatedAt: '2026-11-26T10:00:00.000Z',
      lanAuthSecret: '  secret-lan-token-123  ',
      lanPeers: [
        {
          deviceName: 'Linux-PC',
          endpoints: ['http://192.168.1.10:8384/', 'http://192.168.1.10:8384'],
          zoneIds: ['default-zone', 'zone-work', 'default-zone'],
          updatedAt: '2026-11-26T10:00:00.000Z',
        },
        {
          deviceName: '',
          endpoints: ['http://192.168.1.20:8384'],
          zoneIds: ['default-zone'],
          updatedAt: '2026-11-26T10:00:00.000Z',
        },
      ],
      zones: [],
    });

    const parsed = parseZonesRegistry(raw);
    expect(parsed.lanAuthSecret).toBe('secret-lan-token-123');
    expect(parsed.lanPeers).toEqual([
      {
        deviceName: 'Linux-PC',
        endpoints: ['http://192.168.1.10:8384'],
        zoneIds: ['default-zone', 'zone-work'],
        updatedAt: '2026-11-26T10:00:00.000Z',
      },
    ]);
  });

  it('Task 7.9: never lets stale local DELETED tombstone without matching baseHash delete a newly restored file with older mtime', () => {
    const localEntries: FileIndexEntry[] = [
      {
        relativePath: '1000049169.jpg',
        sha256: '-',
        size: 0,
        modifiedAt: '2026-12-21T04:33:31.207Z',
        status: 'DELETED',
        updatedBy: 'quyhx',
        driveFileId: '-',
      },
    ];

    const remoteDoc: ListFileDocument = {
      lastUpdatedAt: '2026-12-21T08:00:29.991Z',
      updatedByDevice: 'quyhx',
      revision: 56,
      entries: [
        {
          relativePath: '1000049169.jpg',
          sha256: 'hash_photo_9169',
          size: 963153,
          modifiedAt: '2026-11-26T10:41:33.828Z', // Older EXIF/Linux mv mtime
          status: 'ACTIVE',
          updatedBy: 'quyhx',
          driveFileId: 'drive_9169',
          syncedDevices: ['quyhx'],
        },
      ],
    };

    // Máy Iqoo không có baseHash cho 1000049169.jpg vì trước đó đã đồng bộ xóa xong rồi
    const diff = diffListFiles(localEntries, remoteDoc, {});
    expect(diff.toMarkDeletedRemotely).toEqual([]);
    expect(diff.toDownload.map((e) => e.relativePath)).toEqual(['1000049169.jpg']);
  });

  it('Task 7.9: Case 4 propagates DELETED only when baseHash matches remote sha256, otherwise downloads newer remote file', () => {
    const localDeleted: FileIndexEntry[] = [
      {
        relativePath: 'matching.txt',
        sha256: '-',
        size: 0,
        modifiedAt: '2026-12-21T04:33:31Z',
        status: 'DELETED',
        updatedBy: 'PC-A',
        driveFileId: '-',
      },
      {
        relativePath: 'updated-remotely.txt',
        sha256: '-',
        size: 0,
        modifiedAt: '2026-12-21T04:33:31Z',
        status: 'DELETED',
        updatedBy: 'PC-A',
        driveFileId: '-',
      },
    ];
    const remoteDoc: ListFileDocument = {
      lastUpdatedAt: '2026-12-21T05:00:00Z',
      updatedByDevice: 'PC-B',
      revision: 10,
      entries: [
        {
          relativePath: 'matching.txt',
          sha256: 'hash_v1',
          size: 10,
          modifiedAt: '2026-12-21T05:00:00Z',
          status: 'ACTIVE',
          updatedBy: 'PC-B',
          driveFileId: 'd1',
        },
        {
          relativePath: 'updated-remotely.txt',
          sha256: 'hash_v2',
          size: 20,
          modifiedAt: '2026-12-20T01:00:00Z',
          status: 'ACTIVE',
          updatedBy: 'PC-B',
          driveFileId: 'd2',
        },
      ],
    };
    const diff = diffListFiles(localDeleted, remoteDoc, {
      'matching.txt': 'hash_v1',
      'updated-remotely.txt': 'hash_v1',
    });
    expect(diff.toMarkDeletedRemotely.map((e) => e.relativePath)).toEqual(['matching.txt']);
    expect(diff.toDownload.map((e) => e.relativePath)).toEqual(['updated-remotely.txt']);
  });
});
