// Device-scoped MCP tool naming helpers so multiple machines can connect
// to the same Gemini account without colliding on tool names.
import { createHash } from 'node:crypto';
import os from 'node:os';

export const MAX_DEVICE_NAME_LENGTH = 28;

function shortHash(text: unknown): string {
  return createHash('sha256').update(String(text)).digest('hex').slice(0, 4);
}

/**
 * Normalize a raw device name or hostname into a safe MCP tool suffix:
 * - strips `.local` / domain suffixes (keeps the first DNS label)
 * - lowercases and replaces any non-[a-z0-9] run with `_`
 * - trims leading/trailing `_`
 * - caps length at MAX_DEVICE_NAME_LENGTH with a deterministic 4-char hash if truncated
 */
export function sanitizeDeviceName(raw: unknown): string {
  if (raw == null) return '';
  const trimmed = String(raw).trim();
  if (!trimmed) return '';

  const firstLabel = trimmed.split('.')[0];
  let clean = firstLabel
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

  if (!clean) return '';
  if (clean.length > MAX_DEVICE_NAME_LENGTH) {
    const prefix = clean.slice(0, MAX_DEVICE_NAME_LENGTH - 5).replace(/_+$/g, '');
    clean = `${prefix}_${shortHash(trimmed)}`;
  }
  return clean;
}

/**
 * Resolve the effective device name from environment or hostname fallback.
 * - If BRIDGE_DEVICE_NAME is explicitly set to empty/whitespace, returns '' (no suffix).
 * - If BRIDGE_DEVICE_NAME is explicitly set to a non-empty value, sanitizes it (or throws if invalid).
 * - If BRIDGE_DEVICE_NAME is unset, sanitizes fallbackHostname (falling back to `dev_<hash>` if non-ASCII).
 */
export function resolveDeviceName(
  env: Record<string, string | undefined> = process.env,
  fallbackHostname: string = os.hostname(),
): string {
  if (env && Object.hasOwn(env, 'BRIDGE_DEVICE_NAME')) {
    const raw = String(env.BRIDGE_DEVICE_NAME ?? '').trim();
    if (!raw) return '';
    const clean = sanitizeDeviceName(raw);
    if (!clean) {
      throw new Error(`BRIDGE_DEVICE_NAME="${raw}" contains no ASCII alphanumeric characters`);
    }
    return clean;
  }
  const host = String(fallbackHostname ?? '').trim();
  if (!host) return '';
  return sanitizeDeviceName(host) || `dev_${shortHash(host)}`;
}

/**
 * Build the MCP tool names for a given device name (or unsuffixed if empty).
 */
export interface ToolNames {
  device: string;
  nextJob: string;
  getJobChunk: string;
  submitResult: string;
}

export function toolNames(deviceName = ''): ToolNames {
  const device = sanitizeDeviceName(deviceName);
  const suffix = device ? `_${device}` : '';
  return {
    device,
    nextJob: `next_job${suffix}`,
    getJobChunk: `get_job_chunk${suffix}`,
    submitResult: `submit_result${suffix}`,
  };
}
