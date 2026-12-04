/**
 * Dịch vụ hỗ trợ phát hiện thiết bị cùng mạng LAN và truyền tải file trực tiếp qua HTTP nội bộ
 * (LAN Direct Transfer), giúp tăng tốc độ đồng bộ và tránh tốn băng thông Google Drive khi cùng Wi-Fi/LAN.
 */
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { LanPeerInfo, ReachableLanPeer } from '@foldersync/shared';
import type { TransferProgressCallback } from './cloud-storage.js';

/** Tên HTTP header dùng để xác thực các yêu cầu truyền file trực tiếp trong mạng LAN */
export const LAN_AUTH_HEADER = 'x-foldersync-lan-token';

/**
 * So sánh token bí mật theo thời gian hằng số (`timingSafeEqual`) để chống timing attack.
 */
export function timingSafeTokenEqual(expected: string | null | undefined, provided: string | null | undefined): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(expected, 'utf-8');
  const b = Buffer.from(provided, 'utf-8');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Nối đường dẫn tương đối vào `rootDir` một cách an toàn, chặn tuyệt đối path traversal (`../`).
 */
export function safeJoinInside(rootDir: string, relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const resolvedRoot = path.resolve(rootDir);
  const target = path.resolve(resolvedRoot, ...normalized.split('/'));
  if (target !== resolvedRoot && !target.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error('Đường dẫn file không hợp lệ.');
  }
  return target;
}

/** Kiểm tra tên card mạng có phải giao diện ảo (Docker/VPN/Bridge/VMware/Tailscale) để tránh công bố nhầm */
function isVirtualInterfaceName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.startsWith('docker') ||
    lower.startsWith('veth') ||
    lower.startsWith('br-') ||
    lower.startsWith('virbr') ||
    lower.startsWith('vmnet') ||
    lower.startsWith('vboxnet') ||
    lower.startsWith('tun') ||
    lower.startsWith('tap') ||
    lower.startsWith('wg') ||
    lower.startsWith('zt') ||
    lower.startsWith('cni') ||
    lower.startsWith('flannel') ||
    lower.startsWith('podman') ||
    lower.startsWith('kube') ||
    lower.startsWith('lxc') ||
    lower.startsWith('lxd') ||
    lower.startsWith('utun') ||
    lower.startsWith('tailscale') ||
    lower.includes('virtual') ||
    lower.includes('vmware') ||
    lower.includes('vbox')
  );
}

/** Kiểm tra địa chỉ IPv4 có thuộc dải mạng nội bộ RFC1918 */
function isPrivateRfc1918Ipv4(ip: string): boolean {
  if (ip.startsWith('192.168.') || ip.startsWith('10.')) return true;
  if (ip.startsWith('172.')) {
    const second = Number.parseInt(ip.split('.')[1] || '0', 10);
    return second >= 16 && second <= 31;
  }
  return false;
}

/** Kiểm tra địa chỉ IPv4 có thuộc dải CGNAT / Tailscale `100.64.0.0/10` */
function isCgnatIpv4(ip: string): boolean {
  if (!ip.startsWith('100.')) return false;
  const second = Number.parseInt(ip.split('.')[1] || '0', 10);
  return second >= 64 && second <= 127;
}

/**
 * Thu thập danh sách địa chỉ HTTP LAN (`http://<ip>:<port>`) đang hoạt động trên máy hiện tại.
 * Chỉ công bố các IP nội bộ RFC1918 từ card mạng vật lý (Wi-Fi/Ethernet) nếu có, tránh lộ card ảo Docker/VMware/Tailscale.
 */
