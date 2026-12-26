import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { promisify } from 'node:util';
import { DEFAULT_UNIX_SOCKET_PATH } from './socketServer.ts';
import { assertHelperBinaryReady } from './systemPowerService.ts';

const execFileAsync = promisify(execFile);

export const DEFAULT_NETWORK_HELPER_PATH = '/usr/local/sbin/monolith-network-helper';
export const DEFAULT_NETWORK_STATE_FILE = '/etc/monolith-nas/network-state.json';
const DEFAULT_SUDOERS_PATH = '/etc/sudoers.d/monolith-storage';

export type NetworkMode = 'dhcp' | 'static';

export interface DhcpFallbackNotice {
  triggeredAt: string;
  reason: string;
}

export interface NetworkConfigState {
  mode: NetworkMode;
  interfaceName: string;
  ipv4: string;
  subnet: string;
  gateway: string;
  dns: string;
  port: number;
  httpsEnabled?: boolean;
  httpsPort?: number;
  dhcpFallback?: DhcpFallbackNotice | null;
}

export interface NetworkUpdateInput {
  mode?: unknown;
  interfaceName?: unknown;
  ipv4?: unknown;
  subnet?: unknown;
  gateway?: unknown;
  dns?: unknown;
  port?: unknown;
  httpsEnabled?: unknown;
  httpsPort?: unknown;
}

export interface HostNetworkStateRecord {
  mode: NetworkMode;
  interfaceName: string;
  ipv4: string;
  subnet: string;
  gateway: string;
  dns: string;
  httpPort: number;
  httpsEnabled: boolean;
  httpsPort: number;
  appliedAt: string | null;
  unreachableSince: number | null;
  fallbackTriggeredAt: string | null;
  fallbackReason: string | null;
}

export function isValidIpv4(value: string): boolean {
  const trimmed = value.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    if (part.length > 1 && part.startsWith('0')) return false;
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) return false;
  }
  return true;
}

export function cidrToNetmask(cidr: number): string | null {
  if (!Number.isInteger(cidr) || cidr < 0 || cidr > 32) return null;
  const mask = cidr === 0 ? 0 : (0xffffffff << (32 - cidr)) >>> 0;
  return [
    (mask >>> 24) & 255,
    (mask >>> 16) & 255,
    (mask >>> 8) & 255,
    mask & 255,
  ].join('.');
}

export function netmaskToCidr(mask: string): number | null {
  if (!isValidIpv4(mask)) return null;
  const octets = mask.trim().split('.').map(Number);
  const num =
    ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
  // Valid contiguous subnet mask has inverted bits + 1 as a power of two (or all zeros)
  const inv = (~num) >>> 0;
  if (((inv + 1) & inv) !== 0) return null;
  let cidr = 0;
  for (let i = 31; i >= 0; i -= 1) {
    if ((num >>> i) & 1) cidr += 1;
  }
  return cidr;
}

export function normalizeSubnetMask(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const cidrMatch = /^\/?(\d{1,2})$/.exec(trimmed);
  if (cidrMatch) {
    return cidrToNetmask(Number(cidrMatch[1]));
  }
  const cidr = netmaskToCidr(trimmed);
  return cidr === null ? null : trimmed;
}

export function parseDnsList(input: string): string[] | null {
  const tokens = input
    .split(/[\s,;]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0 || tokens.length > 4) return null;
  for (const ip of tokens) {
    if (!isValidIpv4(ip)) return null;
  }
  return tokens;
}

export function parseProcNetRouteGateway(content: string, preferredInterface?: string): string {
  const lines = content.split(/\r?\n/);
  let fallbackGateway = '';

  for (const line of lines.slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4) continue;
    const [iface, destination, gatewayHex, flagsHex] = cols;
    if (destination !== '00000000') continue;
    const flags = Number.parseInt(flagsHex, 16);
    // RTF_UP (0x1) & RTF_GATEWAY (0x2)
    if (!Number.isFinite(flags) || (flags & 0x3) !== 0x3) continue;
    if (!/^[0-9a-fA-F]{8}$/.test(gatewayHex) || gatewayHex === '00000000') continue;

    // Linux /proc/net/route stores IPv4 in little-endian 32-bit hex on x86/ARM64 LE
    const bytes = [
      Number.parseInt(gatewayHex.slice(6, 8), 16),
      Number.parseInt(gatewayHex.slice(4, 6), 16),
      Number.parseInt(gatewayHex.slice(2, 4), 16),
      Number.parseInt(gatewayHex.slice(0, 2), 16),
    ];
    const ip = bytes.join('.');
    if (preferredInterface && iface === preferredInterface) {
      return ip;
    }
    if (!fallbackGateway) {
      fallbackGateway = ip;
    }
  }

  return fallbackGateway;
}

