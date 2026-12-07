import { describe, expect, it } from 'vitest';
import {
  activeOverrides, cappedLifetimeNotice, defaultIdleSeconds, initialOpenWorkspaceDraft, instanceLifetimesOf, launchBlocked, launchIntentOf, lifetimeErrors, lifetimeLabel,
  lifetimeSeconds, openWorkspaceRequest, parseOpenWorkspaceDraft, repositoryError, restorableRepositoryUrl, serializeOpenWorkspaceDraft,
  skillPreviewOf, skillSetsOf, toolkitsOf
} from './open-workspace-model';

const SET = `skset_${'a'.repeat(20)}`;
const REV_A = `skrev_${'a'.repeat(20)}`;
const REV_B = `skrev_${'b'.repeat(20)}`;
const draft = (patch = {}) => ({ ...initialOpenWorkspaceDraft(), open: true, repositoryUrl: 'https://github.com/org/repo', ...patch });

describe('open workspace draft restore', () => {
  it('never stores a URL that carries credentials, a query or a fragment', () => {
    expect(restorableRepositoryUrl('https://github.com/org/repo')).toBe('https://github.com/org/repo');
    expect(restorableRepositoryUrl('https://user:token@github.com/org/repo')).toBe('');
    expect(restorableRepositoryUrl('https://github.com/org/repo?token=x')).toBe('');
    expect(restorableRepositoryUrl('http://github.com/org/repo')).toBe('');
    expect(serializeOpenWorkspaceDraft(draft({ repositoryUrl: 'https://u:p@host/r' }))).toMatchObject({ repositoryUrl: '' });
  });

  it('parses only allowlisted fields and values', () => {
    const parsed = parseOpenWorkspaceDraft({
      open: true, step: 'review', repositoryUrl: 'https://github.com/org/repo', networkProfile: 'bridge', secret: 'x',
      skillSetIds: [SET, SET, '../x'], skillOverrides: { lint: REV_A, 'bad name': REV_B }, presets: ['obra/superpowers', 'evil/kit'], agentkits: ['engineer', 'other'],
      launch: { key: 'not a key', intent: '{}' }
    });
    expect(parsed).toEqual({
      open: true, step: 'review', repositoryUrl: 'https://github.com/org/repo', ref: '', networkProfile: 'dependency-access',
      skillSetIds: [SET], skillOverrides: { lint: REV_A }, presets: ['obra/superpowers'], agentkits: ['engineer'],
      ttl: '', ttlUnit: 'hours', idleTtl: '', idleTtlUnit: 'minutes'
    });
    const key = 'c3f2b1a0-0000-4000-8000-000000000000';
    expect(parseOpenWorkspaceDraft({ launch: { key, intent: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } })?.launch).toEqual({ key, intent: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
    // A stored intent is only ever a digest; a raw request (which could hold a URL) is dropped.
    expect(parseOpenWorkspaceDraft({ launch: { key, intent: '{"repositoryUrl":"https://h/r?token=x"}' } })?.launch).toBeUndefined();
    expect(parseOpenWorkspaceDraft([])).toBeUndefined();
  });

  it('checks the repository URL before the runner does', () => {
    expect(repositoryError('')).toMatch(/Enter/);
    expect(repositoryError('git@github.com:org/repo')).toMatch(/valid URL|HTTPS/);
    expect(repositoryError('http://github.com/org/repo')).toMatch(/HTTPS/);
    expect(repositoryError('https://u:p@github.com/org/repo')).toMatch(/credentials/);
    expect(repositoryError('https://github.com/org/repo.git?private_token=x')).toMatch(/query and fragment/);
    expect(repositoryError('https://github.com/org/repo#x')).toMatch(/query and fragment/);
    expect(repositoryError('https://github.com/org/repo')).toBeUndefined();
  });
});

describe('open workspace launch intent', () => {
  it('is a stable SHA-256 digest that never contains the request', async () => {
    const request = { repositoryUrl: 'https://github.com/org/repo', ref: 'main' };
    const intent = await launchIntentOf(request);
    expect(intent).toMatch(/^[a-f0-9]{64}$/);
    expect(await launchIntentOf({ ...request })).toBe(intent);
    expect(await launchIntentOf({ ...request, ref: 'dev' })).not.toBe(intent);
    expect(intent).not.toContain('github');
  });
});

describe('open workspace request', () => {
  const sets = skillSetsOf({ sets: [{ id: SET, name: 'Core', generation: 4 }, { id: 'skset_nogen', name: 'Old' }] });
  const preview = skillPreviewOf({ resolved: [{}, {}], excluded: [], conflicts: [{ name: 'lint', candidates: [{ revisionId: REV_A, tier: 'library' }, { revisionId: REV_B, tier: 'set' }] }] });
  const catalog = toolkitsOf({ toolkits: [{ id: 'obra/superpowers', name: 'Superpowers' }, { id: 'evil/kit' }], licensedKits: [{ kitId: 'engineer', name: 'Engineer', defaultChannel: 'beta', available: true, credentialReady: false }] });

  it('reads sets, preview and the toolkit catalog', () => {
    expect(sets).toEqual([{ id: SET, name: 'Core', description: '', generation: 4 }, { id: 'skset_nogen', name: 'Old', description: '', generation: 0 }]);
    expect(preview.resolved).toBe(2);
    expect(catalog.presets.map((preset) => preset.id)).toEqual(['obra/superpowers']);
    expect(catalog.licensed[0]).toMatchObject({ kitId: 'engineer', channel: 'beta', ready: false });
  });

  it('blocks launch until every conflict has an override that names one of its candidates', () => {
    expect(launchBlocked(draft(), preview.conflicts)).toBe(true);
    expect(launchBlocked(draft({ skillOverrides: { lint: `skrev_${'c'.repeat(20)}` } }), preview.conflicts)).toBe(true);
    expect(launchBlocked(draft({ skillOverrides: { lint: REV_B } }), preview.conflicts)).toBe(false);
    expect(activeOverrides(draft({ skillOverrides: { lint: REV_B, gone: REV_A } }), preview.conflicts)).toEqual({ lint: REV_B });
  });

  it('fences each set by its generation and sends only owner-scoped, ready toolkits', () => {
    const request = openWorkspaceRequest(
      draft({ ref: ' main ', skillSetIds: [SET, 'skset_nogen'], skillOverrides: { lint: REV_B }, presets: ['obra/superpowers'], agentkits: ['engineer'] }),
      sets, preview.conflicts, catalog.licensed
    );
    expect(request).toEqual({
      repositoryUrl: 'https://github.com/org/repo', ref: 'main', networkProfile: 'dependency-access',
      skillSets: [{ skillSetId: SET, expectedGeneration: 4 }], skillOverrides: { lint: REV_B },
      toolkits: [{ kind: 'preset', id: 'obra/superpowers', scope: 'owner' }]
    });
    expect(openWorkspaceRequest(draft(), [], [], [])).not.toHaveProperty('ref');
  });
});

describe('open workspace requested lifetime', () => {
  const setting = (value: number, source = 'environment') => ({ value, source, runnerValue: value, min: 60, max: 86_400 });
  const settings = (maxWall: number) => ({ workspaceLifecycle: { revision: 1, settings: {
    maxActiveWorkspacesPerOwner: { value: 3, source: 'default', runnerValue: 3, min: 1, max: 64 },
    idleTtlSeconds: setting(300), wallTtlSeconds: setting(900), maxWallTtlSeconds: setting(maxWall), recoverableGraceSeconds: setting(3_600)
  } } });
  const instance = instanceLifetimesOf(settings(14_400));

  it('reads the instance default, ceiling and idle timeout from the lifecycle settings', () => {
    expect(instance).toEqual({ defaultSeconds: 900, maxSeconds: 14_400, defaultIdleSeconds: 300 });
    // The runner never treats a ceiling below the default lifetime as lower than the default.
    expect(instanceLifetimesOf(settings(600))?.maxSeconds).toBe(900);
    expect(instanceLifetimesOf({})).toBeUndefined();
    expect(instanceLifetimesOf({ workspaceLifecycle: { revision: 1, settings: {} } })).toBeUndefined();
  });

  it('converts whole minutes and hours to seconds and refuses anything else', () => {
    expect(lifetimeSeconds('', 'hours')).toBeUndefined();
    expect(lifetimeSeconds('  ', 'minutes')).toBeUndefined();
    expect(lifetimeSeconds('2', 'hours')).toBe(7_200);
    expect(lifetimeSeconds(' 45 ', 'minutes')).toBe(2_700);
    for (const raw of ['1.5', '-1', '0', '1e3', 'abc', '1234567']) expect(lifetimeSeconds(raw, 'minutes')).toBeNaN();
  });

  it('checks the contract bounds always and the instance ceiling when it is readable', () => {
    expect(lifetimeErrors(draft(), instance)).toEqual({});
    expect(lifetimeErrors(draft({ ttl: '4', ttlUnit: 'hours' }), instance)).toEqual({});
    expect(lifetimeErrors(draft({ ttl: '5', ttlUnit: 'hours' }), instance).ttl).toMatch(/at most 240 min \(4 h\)/);
    // Without a readable ceiling only the contract bounds apply; the runner clamps the rest.
    expect(lifetimeErrors(draft({ ttl: '5', ttlUnit: 'hours' }), undefined)).toEqual({});
    expect(lifetimeErrors(draft({ ttl: '25', ttlUnit: 'hours' }), undefined).ttl).toMatch(/from 1 min to 1440 min \(24 h\)/);
    expect(lifetimeErrors(draft({ ttl: '1.5', ttlUnit: 'hours' }), undefined).ttl).toMatch(/whole minutes or hours/);
    expect(lifetimeErrors(draft({ idleTtl: '13', idleTtlUnit: 'hours' }), undefined).idleTtl).toMatch(/to 720 min \(12 h\)/);
  });

  it('keeps the idle timeout within the requested or default lifetime', () => {
    expect(lifetimeErrors(draft({ ttl: '30', ttlUnit: 'minutes', idleTtl: '45', idleTtlUnit: 'minutes' }), instance).idleTtl).toMatch(/cannot exceed the workspace lifetime \(30 min\)/);
    expect(lifetimeErrors(draft({ idleTtl: '20', idleTtlUnit: 'minutes' }), instance).idleTtl).toMatch(/\(15 min\)/);
    expect(lifetimeErrors(draft({ ttl: '2', idleTtl: '60', idleTtlUnit: 'minutes' }), instance)).toEqual({});
    expect(lifetimeErrors(draft({ idleTtl: '20', idleTtlUnit: 'minutes' }), undefined)).toEqual({});
  });

  it('sends ttlSeconds and idleTtlSeconds only when requested, so a changed lifetime is a new intent', async () => {
    const plain = openWorkspaceRequest(draft(), [], [], []);
    expect(plain).not.toHaveProperty('ttlSeconds');
    expect(plain).not.toHaveProperty('idleTtlSeconds');
    const requested = openWorkspaceRequest(draft({ ttl: '3', ttlUnit: 'hours', idleTtl: '30', idleTtlUnit: 'minutes' }), [], [], []);
    expect(requested).toMatchObject({ ttlSeconds: 10_800, idleTtlSeconds: 1_800 });
    expect(await launchIntentOf(requested)).not.toBe(await launchIntentOf(plain));
    // The same seconds in another unit is the same request, so the same intent.
    expect(await launchIntentOf(openWorkspaceRequest(draft({ ttl: '180', ttlUnit: 'minutes', idleTtl: '30', idleTtlUnit: 'minutes' }), [], [], [])))
      .toBe(await launchIntentOf(requested));
  });

  it('restores the typed lifetime and its unit, dropping unknown units', () => {
    const parsed = parseOpenWorkspaceDraft({ ttl: '6', ttlUnit: 'hours', idleTtl: '45', idleTtlUnit: 'days' });
    expect(parsed).toMatchObject({ ttl: '6', ttlUnit: 'hours', idleTtl: '45', idleTtlUnit: 'minutes' });
    expect(parseOpenWorkspaceDraft({ ttl: '9'.repeat(40) })?.ttl).toHaveLength(12);
  });

  it('shows the idle timeout the runner grants: the default, never longer than the lifetime', () => {
    expect(defaultIdleSeconds(draft(), instance)).toBe(300);
    expect(defaultIdleSeconds(draft({ ttl: '2', ttlUnit: 'minutes' }), instance)).toBe(120);
    expect(defaultIdleSeconds(draft({ ttl: '2', ttlUnit: 'hours' }), instance)).toBe(300);
    expect(defaultIdleSeconds(draft({ ttl: 'abc' }), instance)).toBe(300);
    expect(defaultIdleSeconds(draft(), undefined)).toBeUndefined();
    expect(lifetimeLabel('', 'minutes', defaultIdleSeconds(draft({ ttl: '2', ttlUnit: 'minutes' }), instance))).toBe('Instance default (2 min)');
  });

  it('labels the lifetime for review and reports a capped grant', () => {
    expect(lifetimeLabel('', 'hours', 900)).toBe('Instance default (15 min)');
    expect(lifetimeLabel('', 'hours', undefined)).toBe('Instance default');
    expect(lifetimeLabel('2', 'hours', 900)).toBe('120 min (2 h)');
    // The BFF `workspace_open` projection: the workspace fields plus only these three lifetime fields.
    const opened = (lifetime: Record<string, unknown>) => ({ workspaceId: 'ws_1', status: 'ACTIVE', version: 1, lifetime });
    expect(cappedLifetimeNotice(opened({ requestedSeconds: 36_000, grantedSeconds: 14_400, capped: true }))).toMatch(/240 min \(4 h\)/);
    expect(cappedLifetimeNotice(opened({ requestedSeconds: 3_600, grantedSeconds: 3_600, capped: false }))).toBeUndefined();
    // A default lifetime has no requested value in the projection and is never capped.
    expect(cappedLifetimeNotice(opened({ grantedSeconds: 900, capped: false }))).toBeUndefined();
    expect(cappedLifetimeNotice({ workspaceId: 'ws_1', status: 'ACTIVE' })).toBeUndefined();
  });
});