export function getLocalLanEndpoints(port: number | null, overrideEndpoints?: string[]): string[] {
  if (overrideEndpoints && overrideEndpoints.length > 0) {
    return Array.from(
      new Set(overrideEndpoints.map((ep) => ep.trim().replace(/\/+$/, '')).filter(Boolean)),
    );
  }
  if (!port || port <= 0) {
    return [];
  }

  const ifaces = os.networkInterfaces();
  const physicalPrivate: Array<{ endpoint: string; score: number }> = [];
  const fallbackOthers: Array<{ endpoint: string; score: number }> = [];

  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (addr.address.startsWith('127.') || addr.address.startsWith('169.254.')) continue;

      const isVirt = isVirtualInterfaceName(name);
      const isRfc1918 = isPrivateRfc1918Ipv4(addr.address);
      const isCgnat = isCgnatIpv4(addr.address);

      if (!isVirt && isRfc1918 && !isCgnat) {
        const score = addr.address.startsWith('192.168.') ? 20 : 15;
        physicalPrivate.push({ endpoint: `http://${addr.address}:${port}`, score });
      } else {
        const score = (isVirt ? 0 : 5) + (isRfc1918 ? 3 : 0) + (isCgnat ? -2 : 0);
        fallbackOthers.push({ endpoint: `http://${addr.address}:${port}`, score });
      }
    }
  }

  const chosen = physicalPrivate.length > 0 ? physicalPrivate : fallbackOthers;
  chosen.sort((a, b) => b.score - a.score || a.endpoint.localeCompare(b.endpoint));
  return Array.from(new Set(chosen.map((c) => c.endpoint)));
}

/**
 * Dò song song tất cả các thiết bị đồng bộ trong `lanPeers` qua endpoint `/api/lan/ping`.
 * Trả về danh sách máy đang cùng mạng LAN kèm độ trễ (`latencyMs`), giữ endpoint nhanh nhất cho mỗi máy.
 */
export async function probeLanPeers(params: {
  selfDeviceName: string;
  peers: LanPeerInfo[];
  lanAuthSecret: string | null;
  timeoutMs?: number;
}): Promise<ReachableLanPeer[]> {
  const { selfDeviceName, peers, lanAuthSecret, timeoutMs = 700 } = params;
  if (!lanAuthSecret || peers.length === 0) {
    return [];
  }

  const checks: Array<Promise<ReachableLanPeer | null>> = [];

  for (const peer of peers) {
    if (!peer.deviceName || peer.deviceName === selfDeviceName) continue;
    for (const rawEndpoint of peer.endpoints) {
      const endpoint = rawEndpoint.trim().replace(/\/+$/, '');
      if (!endpoint) continue;

      checks.push(
        (async (): Promise<ReachableLanPeer | null> => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          const startedAt = Date.now();
          try {
            const res = await fetch(`${endpoint}/api/lan/ping`, {
              method: 'GET',
              headers: { [LAN_AUTH_HEADER]: lanAuthSecret },
              signal: controller.signal,
            });
            if (!res.ok) return null;
            const data = (await res.json()) as {
              ok?: boolean;
              deviceName?: string;
              zoneIds?: string[];
            };
            if (!data.ok || !data.deviceName || data.deviceName === selfDeviceName) {
              return null;
            }
            const latencyMs = Math.max(1, Date.now() - startedAt);
            const zoneIds = Array.isArray(data.zoneIds)
              ? data.zoneIds.map(String)
              : peer.zoneIds;
            return {
              deviceName: data.deviceName,
              endpoint,
              latencyMs,
              zoneIds,
            };
          } catch {
            return null;
          } finally {
            clearTimeout(timer);
          }
        })(),
      );
    }
  }

  const settled = await Promise.all(checks);
  const bestByDevice = new Map<string, ReachableLanPeer>();
  for (const item of settled) {
    if (!item) continue;
    const prev = bestByDevice.get(item.deviceName);
    if (!prev || item.latencyMs < prev.latencyMs) {
      bestByDevice.set(item.deviceName, item);
    }
  }

  return [...bestByDevice.values()].sort((a, b) => a.latencyMs - b.latencyMs);
}