export function parseResolvConfDns(content: string): string[] {
  const servers: string[] = [];
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const match = /^nameserver\s+(\S+)$/i.exec(line);
    if (match && isValidIpv4(match[1])) {
      servers.push(match[1]);
    }
  }
  return servers;
}

export function detectLiveNetworkDefaults(): Omit<NetworkConfigState, 'mode' | 'port' | 'httpsEnabled' | 'httpsPort' | 'dhcpFallback'> {
  const nets = os.networkInterfaces();
  let interfaceName = 'eth0';
  let ipv4 = '127.0.0.1';
  let subnet = '255.255.255.0';

  for (const [name, entries] of Object.entries(nets)) {
    if (!entries) continue;
    const found = entries.find((entry) => entry.family === 'IPv4' && !entry.internal);
    if (found) {
      interfaceName = name;
      ipv4 = found.address;
      subnet = found.netmask || '255.255.255.0';
      break;
    }
  }

  let gateway = '';
  try {
    if (fs.existsSync('/proc/net/route')) {
      gateway = parseProcNetRouteGateway(fs.readFileSync('/proc/net/route', 'utf8'), interfaceName);
    }
  } catch {
    gateway = '';
  }

  let dnsList: string[] = [];
  try {
    if (fs.existsSync('/etc/resolv.conf')) {
      dnsList = parseResolvConfDns(fs.readFileSync('/etc/resolv.conf', 'utf8'));
    }
  } catch {
    dnsList = [];
  }

  return {
    interfaceName,
    ipv4,
    subnet,
    gateway: gateway || '—',
    dns: dnsList.length > 0 ? dnsList.join(', ') : '—',
  };
}

export function validateNetworkUpdatePayload(input: NetworkUpdateInput): {
  mode: NetworkMode;
  interfaceName: string;
  ipv4: string;
  subnet: string;
  gateway: string;
  dns: string;
  port: number;
  httpsEnabled: boolean;
  httpsPort: number;
} {
  const mode = input.mode === 'static' ? 'static' : input.mode === 'dhcp' ? 'dhcp' : null;
  if (!mode) {
    throw new Error('Network mode must be either "dhcp" or "static".');
  }

  const rawPort = Number(input.port);
  if (!Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
    throw new Error('Port must be a whole number between 1 and 65535.');
  }

  const httpsEnabled =
    input.httpsEnabled === true ||
    input.httpsEnabled === 'true' ||
    input.httpsEnabled === 1 ||
    input.httpsEnabled === '1';

  const hasCustomHttpsPort =
    input.httpsPort !== undefined && input.httpsPort !== null && String(input.httpsPort).trim() !== '';
  const rawHttpsPort = hasCustomHttpsPort ? Number(input.httpsPort) : 443;
  if (!Number.isInteger(rawHttpsPort) || rawHttpsPort < 1 || rawHttpsPort > 65535) {
    throw new Error('HTTPS port must be a whole number between 1 and 65535.');
  }
  if (httpsEnabled && rawHttpsPort === rawPort) {
    throw new Error('HTTP and HTTPS ports cannot be identical.');
  }

  const rawIface = typeof input.interfaceName === 'string' ? input.interfaceName.trim() : '';
  if (rawIface && !/^[a-zA-Z0-9._:-]{1,32}$/.test(rawIface)) {
    throw new Error('Invalid network interface name.');
  }

  if (mode === 'dhcp') {
    return {
      mode,
      interfaceName: rawIface,
      ipv4: '',
      subnet: '',
      gateway: '',
      dns: '',
      port: rawPort,
      httpsEnabled,
      httpsPort: rawHttpsPort,
    };
  }

  const ipv4 = typeof input.ipv4 === 'string' ? input.ipv4.trim() : '';
  if (!isValidIpv4(ipv4)) {
    throw new Error('Valid LAN IPv4 address is required for static mode.');
  }

  const rawSubnet = typeof input.subnet === 'string' ? input.subnet.trim() : '';
  const subnet = normalizeSubnetMask(rawSubnet);
  if (!subnet) {
    throw new Error('Valid subnet mask (e.g. 255.255.255.0 or /24) is required for static mode.');
  }

  const gateway = typeof input.gateway === 'string' ? input.gateway.trim() : '';
  if (!isValidIpv4(gateway)) {
    throw new Error('Valid gateway IPv4 address is required for static mode.');
  }

  const rawDns = typeof input.dns === 'string' ? input.dns.trim() : '';
  const dnsList = parseDnsList(rawDns);
  if (!dnsList) {
    throw new Error('At least one valid IPv4 DNS server is required for static mode.');
  }

  return {
    mode,
    interfaceName: rawIface,
    ipv4,
    subnet,
    gateway,
    dns: dnsList.join(', '),
    port: rawPort,
    httpsEnabled,
    httpsPort: rawHttpsPort,
  };
}

