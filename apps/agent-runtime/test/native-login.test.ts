import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { connect, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CODEX_DISABLED_FEATURES } from '../src/managed-cli/descriptors.js';
import { ManagedCliWorker } from '../src/managed-cli/managed-cli-worker.js';
import { insideNativeHome, nativeCliLaunch, type NativeLaunchContext } from '../src/managed-cli/native-login.js';
import { createProviderEgressProxy, isForbiddenAddress, parseAllowedHosts, resolveTarget } from '../src/provider-egress-proxy.js';
import { JsonlWriter } from '../src/jsonl.js';
import { BoundedOutput } from '../src/output.js';
import { OutputRecordSchema, StartRecordSchema, type StartRecord } from '../src/protocol-schemas.js';
import { createRedactor } from '../src/redaction.js';
import { captureOutput, createStartRecord } from './helpers.js';

const LEASE = 'lease-secret-value-0123456789';
const NATIVE_HOME = '/run/cloud-harness/native-home';
const PROXY = 'http://provider-egress:3128';

function start(runtime: 'codex' | 'claude-code'): StartRecord {
  const base = createStartRecord({ prompt: 'summarise', runtime, gateway: { profile: 'test-profile', lease: LEASE } });
  return StartRecordSchema.parse({ ...base, model: { ...base.model, api: 'openai-responses' } });
}

function context(runtime: 'codex' | 'claude-code'): NativeLaunchContext {
  return {
    start: start(runtime),
    toolServer: { command: '/usr/local/bin/node', args: ['/app/tool-server-entry.js'], env: { CLOUD_HARNESS_TOOL_SOCKET: '/tmp/run/tools.sock' } },
    workDir: '/tmp/run/work',
    runHome: '/tmp/run/home',
    native: { homeDir: NATIVE_HOME, proxyUrl: PROXY }
  };
}