/**
 * Tải file trực tiếp từ máy đồng bộ cùng mạng LAN theo luồng stream ghi ra ổ đĩa,
 * dùng idle timeout (chỉ hủy khi quá `idleTimeoutMs` không nhận thêm byte) để truyền an toàn file nhiều GB.
 */
export async function downloadFileFromLanPeer(params: {
  endpoint: string;
  lanAuthSecret: string;
  zoneId: string;
  relativePath: string;
  destinationPath: string;
  expectedSha256?: string;
  onProgress?: TransferProgressCallback;
  idleTimeoutMs?: number;
}): Promise<{ sha256: string; size: number }> {
  const {
    endpoint,
    lanAuthSecret,
    zoneId,
    relativePath,
    destinationPath,
    expectedSha256,
    onProgress,
    idleTimeoutMs = 15_000,
  } = params;

  const base = endpoint.replace(/\/+$/, '');
  const url = `${base}/api/lan/file?zoneId=${encodeURIComponent(zoneId)}&path=${encodeURIComponent(relativePath)}`;

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const resetIdleTimer = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), idleTimeoutMs);
  };
  const clearIdleTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  resetIdleTimer();
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: { [LAN_AUTH_HEADER]: lanAuthSecret },
      signal: controller.signal,
    });
  } catch (err) {
    clearIdleTimer();
    throw err;
  }

  if (!res.ok) {
    clearIdleTimer();
    throw new Error(`LAN download failed (${res.status}): ${await res.text().catch(() => '')}`);
  }

  resetIdleTimer();
  const headerLen = Number(res.headers.get('content-length') || 0);
  const totalBytes = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : 0;
  onProgress?.(0, totalBytes);

  await fs.mkdir(path.dirname(destinationPath), { recursive: true });
  const fh = await fs.open(destinationPath, 'w');
  const hash = crypto.createHash('sha256');
  let loaded = 0;

  try {
    if (res.body) {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        resetIdleTimer();
        if (value && value.byteLength > 0) {
          const buf = Buffer.from(value);
          await fh.write(buf);
          hash.update(buf);
          loaded += buf.byteLength;
          onProgress?.(loaded, totalBytes > 0 ? totalBytes : loaded);
        }
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      resetIdleTimer();
      await fh.write(buf);
      hash.update(buf);
      loaded = buf.byteLength;
      onProgress?.(loaded, totalBytes > 0 ? totalBytes : loaded);
    }
  } catch (err) {
    await fh.close().catch(() => undefined);
    await fs.rm(destinationPath, { force: true }).catch(() => undefined);
    clearIdleTimer();
    throw err;
  }
  clearIdleTimer();
  await fh.close();

  const actualSha = hash.digest('hex');
  if (expectedSha256 && expectedSha256 !== '-' && actualSha !== expectedSha256) {
    await fs.rm(destinationPath, { force: true }).catch(() => undefined);
    throw new Error(
      `Kiểm tra toàn vẹn LAN thất bại cho "${relativePath}" (SHA-256 không khớp).`,
    );
  }

  return { sha256: actualSha, size: loaded };
}

/**
 * Đẩy file trực tiếp từ ổ đĩa tới máy đồng bộ cùng mạng LAN qua HTTP stream (`node:http`/`node:https`),
 * có idle timeout chống treo kết nối và trả về `conflict: true` nếu máy nhận báo `409` để fallback sang xử lý xung đột trên Cloud.
 */
