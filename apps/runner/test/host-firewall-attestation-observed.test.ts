import { afterEach, describe, expect, it, vi } from 'vitest';
import { HarnessError } from '@cloud-harness/contracts';

type DockerResult = { stdout: string; stderr: string; exitCode: number; truncated: boolean };

const docker = vi.hoisted(() => ({
  runDocker: vi.fn<(args: string[]) => Promise<DockerResult>>(),
  inspectNetwork: vi.fn<(name: string) => Promise<Record<string, unknown> | undefined>>()
}));

vi.mock('../src/docker-engine.js', () => docker);

import { HostFirewallAttestor } from '../src/host-firewall-attestor.js';

const network = {
  Driver: 'bridge',
  EnableIPv6: false,
  Options: {
    'com.docker.network.bridge.name': 'chm-egress0',
    'com.docker.network.bridge.enable_icc': 'false',
    'com.docker.network.bridge.enable_ip_masquerade': 'false'
  },
  IPAM: { Config: [{ Subnet: '172.30.240.0/24' }] }
};

const probe = (result: Partial<DockerResult>): DockerResult => ({ stdout: '', stderr: '', exitCode: 0, truncated: false, ...result });

afterEach(() => {
  docker.runDocker.mockReset();
  docker.inspectNetwork.mockReset();
});

describe('HostFirewallAttestor observed flag', () => {
  it('marks a probe that exits non-zero as unobserved', async () => {
    docker.inspectNetwork.mockResolvedValue(network);
    docker.runDocker.mockResolvedValue(probe({ exitCode: 125, stderr: 'daemon busy' }));
    const result = await new HostFirewallAttestor().verify();
    expect(result).toMatchObject({ ok: false, observed: false });
    expect(result.reason).toContain('exit code 125');
  });

  it('marks a probe that times out as unobserved', async () => {
    docker.inspectNetwork.mockResolvedValue(network);
    docker.runDocker.mockRejectedValue(new HarnessError('TIMEOUT', 'Docker operation timed out', 504, true));
    expect(await new HostFirewallAttestor().verify()).toMatchObject({ ok: false, observed: false });
  });

  it('marks a probe that exits 0 with no output as unobserved', async () => {
    docker.inspectNetwork.mockResolvedValue(network);
    docker.runDocker.mockResolvedValue(probe({ stdout: '  \n' }));
    expect(await new HostFirewallAttestor().verify()).toMatchObject({ ok: false, observed: false });
  });

  it('marks a network inspect Docker could not answer as unobserved', async () => {
    docker.inspectNetwork.mockRejectedValue(new HarnessError('UNAVAILABLE', 'Docker could not inspect network', 503, true));
    expect(await new HostFirewallAttestor().verify()).toMatchObject({ ok: false, observed: false });
    expect(docker.runDocker).not.toHaveBeenCalled();
  });

  it('keeps an absent network an observed violation', async () => {
    docker.inspectNetwork.mockResolvedValue(undefined);
    const result = await new HostFirewallAttestor().verify();
    expect(result.ok).toBe(false);
    expect(result.observed).not.toBe(false);
    expect(result.reason).toContain('is not found');
  });

  it('keeps a parsed ruleset that violates the policy an observed violation', async () => {
    docker.inspectNetwork.mockResolvedValue(network);
    docker.runDocker.mockResolvedValue(probe({ stdout: '*filter\n:FORWARD ACCEPT [0:0]\n-A FORWARD -j ACCEPT\nCOMMIT\n' }));
    const result = await new HostFirewallAttestor().verify();
    expect(result.ok).toBe(false);
    expect(result.observed).not.toBe(false);
  });
});

describe('HostFirewallAttestor thrown checks', () => {
  it('keeps an exception from checking a network that was read an observed failure', async () => {
    // A malformed IPAM block makes the network check throw on data Docker did return.
    docker.inspectNetwork.mockResolvedValue({ ...network, IPAM: { Config: 'not-a-list' } });
    const result = await new HostFirewallAttestor().verify();
    expect(result.ok).toBe(false);
    expect(result.observed).not.toBe(false);
  });
});