export function renderDebianNetworkConfig(config: {
  interfaceName: string;
  mode: NetworkMode;
  ipv4?: string;
  subnet?: string;
  gateway?: string;
  dns?: string;
}): string {
  const iface = config.interfaceName || 'eth0';
  if (config.mode === 'dhcp') {
    return `# Managed by MONOLITH OS\nauto ${iface}\nallow-hotplug ${iface}\niface ${iface} inet dhcp\n`;
  }
  const dnsNameservers = (config.dns || '')
    .split(/[\s,;]+/)
    .filter(Boolean)
    .join(' ');
  const lines = [
    '# Managed by MONOLITH OS',
    `auto ${iface}`,
    `allow-hotplug ${iface}`,
    `iface ${iface} inet static`,
    `    address ${config.ipv4}`,
    `    netmask ${config.subnet}`,
    `    gateway ${config.gateway}`,
  ];
  if (dnsNameservers) {
    lines.push(`    dns-nameservers ${dnsNameservers}`);
  }
  return `${lines.join('\n')}\n`;
}

export interface NginxPortConfigOptions {
  socketPath?: string;
  httpsEnabled?: boolean;
  httpsPort?: number;
  sslCertPath?: string;
  sslKeyPath?: string;
}

export function renderNginxPortConfig(listenPort: number, options: NginxPortConfigOptions = {}): string {
  const socketPath = options.socketPath || DEFAULT_UNIX_SOCKET_PATH;
  const httpBlock = `server {
    listen ${listenPort} default_server;
    listen [::]:${listenPort} default_server;
    server_name _;

    # Support large file uploads and streaming without buffering to Nginx temp disk
    client_max_body_size 0;
    proxy_request_buffering off;
    proxy_buffering off;

    # Security headers
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;

    # Block hidden dotfiles and database/config exposure
    location ~ /\\. {
        deny all;
        return 404;
    }

    location / {
        proxy_pass http://unix:${socketPath}:;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 86400s;
        proxy_send_timeout 86400s;
    }
}
`;

  if (!options.httpsEnabled) {
    return httpBlock;
  }

  const httpsPort = options.httpsPort || 443;
  const certPath = options.sslCertPath || '/etc/monolith-nas/ssl/monolith.crt';
  const keyPath = options.sslKeyPath || '/etc/monolith-nas/ssl/monolith.key';

  return `${httpBlock}
server {
    listen ${httpsPort} ssl default_server;
    listen [::]:${httpsPort} ssl default_server;
    server_name _;

    ssl_certificate ${certPath};
    ssl_certificate_key ${keyPath};

    client_max_body_size 0;
    proxy_request_buffering off;
    proxy_buffering off;

    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;

    location ~ /\\. {
        deny all;
        return 404;
    }

    location / {
        proxy_pass http://unix:${socketPath}:;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 86400s;
        proxy_send_timeout 86400s;
    }
}
`;
}

export function readHostNetworkState(
  stateFilePath = process.env.MONOLITH_NETWORK_STATE_FILE?.trim() || DEFAULT_NETWORK_STATE_FILE
): HostNetworkStateRecord | null {
  try {
    if (!fs.existsSync(stateFilePath)) return null;
    const raw = JSON.parse(fs.readFileSync(stateFilePath, 'utf8')) as Record<string, unknown>;
    if (!raw || (raw.mode !== 'dhcp' && raw.mode !== 'static')) return null;
    return {
      mode: raw.mode,
      interfaceName: typeof raw.interfaceName === 'string' ? raw.interfaceName : '',
      ipv4: typeof raw.ipv4 === 'string' ? raw.ipv4 : '',
      subnet: typeof raw.subnet === 'string' ? raw.subnet : '',
      gateway: typeof raw.gateway === 'string' ? raw.gateway : '',
      dns: typeof raw.dns === 'string' ? raw.dns : '',
      httpPort: Number(raw.httpPort) || 80,
      httpsEnabled: Boolean(raw.httpsEnabled),
      httpsPort: Number(raw.httpsPort) || 443,
      appliedAt: typeof raw.appliedAt === 'string' ? raw.appliedAt : null,
      unreachableSince: typeof raw.unreachableSince === 'number' ? raw.unreachableSince : null,
      fallbackTriggeredAt: typeof raw.fallbackTriggeredAt === 'string' ? raw.fallbackTriggeredAt : null,
      fallbackReason: typeof raw.fallbackReason === 'string' ? raw.fallbackReason : null,
    };
  } catch {
    return null;
  }
}