export async function uploadFileToLanPeer(params: {
  endpoint: string;
  lanAuthSecret: string;
  zoneId: string;
  relativePath: string;
  localFilePath: string;
  sha256: string;
  baseSha256?: string;
  modifiedAt: string;
  updatedBy: string;
  onProgress?: TransferProgressCallback;
  idleTimeoutMs?: number;
}): Promise<{ ok: boolean; conflict?: boolean; diskFull?: boolean; sha256?: string; size?: number }> {
  const {
    endpoint,
    lanAuthSecret,
    zoneId,
    relativePath,
    localFilePath,
    sha256,
    baseSha256,
    modifiedAt,
    updatedBy,
    onProgress,
    idleTimeoutMs = 15_000,
  } = params;

  const stat = await fs.stat(localFilePath);
  const totalBytes = stat.size;
  onProgress?.(0, totalBytes);

  const base = endpoint.replace(/\/+$/, '');
  const baseParam = baseSha256 ? `&baseSha256=${encodeURIComponent(baseSha256)}` : '';
  const targetUrl = new URL(
    `${base}/api/lan/file?zoneId=${encodeURIComponent(zoneId)}&path=${encodeURIComponent(
      relativePath,
    )}&sha256=${encodeURIComponent(sha256)}${baseParam}&modifiedAt=${encodeURIComponent(
      modifiedAt,
    )}&updatedBy=${encodeURIComponent(updatedBy)}`,
  );

  const transportLib = targetUrl.protocol === 'https:' ? https : http;

  return new Promise<{ ok: boolean; conflict?: boolean; diskFull?: boolean; sha256?: string; size?: number }>(
    (resolve, reject) => {
      let settled = false;
      let streamRef: ReturnType<typeof createReadStream> | null = null;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;

      const clearIdle = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearIdle();
        streamRef?.destroy();
        reject(err);
      };

      const req = transportLib.request(
        targetUrl,
        {
          method: 'POST',
          headers: {
            [LAN_AUTH_HEADER]: lanAuthSecret,
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(totalBytes),
          },
        },
        (res) => {
          resetIdle();
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer | string) => {
            resetIdle();
            chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
          });
          res.on('end', () => {
            if (settled) return;
            settled = true;
            clearIdle();
            const raw = Buffer.concat(chunks).toString('utf-8');
            const status = res.statusCode ?? 500;
            if (status >= 200 && status < 300) {
              onProgress?.(totalBytes, totalBytes);
              try {
                const parsed = JSON.parse(raw) as {
                  ok?: boolean;
                  sha256?: string;
                  size?: number;
                };
                resolve({ ok: parsed.ok ?? true, sha256: parsed.sha256, size: parsed.size });
              } catch {
                resolve({ ok: true });
              }
              return;
            }
            if (status === 409) {
              // Máy nhận phát hiện xung đột hoặc đang Safety Pause -> báo conflict để caller fallback sang Cloud
              resolve({ ok: false, conflict: true });
              return;
            }
            if (status === 507) {
              // Máy nhận đã đầy bộ nhớ (HTTP 507 Insufficient Storage)
              resolve({ ok: false, diskFull: true });
              return;
            }
            reject(new Error(`LAN upload failed (${status}): ${raw}`));
          });
        },
      );

      const resetIdle = () => {
        clearIdle();
        idleTimer = setTimeout(() => {
          const timeoutErr = new Error(`LAN upload idle timeout (${idleTimeoutMs}ms)`);
          req.destroy(timeoutErr);
          fail(timeoutErr);
        }, idleTimeoutMs);
      };

      req.setTimeout(idleTimeoutMs, () => {
        const timeoutErr = new Error(`LAN upload socket timeout (${idleTimeoutMs}ms)`);
        req.destroy(timeoutErr);
        fail(timeoutErr);
      });

      req.on('error', (err) => {
        fail(err instanceof Error ? err : new Error(String(err)));
      });

      resetIdle();
      const stream = createReadStream(localFilePath, { highWaterMark: 64 * 1024 });
      streamRef = stream;
      let loaded = 0;
      stream.on('data', (chunk: Buffer | string) => {
        resetIdle();
        const len = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength;
        loaded += len;
        onProgress?.(Math.min(loaded, totalBytes), totalBytes);
      });
      stream.on('error', (err) => {
        req.destroy(err);
        fail(err instanceof Error ? err : new Error(String(err)));
      });
      stream.pipe(req);
    },
  );
}
