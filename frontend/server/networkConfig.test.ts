import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildNetworkHelperArgs,
  cidrToNetmask,
  computeNetworkRedirectUrl,
  isValidIpv4,
  netmaskToCidr,
  normalizeSubnetMask,
  parseDnsList,
  parseProcNetRouteGateway,
  parseResolvConfDns,
  readHostNetworkState,
  renderDebianNetworkConfig,
  renderNginxPortConfig,
  validateNetworkUpdatePayload,
} from './networkConfig.ts';

test('IPv4 and subnet mask validation/normalization', () => {
  assert.equal(isValidIpv4('192.168.1.10'), true);
  assert.equal(isValidIpv4('256.1.1.1'), false);
  assert.equal(isValidIpv4('192.168.01.1'), false);
  assert.equal(cidrToNetmask(24), '255.255.255.0');
  assert.equal(netmaskToCidr('255.255.255.0'), 24);
  assert.equal(netmaskToCidr('255.0.255.0'), null);
  assert.equal(normalizeSubnetMask('/24'), '255.255.255.0');
  assert.equal(normalizeSubnetMask('255.255.255.128'), '255.255.255.128');
  assert.equal(normalizeSubnetMask('invalid'), null);
});

test('parseDnsList validates up to 4 IPv4 resolvers', () => {
  assert.deepEqual(parseDnsList('1.1.1.1, 8.8.8.8'), ['1.1.1.1', '8.8.8.8']);
  assert.equal(parseDnsList(''), null);
  assert.equal(parseDnsList('999.1.1.1'), null);
});

test('parses /proc/net/route default gateway and /etc/resolv.conf nameservers', () => {
  // 192.168.1.1 in little-endian hex = 01 01 A8 C0 -> 0101A8C0
  const routeTable = [
    'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask',
    'eth0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000',
    'eth0\t0001A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF',
  ].join('\n');
  assert.equal(parseProcNetRouteGateway(routeTable, 'eth0'), '192.168.1.1');

  const resolv = '# comment\nsearch lan\nnameserver 1.1.1.1\nnameserver 8.8.4.4\nnameserver ::1\n';
  assert.deepEqual(parseResolvConfDns(resolv), ['1.1.1.1', '8.8.4.4']);
});

test('validateNetworkUpdatePayload validates DHCP, Static, HTTPS, and port bounds', () => {
  const dhcp = validateNetworkUpdatePayload({ mode: 'dhcp', port: 8080 });
  assert.equal(dhcp.mode, 'dhcp');
  assert.equal(dhcp.port, 8080);
  assert.equal(dhcp.httpsEnabled, false);
  assert.equal(dhcp.httpsPort, 443);

  const staticCfg = validateNetworkUpdatePayload({
    mode: 'static',
    interfaceName: 'eth0',
    ipv4: '192.168.1.50',
    subnet: '/24',
    gateway: '192.168.1.1',
    dns: '1.1.1.1, 8.8.8.8',
    port: 80,
    httpsEnabled: true,
    httpsPort: 8443,
  });
  assert.equal(staticCfg.subnet, '255.255.255.0');
  assert.equal(staticCfg.dns, '1.1.1.1, 8.8.8.8');
  assert.equal(staticCfg.httpsEnabled, true);
  assert.equal(staticCfg.httpsPort, 8443);

  assert.throws(() => validateNetworkUpdatePayload({ mode: 'static', ipv4: 'bad', subnet: '255.255.255.0', gateway: '192.168.1.1', dns: '1.1.1.1', port: 80 }));
  assert.throws(() => validateNetworkUpdatePayload({ mode: 'dhcp', port: 70000 }));
  assert.throws(() => validateNetworkUpdatePayload({ mode: 'dhcp', port: 443, httpsEnabled: true, httpsPort: 443 }));
});

test('renders Debian ifupdown and Nginx Unix socket HTTP/HTTPS reverse proxy configuration', () => {
  const staticIface = renderDebianNetworkConfig({
    interfaceName: 'ens18',
    mode: 'static',
    ipv4: '10.0.0.20',
    subnet: '255.255.255.0',
    gateway: '10.0.0.1',
    dns: '1.1.1.1, 8.8.8.8',
  });
  assert.ok(staticIface.includes('iface ens18 inet static'));
  assert.ok(staticIface.includes('dns-nameservers 1.1.1.1 8.8.8.8'));

  const nginxHttpOnly = renderNginxPortConfig(8080);
  assert.ok(nginxHttpOnly.includes('listen 8080 default_server;'));
  assert.ok(nginxHttpOnly.includes('proxy_pass http://unix:/run/monolith/monolith.sock:;'));
  assert.ok(nginxHttpOnly.includes('proxy_set_header Host $http_host;'));
  assert.ok(nginxHttpOnly.includes('proxy_set_header X-Forwarded-Host $http_host;'));
  assert.equal(nginxHttpOnly.includes('proxy_set_header Host $host;'), false);
  assert.equal(nginxHttpOnly.includes('3000'), false);

  const nginxHttps = renderNginxPortConfig(80, { httpsEnabled: true, httpsPort: 8443 });
  assert.ok(nginxHttps.includes('listen 80 default_server;'));
  assert.ok(nginxHttps.includes('listen 8443 ssl default_server;'));
  assert.ok(nginxHttps.includes('ssl_certificate /etc/monolith-nas/ssl/monolith.crt;'));
  assert.ok(nginxHttps.includes('proxy_set_header Host $http_host;'));
  assert.ok(nginxHttps.includes('proxy_set_header X-Forwarded-Host $http_host;'));
  assert.equal(nginxHttps.includes('proxy_set_header Host $host;'), false);
  assert.equal(nginxHttps.includes('3000'), false);
});