export function buildNetworkHelperArgs(config: {
  interfaceName: string;
  mode: NetworkMode;
  port: number;
  httpsEnabled?: boolean;
  httpsPort?: number;
  ipv4?: string;
  subnet?: string;
  gateway?: string;
  dns?: string;
}): string[] {
  const args = [
    'apply-network',
    config.interfaceName || 'eth0',
    config.mode,
    String(config.port),
    config.httpsEnabled ? '1' : '0',
    String(config.httpsPort || 443),
  ];
  if (config.mode === 'static') {
    const cleanDns = (config.dns || '')
      .split(/[\s,;]+/)
      .map((t) => t.trim())
      .filter(Boolean)
      .join(',');
    args.push(config.ipv4 || '', config.subnet || '', config.gateway || '', cleanDns);
  }
  return args;
}

export async function applyHostNetworkViaHelper(config: {
  interfaceName: string;
  mode: NetworkMode;
  port: number;
  httpsEnabled?: boolean;
  httpsPort?: number;
  ipv4?: string;
  subnet?: string;
  gateway?: string;
  dns?: string;
}): Promise<void> {
  const helperPath = process.env.MONOLITH_NETWORK_HELPER_PATH?.trim() || DEFAULT_NETWORK_HELPER_PATH;
  const sudoersPath = process.env.MONOLITH_SUDOERS_PATH?.trim() || DEFAULT_SUDOERS_PATH;
  const sudoBin = assertHelperBinaryReady(helperPath, 'apply network configuration', sudoersPath);
  const args = buildNetworkHelperArgs(config);

  try {
    await execFileAsync(sudoBin, ['-n', helperPath, ...args], { timeout: 30_000 });
  } catch (err: unknown) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    const detail = (e.stderr || e.stdout || e.message || '').trim();
    throw new Error(detail || 'Failed to apply network configuration on host.');
  }
}

export function computeNetworkRedirectUrl(params: {
  requestHost: string;
  requestProtocol: string;
  previousPort: number;
  previousHttpsEnabled: boolean;
  previousHttpsPort: number;
  nextMode: NetworkMode;
  nextIpv4?: string;
  nextPort: number;
  nextHttpsEnabled: boolean;
  nextHttpsPort: number;
}): string | null {
  const portOrProtoChanged =
    params.previousPort !== params.nextPort ||
    params.previousHttpsEnabled !== params.nextHttpsEnabled ||
    (params.nextHttpsEnabled && params.previousHttpsPort !== params.nextHttpsPort);

  const staticIpProvided = params.nextMode === 'static' && Boolean(params.nextIpv4);
  if (!portOrProtoChanged && !staticIpProvided) {
    return null;
  }

  let hostname = String(params.requestHost || '').trim();
  if (hostname.startsWith('[')) {
    const closeIdx = hostname.indexOf(']');
    hostname = closeIdx > 0 ? hostname.slice(0, closeIdx + 1) : hostname;
  } else if (hostname.includes(':')) {
    hostname = hostname.split(':')[0];
  }
  if (!hostname) return null;

  const targetHost = staticIpProvided && params.nextIpv4 ? params.nextIpv4 : hostname;
  const currentlyHttps = params.requestProtocol === 'https';
  const useHttps = params.nextHttpsEnabled && (currentlyHttps || !params.previousHttpsEnabled && params.nextHttpsEnabled && portOrProtoChanged && params.previousPort === params.nextPort);
  const protocol = useHttps ? 'https' : 'http';
  const targetPort = useHttps ? params.nextHttpsPort : params.nextPort;
  const defaultPort = useHttps ? 443 : 80;
  const portSuffix = targetPort === defaultPort ? '' : `:${targetPort}`;

  if (targetHost === hostname && !portOrProtoChanged) {
    return null;
  }
  return `${protocol}://${targetHost}${portSuffix}/`;
}