describe('native-login CLI launch', () => {
  it('runs Codex on the mounted login through the proxy, with every API-key restriction and no gateway provider', () => {
    const launch = nativeCliLaunch('codex', context('codex'));
    const joined = launch.args.join(' ');
    expect(joined).not.toContain('model_providers');
    expect(joined).not.toContain('model_provider=');
    expect(launch.args).toContain('cli_auth_credentials_store="file"');
    expect(launch.args).toContain('--ignore-user-config');
    for (const feature of CODEX_DISABLED_FEATURES) expect(joined).toContain(`--disable ${feature}`);
    expect(launch.env).toMatchObject({ CODEX_HOME: NATIVE_HOME, HOME: '/tmp/run/home', HTTPS_PROXY: PROXY, https_proxy: PROXY });
    expect(JSON.stringify(launch)).not.toContain(LEASE);
    expect(launch.env).not.toHaveProperty('CLOUD_HARNESS_RELAY_KEY');
    expect(launch.files).toEqual([]);
  });

  it('runs Claude Code on its config dir without any Anthropic key or base URL, writing nothing into the login', () => {
    const launch = nativeCliLaunch('claude-code', context('claude-code'));
    expect(launch.env).toMatchObject({ CLAUDE_CONFIG_DIR: NATIVE_HOME, HTTPS_PROXY: PROXY, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' });
    expect(launch.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(launch.env).not.toHaveProperty('ANTHROPIC_BASE_URL');
    expect(launch.args).toEqual(expect.arrayContaining(['--tools', '', '--strict-mcp-config']));
    for (const file of launch.files) expect(insideNativeHome(NATIVE_HOME, file.path)).toBe(false);
    expect(JSON.stringify(launch)).not.toContain(LEASE);
  });

  it('knows what lies inside the credential home', () => {
    expect(insideNativeHome(NATIVE_HOME, NATIVE_HOME)).toBe(true);
    expect(insideNativeHome(NATIVE_HOME, `${NATIVE_HOME}/settings.json`)).toBe(true);
    expect(insideNativeHome(NATIVE_HOME, '/tmp/run/home/mcp.json')).toBe(false);
    expect(insideNativeHome(NATIVE_HOME, '/run/cloud-harness/native-home-other')).toBe(false);
  });
});

describe('managed CLI driver in native-login mode', () => {
  let gateway: HttpServer;
  let gatewayHits = 0;
  let tmpRoot: string;

  beforeEach(async () => {
    gatewayHits = 0;
    gateway = createHttpServer((_request, response) => { gatewayHits += 1; response.end('{}'); });
    await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
    tmpRoot = await mkdtemp(join(tmpdir(), 'native-cli-test-'));
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it('starts no gateway relay and hands the CLI the mounted home and the proxy', async () => {
    const nativeHome = join(tmpRoot, 'native-home');
    const captured = captureOutput();
    // A stand-in CLI that reports the login location and proxy it was given, then ends its turn.
    const script = [
      'const e=(x)=>process.stdout.write(JSON.stringify(x)+"\\n");',
      'process.stdin.resume();process.stdin.on("end",()=>{',
      'e({type:"thread.started",thread_id:"t"});',
      'e({type:"item.completed",item:{id:"m",type:"agent_message",text:`home=${process.env.CODEX_HOME} proxy=${process.env.HTTPS_PROXY} relay=${process.env.CLOUD_HARNESS_RELAY_KEY??"none"}`}});',
      'e({type:"turn.completed",usage:{input_tokens:1,cached_input_tokens:0,output_tokens:1}});});'
    ].join('');
    const worker = new ManagedCliWorker({
      output: new BoundedOutput(new JsonlWriter(captured.stream)),
      redactor: createRedactor(),
      gatewayBaseUrl: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/v1`,
      tmpRoot,
      nativeLogin: { homeDir: nativeHome, proxyUrl: PROXY },
      resolveLaunch: (launch) => ({ ...launch, command: process.execPath, args: ['-e', script] })
    });
    worker.receive(start('codex'));
    await worker.completion;
    const records = captured.records().map((record) => OutputRecordSchema.parse(record));
    expect(records.find((record) => record.type === 'terminal')).toMatchObject({ state: 'SUCCEEDED' });
    const text = records.flatMap((record) => record.type === 'event' && record.event.kind === 'text_delta' ? [record.event.text] : []).join('');
    expect(text).toBe(`home=${nativeHome} proxy=${PROXY} relay=none`);
    expect(gatewayHits).toBe(0);
    expect(JSON.stringify(captured.records())).not.toContain(LEASE);
    // The run's private directory is gone and nothing was written into the login.
    expect((await readdir(tmpRoot)).filter((entry) => entry.startsWith('managed-cli-'))).toEqual([]);
  });

  it('reports a failed native run with a fixed reason, never the CLI\'s own error text', async () => {
    const captured = captureOutput();
    const script = 'process.stdin.resume();process.stdin.on("end",()=>{process.stderr.write("refresh_token=sk-secret-login\\n");process.exit(3);});';
    const worker = new ManagedCliWorker({
      output: new BoundedOutput(new JsonlWriter(captured.stream)),
      redactor: createRedactor(),
      gatewayBaseUrl: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/v1`,
      tmpRoot,
      nativeLogin: { homeDir: join(tmpRoot, 'native-home'), proxyUrl: PROXY },
      resolveLaunch: (launch) => ({ ...launch, command: process.execPath, args: ['-e', script] })
    });
    worker.receive(start('codex'));
    await worker.completion;
    const terminal = captured.records().map((record) => OutputRecordSchema.parse(record)).find((record) => record.type === 'terminal');
    expect(terminal).toMatchObject({ state: 'FAILED' });
    expect(JSON.stringify(captured.records())).not.toContain('sk-secret-login');
  });

  it('reports a documented usage-limit exhaustion as a lifecycle class and a fixed reason, never the CLI\'s text', async () => {
    const captured = captureOutput();
    // A stand-in Claude Code that hits its subscription's included usage, as its rate_limit_event documents it.
    const script = [
      'const e=(x)=>process.stdout.write(JSON.stringify(x)+"\\n");',
      'process.stdin.resume();process.stdin.on("end",()=>{',
      'e({type:"system",subtype:"init"});',
      'e({type:"rate_limit_event",rate_limit_info:{status:"rejected",resetsAt:1900000000,errorCode:"credits_required"},uuid:"u",session_id:"s"});',
      'e({type:"result",subtype:"error_during_execution",is_error:true,result:"quota exceeded: insufficient credits for sk-secret-login"});process.exit(1);});'
    ].join('');
    const worker = new ManagedCliWorker({
      output: new BoundedOutput(new JsonlWriter(captured.stream)),
      redactor: createRedactor(),
      gatewayBaseUrl: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/v1`,
      tmpRoot,
      nativeLogin: { homeDir: join(tmpRoot, 'native-home'), proxyUrl: PROXY },
      resolveLaunch: (launch) => ({ ...launch, command: process.execPath, args: ['-e', script] })
    });
    worker.receive(start('claude-code'));
    await worker.completion;
    const records = captured.records().map((record) => OutputRecordSchema.parse(record));
    expect(records).toContainEqual(expect.objectContaining({
      type: 'event', event: { kind: 'lifecycle', phase: 'turn_ended', outcome: 'error', errorClass: 'quota_exhausted' }
    }));
    expect(records.find((record) => record.type === 'terminal')).toMatchObject({
      state: 'FAILED', error: expect.stringContaining('reported that the account\'s included usage is exhausted')
    });
    expect(JSON.stringify(captured.records())).not.toContain('sk-secret-login');
    expect(gatewayHits).toBe(0);
  });
});

describe('provider egress proxy', () => {
  const allowed = parseAllowedHosts('chatgpt.com, auth.openai.com,10.0.0.1,*.evil.com,');
  const publicResolver = async () => [{ address: '104.18.32.47' }];

  it('accepts only exact DNS names from the runner', () => {
    expect([...allowed]).toEqual(['chatgpt.com', 'auth.openai.com']);
  });

  it('tunnels only to an allowlisted host on 443 that resolves to public addresses', async () => {
    expect(await resolveTarget('chatgpt.com:443', allowed, publicResolver)).toBe('104.18.32.47');
    expect(await resolveTarget('chatgpt.com:80', allowed, publicResolver)).toBeUndefined();
    expect(await resolveTarget('api.chatgpt.com:443', allowed, publicResolver)).toBeUndefined();
    expect(await resolveTarget('example.com:443', allowed, publicResolver)).toBeUndefined();
    expect(await resolveTarget('104.18.32.47:443', allowed, publicResolver)).toBeUndefined();
    expect(await resolveTarget('chatgpt.com:443', allowed, async () => [{ address: '104.18.32.47' }, { address: '10.1.2.3' }])).toBeUndefined();
    expect(await resolveTarget('chatgpt.com:443', allowed, async () => { throw new Error('nxdomain'); })).toBeUndefined();
  });

  it('treats private, loopback, link-local, metadata and mapped addresses as forbidden', () => {
    for (const address of ['127.0.0.1', '10.0.0.1', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', 'not-an-ip']) {
      expect(isForbiddenAddress(address)).toBe(true);
    }
    expect(isForbiddenAddress('104.18.32.47')).toBe(false);
  });

  it('refuses plain HTTP and a CONNECT to a host that is not allowlisted', async () => {
    const proxy: Server = createProviderEgressProxy(allowed, publicResolver) as unknown as Server;
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const port = (proxy.address() as AddressInfo).port;
    const exchange = async (request: string) => await new Promise<string>((resolve) => {
      const socket = connect(port, '127.0.0.1', () => socket.write(request));
      let reply = '';
      socket.on('data', (chunk: Buffer) => { reply += chunk.toString('utf8'); });
      socket.on('close', () => resolve(reply));
      socket.on('error', () => resolve(reply));
    });
    try {
      expect(await exchange('GET http://chatgpt.com/ HTTP/1.1\r\nHost: chatgpt.com\r\nConnection: close\r\n\r\n')).toMatch(/^HTTP\/1\.1 403/u);
      expect(await exchange('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n')).toMatch(/^HTTP\/1\.1 403/u);
    } finally {
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });

  it('refuses tunnels over the connection cap and ends a setup that outlasts the connect timeout', async () => {
    const hanging = async (): Promise<{ address: string }[]> => await new Promise(() => undefined);
    const proxy = createProviderEgressProxy(allowed, hanging, { maxConnections: 1, connectTimeoutMs: 300, idleTimeoutMs: 1_000 }) as unknown as Server;
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const port = (proxy.address() as AddressInfo).port;
    const open = (): { reply: Promise<string> } => {
      const socket = connect(port, '127.0.0.1', () => socket.write('CONNECT chatgpt.com:443 HTTP/1.1\r\nHost: chatgpt.com:443\r\n\r\n'));
      let reply = '';
      socket.on('data', (chunk: Buffer) => { reply += chunk.toString('utf8'); });
      return { reply: new Promise((resolve) => { socket.on('close', () => resolve(reply)); socket.on('error', () => resolve(reply)); }) };
    };
    try {
      const first = open();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await open().reply).toMatch(/^HTTP\/1\.1 503/u);
      expect(await first.reply).toMatch(/^HTTP\/1\.1 504/u);
      // The slot is free again once the timed-out tunnel closed.
      expect(await open().reply).toMatch(/^HTTP\/1\.1 504/u);
    } finally {
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });
});