test('buildNetworkHelperArgs and computeNetworkRedirectUrl build deterministic helper args and browser redirect URLs', () => {
  const args = buildNetworkHelperArgs({
    interfaceName: 'eth0',
    mode: 'static',
    port: 8080,
    httpsEnabled: true,
    httpsPort: 8443,
    ipv4: '192.168.1.77',
    subnet: '255.255.255.0',
    gateway: '192.168.1.1',
    dns: '1.1.1.1, 8.8.8.8',
  });
  assert.deepEqual(args, [
    'apply-network',
    'eth0',
    'static',
    '8080',
    '1',
    '8443',
    '192.168.1.77',
    '255.255.255.0',
    '192.168.1.1',
    '1.1.1.1,8.8.8.8',
  ]);

  assert.equal(
    computeNetworkRedirectUrl({
      requestHost: '192.168.1.50:80',
      requestProtocol: 'http',
      previousPort: 80,
      previousHttpsEnabled: false,
      previousHttpsPort: 443,
      nextMode: 'static',
      nextIpv4: '192.168.1.88',
      nextPort: 8080,
      nextHttpsEnabled: false,
      nextHttpsPort: 443,
    }),
    'http://192.168.1.88:8080/'
  );

  assert.equal(
    computeNetworkRedirectUrl({
      requestHost: '192.168.1.50',
      requestProtocol: 'http',
      previousPort: 80,
      previousHttpsEnabled: false,
      previousHttpsPort: 443,
      nextMode: 'dhcp',
      nextPort: 80,
      nextHttpsEnabled: true,
      nextHttpsPort: 8443,
    }),
    'https://192.168.1.50:8443/'
  );
});

