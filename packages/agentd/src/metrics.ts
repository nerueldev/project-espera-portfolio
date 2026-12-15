import { readFileSync, statfsSync } from 'node:fs';
import os from 'node:os';
import type { HostMetrics } from '@espera/shared';

export function parseMeminfo(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of text.split('\n')) {
    const match = line.match(/^(\w+):\s+(\d+)\s*kB/);
    if (match) out[match[1]] = Number(match[2]);
  }
  return out;
}

export function collectMetrics(activeRuns: number, peakRssMb: Record<string, number>, diskPath = '/'): HostMetrics {
  let mem: Record<string, number> = {};
  try { mem = parseMeminfo(readFileSync('/proc/meminfo', 'utf8')); } catch { /* non-linux */ }
  const mb = (kb: number | undefined) => Math.round((kb ?? 0) / 1024);
  let diskTotalGb: number | null = null;
  let diskFreeGb: number | null = null;
  try {
    const s = statfsSync(diskPath);
    diskTotalGb = Math.round((s.blocks * s.bsize) / 1e8) / 10;
    diskFreeGb = Math.round((s.bavail * s.bsize) / 1e8) / 10;
  } catch { /* ignore */ }
  return {
    hostname: os.hostname(),
    platform: `${os.platform()}-${os.arch()}`,
    memTotalMb: mem.MemTotal ? mb(mem.MemTotal) : Math.round(os.totalmem() / 1048576),
    memAvailableMb: mem.MemAvailable ? mb(mem.MemAvailable) : Math.round(os.freemem() / 1048576),
    swapTotalMb: mb(mem.SwapTotal),
    swapUsedMb: mb((mem.SwapTotal ?? 0) - (mem.SwapFree ?? 0)),
    load1: Math.round(os.loadavg()[0] * 100) / 100,
    uptimeSec: Math.round(os.uptime()),
    diskTotalGb,
    diskFreeGb,
    activeRuns,
    peakRssMb,
  };
}

/** Tracks the lowest MemAvailable seen while runs were active (the real headroom). */
export class MemoryWatermark {
  private lowest: number | null = null;
  sample(): void {
    try {
      const mem = parseMeminfo(readFileSync('/proc/meminfo', 'utf8'));
      if (mem.MemAvailable) this.lowest = Math.min(this.lowest ?? Infinity, Math.round(mem.MemAvailable / 1024));
    } catch { /* ignore */ }
  }
  takeLowest(): number | null { const v = this.lowest; this.lowest = null; return v; }
}
