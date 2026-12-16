import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';

const file = new URL('../.config/ports.json', import.meta.url);
const port = z.number().int().min(1).max(65535);
const config = z
  .strictObject({
    funnelPort: z.union([z.literal(443), z.literal(8443), z.literal(10000)]).optional(),
    proxyPort: port.optional(),
    apiPort: port.optional(),
    mcpPort: port.optional(),
  })
  .parse(existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {});
const env = process.env;
export const funnelPort = Number(env.BRIDGE_FUNNEL_PORT ?? config.funnelPort ?? 8443);
export const proxyPort = Number(env.BRIDGE_PROXY_PORT ?? config.proxyPort ?? 8021);
export const apiPort = Number(env.BRIDGE_API_PORT ?? config.apiPort ?? 8790);
export const mcpPort = Number(env.BRIDGE_MCP_PORT ?? config.mcpPort ?? 8030);
