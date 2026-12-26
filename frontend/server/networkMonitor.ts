import fs from 'node:fs';
import os from 'node:os';
import type { NextFunction, Request, Response } from 'express';

export interface ParsedNetDevInterface {
  name: string;
  rxBytes: number;
  txBytes: number;
}

export interface NetworkInterfaceAddress {
  name: string;
  ipv4: string;
  mac: string;
}

export interface NetworkTelemetrySnapshot {
  connected: boolean;
  interfaceName: string;
  ipv4: string;
  interfaces: NetworkInterfaceAddress[];
  rxBytesPerSec: number;
  txBytesPerSec: number;
  totalRxBytes: number;
  totalTxBytes: number;
  timestamp: number;
}

export function parseProcNetDev(content: string): ParsedNetDevInterface[] {
  const lines = content.split(/\r?\n/);
  const result: ParsedNetDevInterface[] = [];

  for (const raw of lines) {
    const colonIdx = raw.indexOf(':');
    if (colonIdx === -1) continue;
    const name = raw.slice(0, colonIdx).trim();
    if (!name || name === 'lo') continue;

    const rest = raw.slice(colonIdx + 1).trim();
    if (!rest) continue;
    const cols = rest.split(/\s+/);
    if (cols.length < 9) continue;

    const rxBytes = Number(cols[0]);
    const txBytes = Number(cols[8]);
    if (!Number.isFinite(rxBytes) || !Number.isFinite(txBytes)) continue;

    result.push({ name, rxBytes, txBytes });
  }

  return result;
}

export function getActiveNetworkInterfaces(): NetworkInterfaceAddress[] {
  const nets = os.networkInterfaces();
  const list: NetworkInterfaceAddress[] = [];
  for (const [name, entries] of Object.entries(nets)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) {
        list.push({
          name,
          ipv4: entry.address,
          mac: entry.mac || '00:00:00:00:00:00',
        });
      }
    }
  }
  return list;
}

// Cumulative HTTP bytes tracked inside Node.js so localhost/reverse-proxy transfers also show live rate
let appRxTotal = 0;
let appTxTotal = 0;

export function networkTrafficMiddleware(req: Request, res: Response, next: NextFunction) {
  req.on('data', (chunk: Buffer) => {
    appRxTotal += chunk.length;
  });

  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);

  res.write = ((chunk: unknown, ...args: unknown[]) => {
    if (typeof chunk === 'string') {
      appTxTotal += Buffer.byteLength(chunk);
    } else if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) {
      appTxTotal += chunk.byteLength;
    }
    return (origWrite as (...a: unknown[]) => boolean)(chunk, ...args);
  }) as typeof res.write;

  res.end = ((chunk?: unknown, ...args: unknown[]) => {
    if (typeof chunk === 'string') {
      appTxTotal += Buffer.byteLength(chunk);
    } else if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) {
      appTxTotal += chunk.byteLength;
    }
    return (origEnd as (...a: unknown[]) => Response)(chunk, ...args);
  }) as typeof res.end;

  next();
}

export function computeRatePerSec(prevBytes: number, currBytes: number, elapsedMs: number): number {
  if (elapsedMs <= 0 || currBytes < prevBytes) return 0;
  const dtSec = Math.max(0.2, elapsedMs / 1000);
  return Math.max(0, Math.round((currBytes - prevBytes) / dtSec));
}

let prevSample: {
  timestamp: number;
  nicRxBytes: number;
  nicTxBytes: number;
  appRxBytes: number;
  appTxBytes: number;
} | null = null;

export function sampleNetworkTelemetry(): NetworkTelemetrySnapshot {
  const now = Date.now();
  const activeInterfaces = getActiveNetworkInterfaces();
  const primaryIface = activeInterfaces[0];

  let nicRxBytes = 0;
  let nicTxBytes = 0;
  let hasNic = false;
  let sourceIfaceName = primaryIface?.name || 'eth0';

  try {
    if (fs.existsSync('/proc/net/dev')) {
      const content = fs.readFileSync('/proc/net/dev', 'utf8');
      const parsed = parseProcNetDev(content);
      if (parsed.length > 0) {
        const matched = primaryIface
          ? parsed.find((p) => p.name === primaryIface.name)
          : undefined;
        const selected =
          matched ||
          parsed.slice().sort((a, b) => b.rxBytes + b.txBytes - (a.rxBytes + a.txBytes))[0];
        if (selected) {
          sourceIfaceName = selected.name;
          nicRxBytes = selected.rxBytes;
          nicTxBytes = selected.txBytes;
          hasNic = true;
        }
      }
    }
  } catch {
    // Ignore /proc read errors
  }

  let rxBytesPerSec = 0;
  let txBytesPerSec = 0;

  if (prevSample && now > prevSample.timestamp) {
    const dtMs = now - prevSample.timestamp;
    const nicRxRate = hasNic ? computeRatePerSec(prevSample.nicRxBytes, nicRxBytes, dtMs) : 0;
    const nicTxRate = hasNic ? computeRatePerSec(prevSample.nicTxBytes, nicTxBytes, dtMs) : 0;
    const appRxRate = computeRatePerSec(prevSample.appRxBytes, appRxTotal, dtMs);
    const appTxRate = computeRatePerSec(prevSample.appTxBytes, appTxTotal, dtMs);

    rxBytesPerSec = Math.max(nicRxRate, appRxRate);
    txBytesPerSec = Math.max(nicTxRate, appTxRate);
  }

  prevSample = {
    timestamp: now,
    nicRxBytes,
    nicTxBytes,
    appRxBytes: appRxTotal,
    appTxBytes: appTxTotal,
  };

  return {
    connected: activeInterfaces.length > 0,
    interfaceName: sourceIfaceName,
    ipv4: primaryIface?.ipv4 || '127.0.0.1',
    interfaces: activeInterfaces,
    rxBytesPerSec,
    txBytesPerSec,
    totalRxBytes: Math.max(nicRxBytes, appRxTotal),
    totalTxBytes: Math.max(nicTxBytes, appTxTotal),
    timestamp: now,
  };
}
