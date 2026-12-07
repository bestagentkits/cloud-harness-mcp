import { describe, expect, it } from 'vitest';
import {
  inRepository, repositoryBranchLabel, repositoryChangesLabel, repositoryRegistryOf, repositoryUnpushedLabel, selectedRepository, withRepository
} from './repository-scope';

const apiId = `repo_${'a'.repeat(32)}`;
const webId = `repo_${'b'.repeat(32)}`;
const projection = {
  multiRepository: true,
  statusAvailable: true,
  repositories: [
    { repositoryId: apiId, alias: 'api', repositoryUrl: 'https://github.com/acme/api.git', access: 'read-write', primary: true, path: 'repos/api', branch: 'main', upstream: 'origin/main', ahead: 2, behind: 1, dirty: true, changedFiles: 3 },
    { repositoryId: webId, alias: 'web', repositoryUrl: 'https://github.com/acme/web.git', ref: 'develop', access: 'read-only', primary: false, path: 'repos/web', statusError: true },
    { alias: '', repositoryId: 'repo_dropped' }
  ]
};

describe('repository scope', () => {
  it('reads the explorer projection and drops entries without an alias or id', () => {
    const registry = repositoryRegistryOf(projection);
    expect(registry.multiRepository).toBe(true);
    expect(registry.statusAvailable).toBe(true);
    expect(registry.repositories.map((entry) => entry.alias)).toEqual(['api', 'web']);
    expect(registry.repositories[1]).toMatchObject({ readOnly: true, primary: false, ref: 'develop', statusError: true });
  });

  it('treats a single-repository workspace or a missing read as having no repositories', () => {
    expect(repositoryRegistryOf({ multiRepository: false, repositories: projection.repositories }).repositories).toEqual([]);
    expect(repositoryRegistryOf(undefined)).toEqual({ multiRepository: false, statusAvailable: false, repositories: [] });
  });

  it('selects by alias or stable id, and nothing else', () => {
    const { repositories } = repositoryRegistryOf(projection);
    expect(selectedRepository(repositories, 'web')?.alias).toBe('web');
    expect(selectedRepository(repositories, webId)?.alias).toBe('web');
    expect(selectedRepository(repositories, 'repos/web')).toBeUndefined();
    expect(selectedRepository(repositories, '')).toBeUndefined();
  });

  it('adds repositoryId only when a repository is selected', () => {
    expect(withRepository({ path: '.' }, '')).toEqual({ path: '.' });
    expect(withRepository({ path: '.' }, 'web')).toEqual({ path: '.', repositoryId: 'web' });
    expect(inRepository({ name: 'x' }, '')).toEqual({ name: 'x' });
    expect(inRepository({}, 'api')).toEqual({ repositoryId: 'api' });
  });

  it('never reports a checkout as clean without a status read', () => {
    const [api, web] = repositoryRegistryOf(projection).repositories;
    expect([repositoryBranchLabel(api!, true), repositoryChangesLabel(api!, true), repositoryUnpushedLabel(api!, true)])
      .toEqual(['main', 'Uncommitted changes (3 file(s))', '2 unpushed commit(s) · 1 behind']);
    expect([repositoryBranchLabel(web!, true), repositoryChangesLabel(web!, true), repositoryUnpushedLabel(web!, true)])
      .toEqual(['Not reported', 'Status unavailable', 'Not reported']);
    expect([repositoryBranchLabel(api!, false), repositoryChangesLabel(api!, false), repositoryUnpushedLabel(api!, false)])
      .toEqual(['Not reported', 'Not reported', 'Not reported']);
  });
});