test('deploy/monolith-network-helper applies ifupdown/networkd, deduplicates /etc/network/interfaces, configures Nginx/Caddy Unix socket + HTTPS, and triggers 60s Smart DHCP Fallback', () => {
  const helperScript = path.resolve(process.cwd(), 'deploy', 'monolith-network-helper');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-net-helper-test-'));

  try {
    const netMain = path.join(tmpRoot, 'etc', 'network', 'interfaces');
    const ifupdownDir = path.join(tmpRoot, 'etc', 'network', 'interfaces.d');
    const nginxAvail = path.join(tmpRoot, 'etc', 'nginx', 'sites-available');
    const nginxEnabled = path.join(tmpRoot, 'etc', 'nginx', 'sites-enabled');
    const caddyFile = path.join(tmpRoot, 'etc', 'caddy', 'Caddyfile');
    const stateFile = path.join(tmpRoot, 'etc', 'monolith-nas', 'network-state.json');
    const dryLog = path.join(tmpRoot, 'net-dry.log');

    for (const d of [ifupdownDir, nginxAvail, nginxEnabled, path.dirname(caddyFile), path.dirname(stateFile)]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.writeFileSync(
      netMain,
      [
        'auto lo',
        'iface lo inet loopback',
        'allow-hotplug eth0',
        'iface eth0 inet dhcp',
      ].join('\n') + '\n',
      'utf8'
    );
    fs.writeFileSync(caddyFile, ':80 {\n    reverse_proxy 127.0.0.1:3000\n}\n', 'utf8');
    fs.writeFileSync(path.join(nginxEnabled, 'default'), 'server { listen 80 default_server; }\n', 'utf8');

    const baseEnv = {
      ...process.env,
      MONOLITH_NETWORK_DRY_RUN: '1',
      MONOLITH_TEST_ROOTFS: tmpRoot,
      MONOLITH_NETWORK_STATE_FILE: stateFile,
      MONOLITH_NETWORK_DRY_RUN_LOG: dryLog,
    };

    // 1. Apply Static IP + custom HTTP 8080 + HTTPS 8443 via ifupdown
    execFileSync(
      helperScript,
      ['apply-network', 'eth0', 'static', '8080', '1', '8443', '192.168.10.50', '255.255.255.0', '192.168.10.1', '1.1.1.1,8.8.8.8'],
      { env: baseEnv }
    );

    const updatedMain = fs.readFileSync(netMain, 'utf8');
    assert.ok(updatedMain.includes('# [monolith-managed] allow-hotplug eth0'));
    assert.ok(updatedMain.includes('# [monolith-managed] iface eth0 inet dhcp'));
    assert.ok(updatedMain.includes('source /etc/network/interfaces.d/*'));

    const lanFile = fs.readFileSync(path.join(ifupdownDir, 'monolith-lan'), 'utf8');
    assert.ok(lanFile.includes('iface eth0 inet static'));
    assert.ok(lanFile.includes('address 192.168.10.50'));
    assert.ok(lanFile.includes('gateway 192.168.10.1'));

    assert.equal(fs.existsSync(path.join(nginxEnabled, 'default')), false);
    const nginxConf = fs.readFileSync(path.join(nginxAvail, 'monolith-nas.conf'), 'utf8');
    assert.ok(nginxConf.includes('listen 8080 default_server;'));
    assert.ok(nginxConf.includes('listen 8443 ssl default_server;'));
    assert.ok(nginxConf.includes('proxy_pass http://unix:/run/monolith/monolith.sock:;'));
    assert.ok(nginxConf.includes('proxy_set_header Host $http_host;'));
    assert.ok(nginxConf.includes('proxy_set_header X-Forwarded-Host $http_host;'));
    assert.equal(nginxConf.includes('proxy_set_header Host $host;'), false);
    assert.equal(nginxConf.includes('127.0.0.1:3000'), false);

    const caddyConf = fs.readFileSync(caddyFile, 'utf8');
    assert.ok(caddyConf.includes(':8080'));
    assert.ok(caddyConf.includes('reverse_proxy unix//run/monolith/monolith.sock'));

    const stateAfterStatic = readHostNetworkState(stateFile);
    assert.ok(stateAfterStatic);
    assert.equal(stateAfterStatic.mode, 'static');
    assert.equal(stateAfterStatic.httpPort, 8080);
    assert.equal(stateAfterStatic.httpsEnabled, true);
    assert.equal(stateAfterStatic.httpsPort, 8443);

    // 2. Smart DHCP Fallback probe sequence (unreachable gateway >= 60s reverts to DHCP, keeps ports)
    const t0Out = execFileSync(helperScript, ['dhcp-fallback-check'], {
      env: { ...baseEnv, MONOLITH_TEST_GW_REACHABLE: '0', MONOLITH_TEST_NOW_EPOCH: '1000' },
      encoding: 'utf8',
    });
    assert.match(t0Out, /MONOLITH_GATEWAY_PROBE_PENDING/);
    assert.equal(readHostNetworkState(stateFile)?.mode, 'static');
    assert.equal(readHostNetworkState(stateFile)?.unreachableSince, 1000);

    const t45Out = execFileSync(helperScript, ['dhcp-fallback-check'], {
      env: { ...baseEnv, MONOLITH_TEST_GW_REACHABLE: '0', MONOLITH_TEST_NOW_EPOCH: '1045' },
      encoding: 'utf8',
    });
    assert.match(t45Out, /MONOLITH_GATEWAY_UNREACHABLE_45s/);
    assert.equal(readHostNetworkState(stateFile)?.mode, 'static');

    const t61Out = execFileSync(helperScript, ['dhcp-fallback-check'], {
      env: { ...baseEnv, MONOLITH_TEST_GW_REACHABLE: '0', MONOLITH_TEST_NOW_EPOCH: '1061' },
      encoding: 'utf8',
    });
    assert.match(t61Out, /MONOLITH_DHCP_FALLBACK_REVERTED/);

    const stateAfterFallback = readHostNetworkState(stateFile);
    assert.ok(stateAfterFallback);
    assert.equal(stateAfterFallback.mode, 'dhcp');
    assert.equal(stateAfterFallback.httpPort, 8080);
    assert.equal(stateAfterFallback.httpsEnabled, true);
    assert.equal(stateAfterFallback.httpsPort, 8443);
    assert.ok(stateAfterFallback.fallbackTriggeredAt);
    assert.ok(fs.readFileSync(path.join(ifupdownDir, 'monolith-lan'), 'utf8').includes('iface eth0 inet dhcp'));

    // 3. Also test systemd-networkd backend rendering
    execFileSync(
      helperScript,
      ['apply-network', 'ens19', 'static', '80', '0', '443', '10.10.0.42', '255.255.255.0', '10.10.0.1', '9.9.9.9'],
      { env: { ...baseEnv, MONOLITH_TEST_NET_BACKEND: 'networkd' } }
    );
    const networkdUnit = fs.readFileSync(path.join(tmpRoot, 'etc', 'systemd', 'network', '10-monolith-ens19.network'), 'utf8');
    assert.ok(networkdUnit.includes('Name=ens19'));
    assert.ok(networkdUnit.includes('Address=10.10.0.42/24'));
    assert.ok(networkdUnit.includes('Gateway=10.10.0.1'));
    assert.ok(networkdUnit.includes('DNS=9.9.9.9'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

