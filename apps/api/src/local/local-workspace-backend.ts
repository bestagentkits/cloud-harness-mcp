import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { readdir, readFile } from 'node:fs/promises';
import { applyGuidanceActivity, ExecEnvSchema, generateIdempotencyKey, isModelToolOperation, sanitizeAndAttributeProvenance, type GitHubRepositoryCreateCapability, type GuidanceProfile, type RunnerOperation, type RunnerResponse } from '@cloud-harness/contracts';
import type { OperationBackend } from '../operation-backend.js';
import type { CliOptions } from '../cli-options.js';
import { LocalPathPolicy } from './local-path-policy.js';
import { LocalWorkerClient } from './local-worker-client.js';
import { LocalOperationManager } from './local-operation-manager.js';

const opaqueId = (prefix: string) => `${prefix}_${randomBytes(24).toString('base64url')}`;

const REPOSITORY_CREATE_UNSUPPORTED = 'github_repository_create is unsupported in local mode because it needs the remote runner\'s GitHub App broker; use the remote MCP endpoint';
const REPOSITORIES_LIST_UNSUPPORTED = 'github_repositories_list is unsupported in local mode because it needs the remote runner\'s GitHub App broker; use the remote MCP endpoint';

/** Local mode has no GitHub App broker, so repository creation is never available. */
const LOCAL_REPOSITORY_CREATE_CAPABILITY: GitHubRepositoryCreateCapability = {
  tool: 'github_repository_create',
  available: false,
  organizations: [],
  personalAccounts: false,
  requiredPermission: 'administration:write',
  reason: REPOSITORY_CREATE_UNSUPPORTED
};

export class LocalWorkspaceBackend implements OperationBackend {
  public readonly workspaceId: string;
  private status: 'ACTIVE' | 'CLOSED' = 'ACTIVE';
  private readonly createdAt: number;
  private lastActivityAt: number;
  private readonly pathPolicy: LocalPathPolicy;
  private readonly workerClient: LocalWorkerClient;
  private readonly operationManager: LocalOperationManager;

  constructor(
    public readonly canonicalRoot: string,
    public readonly options: CliOptions,
    workerScriptPath?: string,
    workspaceId?: string
  ) {
    this.workspaceId = workspaceId ?? opaqueId('ws_local');
    this.createdAt = Date.now();
    this.lastActivityAt = Date.now();
    this.pathPolicy = new LocalPathPolicy(canonicalRoot);
    this.workerClient = new LocalWorkerClient(canonicalRoot, workerScriptPath);
    this.operationManager = new LocalOperationManager(this.pathPolicy, options.env);
  }

  getInstructions(): string {
    return `This is a Cloud Harness local stdio workspace. Operations execute against the selected project folder (${this.canonicalRoot}) with host-user permissions. The workspace is already open (workspaceId: "${this.workspaceId}"). Path confinement prevents tool path escapes; commands run with host authority.`;
  }

  get closed(): boolean {
    return this.status === 'CLOSED';
  }

  getPublicRecord() {
    return {
      workspaceId: this.workspaceId,
      repositoryUrl: `local://${this.canonicalRoot}`,
      ref: 'HEAD',
      status: this.status,
      networkProfile: 'local-host',
      createdAt: new Date(this.createdAt).toISOString(),
      lastActivityAt: new Date(this.lastActivityAt).toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000 * 365).toISOString(),
      leaseState: this.status === 'ACTIVE' ? 'ACTIVE' : 'EXPIRED',
      canRenewLease: false,
      availableActions: this.status === 'ACTIVE'
        ? ['workspace_lease_renew', 'workspace_recover', 'workspace_close', 'workspace_context', 'workspace_finalize']
        : []
    };
  }

  private getCapabilities() {
    const gitNetwork = Boolean(this.options.gitNetwork);
    const gitPush = Boolean(this.options.gitPush);
    return {
      workspaceId: this.workspaceId,
      repository: `local://${this.canonicalRoot}`,
      repositoryUrl: `local://${this.canonicalRoot}`,
      capabilities: {
        repository: {
          read: true,
          push: gitPush,
          issuesRead: false,
          issuesWrite: false,
          pullRequestsRead: false,
          pullRequestsWrite: false
        },
        workspace: {
          mode: 'local',
          platform: process.platform,
          gitNetwork,
          gitPush,
          sandboxed: false,
          shell: true,
          tasks: true,
          sessions: true,
          deployments: true,
          privileged: false,
          networkProfile: 'local-host',
          defaultNetworkProfile: 'local-host'
        },
        mode: 'local',
        platform: process.platform,
        gitNetwork,
        gitPush,
        sandboxed: false
      },
      permissions: {
        contents: { read: true, write: true },
        issues: { read: false, write: false },
        pullRequests: { read: false, write: false }
      },
      operations: {
        gitFetch: gitNetwork,
        gitPull: gitNetwork,
        gitPush,
        issueList: false,
        issueView: false,
        issueCreate: false,
        issueComment: false,
        issueUpdate: false,
        issuePublish: false,
        labelCreate: false,
        pullRequestList: false,
        pullRequestView: false,
        pullRequestDiff: false,
        pullRequestCreate: false,
        commitList: false,
        compare: false,
        fileRead: false,
        treeList: false,
        repositoryInfo: false,
        codeSearch: false,
        batchRead: false,
        releaseList: false,
        tagList: false,
        execRun: true,
        privilegedExec: false,
        deploymentsRun: true
      }
    };
  }
  async close(): Promise<void> {
    this.status = 'CLOSED';
    await this.operationManager.stopWorkspace(this.workspaceId);
  }

  async call(
    operation: RunnerOperation,
    input: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<RunnerResponse> {
    this.lastActivityAt = Date.now();

    if (operation === 'workspace_list') {
      if (this.status === 'CLOSED') {
        return { ok: true, message: 'Listed 0 workspaces', data: { workspaces: [] }, truncated: false };
      }
      return {
        ok: true,
        message: 'Listed 1 workspace',
        data: { workspaces: [this.getPublicRecord()] },
        truncated: false
      };
    }

    const multiRepositoryOperations: readonly string[] = ['workspace_repos_list', 'workspace_repo_status', 'workspace_repo_add', 'workspace_repo_remove', 'workspace_repos_finalize'];
    // Only the search tools take `scope: "all"`; memories and knowledge have their own unrelated scope.
    const allRepositories = input.scope === 'all';
    if (multiRepositoryOperations.includes(operation) || input.repositoryId !== undefined || allRepositories) {
      const selector = input.repositoryId !== undefined ? 'repositoryId' : allRepositories ? 'scope "all"' : operation;
      const message = `${selector} is unsupported in local mode because a local workspace is one directory chosen at startup; multi-repository workspaces need the remote runner`;
      return { ok: false, message, error: { code: 'INVALID_INPUT', message, retryable: false }, truncated: false };
    }

    if (operation === 'bash' && input.target === 'toolbox') {
      const message = 'the bash toolbox target is unsupported in local mode because it needs the remote runner\'s disposable containers; use target "workspace"';
      return { ok: false, message, error: { code: 'INVALID_INPUT', message, retryable: false }, truncated: false };
    }

    if (operation.startsWith('packages_')) {
      const message = `${operation} is unsupported in local mode because managed toolbox packages need the remote runner's isolated builder and release store; install project tools in the workspace instead`;
      return { ok: false, message, error: { code: 'INVALID_INPUT', message, retryable: false }, truncated: false };
    }

    if (isModelToolOperation(operation)) {
      const message = `${operation} is unsupported in local mode because model profiles live in the remote runner; use the remote MCP endpoint or the Dashboard`;
      return { ok: false, message, error: { code: 'INVALID_INPUT', message, retryable: false }, truncated: false };
    }

    if (operation === 'workspace_open') {
      return {
        ok: false,
        message: 'workspace_open is unsupported in local stdio mode because the workspace is selected at startup via --workspace',
        error: {
          code: 'INVALID_INPUT',
          message: 'workspace_open is unsupported in local stdio mode because the workspace is selected at startup via --workspace',
          retryable: false
        },
        truncated: false
      };
    }

    if (['artifacts_snapshot', 'artifacts_list', 'artifacts_read', 'artifacts_restore', 'artifacts_delete'].includes(operation)) {
      return {
        ok: false,
        message: `${operation} is unsupported in local stdio mode because retained artifacts require remote runner storage`,
        error: {
          code: 'INVALID_INPUT',
          message: `${operation} is unsupported in local stdio mode because retained artifacts require remote runner storage`,
          retryable: false
        },
        truncated: false
      };
    }
    if (operation === 'task_recipe') {
      const message = 'task_recipe is unsupported in local mode because recipe approvals live in the remote runner; run the command with exec_run instead';
      return { ok: false, message, error: { code: 'NOT_SUPPORTED', message, retryable: false, operation }, truncated: false };
    }
    if (operation === 'github_repository_create') {
      return {
        ok: false,
        message: REPOSITORY_CREATE_UNSUPPORTED,
        error: { code: 'NOT_SUPPORTED', message: REPOSITORY_CREATE_UNSUPPORTED, retryable: false, operation },
        truncated: false
      };
    }
    if (operation === 'github_repositories_list') {
      return {
        ok: false,
        message: REPOSITORIES_LIST_UNSUPPORTED,
        error: { code: 'NOT_SUPPORTED', message: REPOSITORIES_LIST_UNSUPPORTED, retryable: false, operation },
        truncated: false
      };
    }
    if (operation === 'secrets_list') {
      return {
        ok: false,
        message: 'secrets_list is unsupported in local stdio mode because retained environment secrets require remote runner storage',
        error: {
          code: 'INVALID_INPUT',
          message: 'secrets_list is unsupported in local stdio mode because retained environment secrets require remote runner storage',
          retryable: false
        },
        truncated: false
      };
    }
    if (operation === 'agent_events') {
      return {
        ok: false,
        message: 'agent_events is unsupported in local stdio mode because coding agents run on the remote runner',
        error: {
          code: 'INVALID_INPUT',
          message: 'agent_events is unsupported in local stdio mode because coding agents run on the remote runner',
          retryable: false
        },
        truncated: false
      };
    }

    if (operation === 'workspace_capabilities') {
      if (input.workspaceId && input.workspaceId !== this.workspaceId) {
        return {
          ok: false,
          message: 'workspace not found',
          error: { code: 'NOT_FOUND', message: 'workspace not found', retryable: false },
          truncated: false
        };
      }
      return {
        ok: true,
        message: 'Workspace capabilities retrieved',
        data: { ...this.getCapabilities(), githubRepositoryCreate: LOCAL_REPOSITORY_CREATE_CAPABILITY },
        truncated: false
      };
    }

    if (operation === 'workspace_status') {
      if ((input.workspaceId && input.workspaceId !== this.workspaceId) || this.status === 'CLOSED') {
        return {
          ok: false,
          message: 'workspace not found',
          error: { code: 'NOT_FOUND', message: 'workspace not found', retryable: false },
          truncated: false
        };
      }
      const caps = this.getCapabilities();
      return {
        ok: true,
        message: 'Workspace status retrieved',
        data: {
          ...this.getPublicRecord(),
          root: this.canonicalRoot,
          capabilities: caps.capabilities,
          permissions: caps.permissions,
          operations: caps.operations
        },
        truncated: false
      };
    }

    if (operation === 'workspace_context') {
      if (input.workspaceId && input.workspaceId !== this.workspaceId) {
        return {
          ok: false,
          message: 'workspace not found',
          error: { code: 'NOT_FOUND', message: 'workspace not found', retryable: false },
          truncated: false
        };
      }
      if (this.status === 'CLOSED') {
        return {
          ok: false,
          message: 'workspace is closed',
          error: { code: 'NOT_FOUND', message: 'workspace is closed', retryable: false },
          truncated: false
        };
      }
      const caps = this.getCapabilities();
      let manifest: unknown = undefined;
      try {
        const scanRes = await this.workerClient.call('workspace_context', input, signal);
        if (scanRes.ok && scanRes.data && typeof scanRes.data === 'object' && 'manifest' in scanRes.data) {
          const rawManifest = scanRes.data.manifest as Record<string, unknown>;
          const rawItems = Array.isArray(rawManifest.items) ? rawManifest.items : [];
          const maxBytes = Math.min(Math.max(Number((input as { maxBytes?: number }).maxBytes || 32768), 4096), 131072);
          const sanitizedItems: any[] = [];
          let accumulatedBytes = 0;
          let truncated = Boolean(rawManifest.truncated);
          const truncationReasons = Array.isArray(rawManifest.truncationReasons) ? [...rawManifest.truncationReasons] : [];

          // Instruction activity is decided by the same selection agent bootstrap uses, so the
          // manifest and an agent's injected guidance cannot disagree about which files apply.
          const attributedItems = applyGuidanceActivity((rawItems as Record<string, unknown>[]).map((rawItem) => sanitizeAndAttributeProvenance(rawItem, {
            partitionSource: 'repository',
            repositoryRoot: this.canonicalRoot
          })), (input as { clientProfile?: GuidanceProfile }).clientProfile ?? 'all');
          for (const item of attributedItems) {
            const itemBytes = Buffer.byteLength(JSON.stringify(item));
            if (accumulatedBytes + itemBytes > maxBytes) {
              truncated = true;
              if (!truncationReasons.includes('byte-budget')) truncationReasons.push('byte-budget');
              break;
            }
            sanitizedItems.push(item);
            accumulatedBytes += itemBytes;
          }

          const precedenceRank: Record<string, number> = {
            'built-in': 4,
            'owner': 3,
            'workspace': 2,
            'repository': 1
          };

          const mergeSkillItem = (sItem: any) => {
            const existingIdx = sanitizedItems.findIndex(it => it.id === sItem.id);
            if (existingIdx === -1) {
              const sBytes = Buffer.byteLength(JSON.stringify(sItem));
              if (accumulatedBytes + sBytes <= maxBytes) {
                sanitizedItems.push(sItem);
                accumulatedBytes += sBytes;
              } else {
                truncated = true;
                if (!truncationReasons.includes('byte-budget')) truncationReasons.push('byte-budget');
              }
              return;
            }
            const existing = sanitizedItems[existingIdx]!;
            const newRank = precedenceRank[sItem.provenance.source] || 0;
            const existingRank = precedenceRank[existing.provenance.source] || 0;
            if (newRank <= existingRank) return;
            // Replacement is byte-accounted: return the superseded item's serialized size to the
            // budget before admitting the higher-precedence candidate, so returnedBytes is never
            // stale and a replacement can never push the manifest past maxBytes.
            const sBytes = Buffer.byteLength(JSON.stringify(sItem));
            const existingBytes = Buffer.byteLength(JSON.stringify(existing));
            const nextBytes = accumulatedBytes - existingBytes + sBytes;
            if (nextBytes > maxBytes) {
              truncated = true;
              if (!truncationReasons.includes('byte-budget')) truncationReasons.push('byte-budget');
              return;
            }
            sanitizedItems[existingIdx] = sItem;
            accumulatedBytes = nextBytes;
          };

          // Scan trusted external owner and built-in skill partitions from local host
          const include = Array.isArray((input as any).include) ? (input as any).include : ['instructions', 'languages', 'test_commands', 'skills'];
          if (include.includes('skills')) {
            const ownerRoot = process.env.CH_OWNER_SKILLS_ROOT || '/opt/cloud-harness/owner-skills';
            try {
              const ownerEntries = await readdir(ownerRoot, { withFileTypes: true });
              for (const oe of ownerEntries) {
                if (oe.isDirectory()) {
                  const sFile = join(ownerRoot, oe.name, 'SKILL.md');
                  try {
                    const sRaw = await readFile(sFile);
                    const sHash = createHash('sha256').update(sRaw).digest('hex');
                    const sItem = sanitizeAndAttributeProvenance({
                      id: `ctx_skill_${oe.name}`,
                      kind: 'skill-summary',
                      format: 'skill-md',
                      path: sFile,
                      clients: ['all'],
                      contentSha256: sHash,
                      excerpt: `Skill "${oe.name}" (owner)`
                    }, {
                      partitionSource: 'owner',
                      trustedRoot: ownerRoot
                    });
                    mergeSkillItem(sItem);
                  } catch { /* skip */ }
                }
              }
            } catch { /* owner root absent */ }

            // Local stdio mode has no executor mount, so the operator-declared
            // `BUILTIN_SKILLS_ROOT` host directory is scanned directly; the fixed mount target
            // remains the fallback.
            const builtinRoot = process.env.BUILTIN_SKILLS_ROOT || '/opt/cloud-harness/skills';
            try {
              const builtinEntries = await readdir(builtinRoot, { withFileTypes: true });
              for (const be of builtinEntries) {
                if (be.isDirectory()) {
                  const sFile = join(builtinRoot, be.name, 'SKILL.md');
                  try {
                    const sRaw = await readFile(sFile);
                    const sHash = createHash('sha256').update(sRaw).digest('hex');
                    const sItem = sanitizeAndAttributeProvenance({
                      id: `ctx_skill_${be.name}`,
                      kind: 'skill-summary',
                      format: 'skill-md',
                      path: sFile,
                      clients: ['all'],
                      contentSha256: sHash,
                      excerpt: `Skill "${be.name}" (built-in)`
                    }, {
                      partitionSource: 'built-in',
                      trustedRoot: builtinRoot
                    });
                    mergeSkillItem(sItem);
                  } catch { /* skip */ }
                }
              }
            } catch { /* builtin root absent */ }
          }
          manifest = {
            contractVersion: 1,
            returnedBytes: accumulatedBytes,
            scannedFiles: typeof rawManifest.scannedFiles === 'number' ? rawManifest.scannedFiles : sanitizedItems.length,
            scannedSourceBytes: typeof rawManifest.scannedSourceBytes === 'number' ? rawManifest.scannedSourceBytes : accumulatedBytes,
            truncated,
            truncationReasons,
            cursor: typeof rawManifest.cursor === 'string' ? rawManifest.cursor : undefined,
            items: sanitizedItems,
            warnings: Array.isArray(rawManifest.warnings) ? rawManifest.warnings : []
          };
        }
      } catch {
        // local scan is non-blocking
      }
      return {
        ok: true,
        message: 'Workspace context',
        data: {
          workspace: {
            ...this.getPublicRecord(),
            root: this.canonicalRoot,
            capabilities: caps.capabilities,
            permissions: caps.permissions,
            operations: caps.operations
          },
          branch: 'HEAD',
          gitIdentity: {
            name: 'Cloud Harness Agent',
            email: 'agent@cloud-harness.local'
          },
          capabilities: caps.capabilities,
          permissions: caps.permissions,
          operations: caps.operations,
          ...(manifest ? { manifest } : {})
        },
        truncated: false
      };
    }

    if (operation === 'workspace_close') {
      if (input.workspaceId !== this.workspaceId) {
        return {
          ok: false,
          message: 'workspace not found',
          error: { code: 'NOT_FOUND', message: 'workspace not found', retryable: false },
          truncated: false
        };
      }
      await this.close();
      return {
        ok: true,
        message: 'Workspace closed',
        data: { workspaceId: this.workspaceId, status: 'CLOSED' },
        truncated: false
      };
    }

    if (operation === 'workspace_lease_renew') {
      if (input.workspaceId && input.workspaceId !== this.workspaceId) {
        return {
          ok: false,
          message: 'workspace not found',
          error: { code: 'NOT_FOUND', message: 'workspace not found', retryable: false },
          truncated: false
        };
      }
      if (this.status === 'CLOSED') {
        return {
          ok: false,
          message: 'workspace is closed and cannot be renewed',
          error: { code: 'EXPIRED', message: 'workspace is closed and cannot be renewed', retryable: false },
          truncated: false
        };
      }
      return {
        ok: true,
        message: 'Local workspace lease is permanent',
        data: { ...this.getPublicRecord(), leaseCapped: false },
        truncated: false
      };
    }

    if (operation === 'workspace_recover') {
      if (input.workspaceId && input.workspaceId !== this.workspaceId) {
        return {
          ok: false,
          message: 'workspace not found',
          error: { code: 'NOT_FOUND', message: 'workspace not found', retryable: false },
          truncated: false
        };
      }
      if (this.status === 'CLOSED') {
        return {
          ok: false,
          message: 'workspace is closed and cannot be recovered',
          error: { code: 'EXPIRED', message: 'workspace is closed and cannot be recovered', retryable: false },
          truncated: false
        };
      }
      const mode = (input.mode as string | undefined) ?? 'resume';
      if (mode === 'resume') {
        return {
          ok: true,
          message: 'Local workspace is already active',
          data: this.getPublicRecord(),
          truncated: false
        };
      }
      const workerRes = await this.workerClient.call('workspace_recover', input, signal);
      return {
        ...workerRes,
        data: {
          workspace: this.getPublicRecord(),
          ...(workerRes.data && typeof workerRes.data === 'object' ? workerRes.data : {})
        }
      };
    }

    if (this.status === 'CLOSED') {
      return {
        ok: false,
        message: 'workspace is closed',
        error: { code: 'NOT_FOUND', message: 'workspace is closed', retryable: false },
        truncated: false
      };
    }

    if (operation === 'github_read' && input.repository !== undefined) {
      return {
        ok: false,
        message: 'github_read with a repository reference is unsupported in local mode',
        error: { code: 'NOT_SUPPORTED', message: 'github_read with a repository reference is unsupported in local mode', retryable: false },
        truncated: false
      };
    }

    if (input.workspaceId !== this.workspaceId) {
      return {
        ok: false,
        message: 'workspace not found',
        error: { code: 'NOT_FOUND', message: 'workspace not found', retryable: false },
        truncated: false
      };
    }

    if (operation === 'github_action' || operation === 'github_read') {
      const action = typeof input.action === 'string' ? input.action : '';
      const scope = action.startsWith('pr_') ? 'pullRequests'
        : action.startsWith('issue_') || action === 'label_create' ? 'issues'
          : action.startsWith('commit_status_') ? 'statuses'
            : action.startsWith('check_runs_') ? 'checks'
              : action.startsWith('workflow_') ? 'actions'
                : undefined;
      const requiredCapability = operation === 'github_read'
        ? (scope ? `repository.${scope}Read` : 'repository.read')
        : `repository.${scope ?? 'issues'}Write`;
      return {
        ok: false,
        message: `${operation} is unsupported in local mode`,
        error: {
          code: 'REPOSITORY_OPERATION_NOT_AUTHORIZED',
          message: `${operation} is unsupported in local mode`,
          retryable: false,
          operation,
          repository: `local://${this.canonicalRoot}`,
          requiredCapability
        },
        truncated: false
      };
    }

    if (operation === 'exec_run' || operation === 'bash') {
      // `bash` with the workspace target is exec_run; its result also names the target.
      const target = operation === 'bash' ? { target: 'workspace' } : {};
      if (input.privileged === true) {
        return {
          ok: false,
          message: 'privileged execution is unsupported in local mode',
          error: {
            code: 'INVALID_INPUT',
            message: 'privileged execution is unsupported in local mode',
            retryable: false
          },
          truncated: false
        };
      }
      const env = input.env === undefined ? undefined : ExecEnvSchema.safeParse(input.env);
      if (env && !env.success) {
        const message = env.error.issues[0]?.message ?? 'env is invalid';
        return { ok: false, message, error: { code: 'INVALID_INPUT', message, retryable: false }, truncated: false };
      }
      try {
        const result = await this.operationManager.execRun(
          this.workspaceId,
          Array.isArray(input.argv) ? input.argv.map(String) : String(input.command || ''),
          typeof input.cwd === 'string' ? input.cwd : undefined,
          typeof input.timeoutMs === 'number' ? input.timeoutMs : 60_000,
          typeof input.maxOutputBytes === 'number' ? input.maxOutputBytes : 1_048_576,
          signal,
          env?.data
        );
        if (result.exitCode !== 0) {
          const msg = `Command exited with ${result.exitCode}`;
          return {
            ok: false,
            message: msg,
            data: { ...result, ...target },
            error: { code: 'CONFLICT', message: msg, retryable: false },
            truncated: result.truncated
          };
        }
        return {
          ok: true,
          message: `Command exited with ${result.exitCode}`,
          data: { ...result, ...target },
          truncated: result.truncated
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'exec_run failed';
        return {
          ok: false,
          message: msg,
          error: { code: 'INVALID_INPUT', message: msg, retryable: false },
          truncated: false
        };
      }
    }

    if (operation === 'shell_open') {
      try {
        const record = await this.operationManager.openShell(
          this.workspaceId,
          typeof input.cwd === 'string' ? input.cwd : undefined,
          typeof input.idempotencyKey === 'string' ? input.idempotencyKey : generateIdempotencyKey(),
          typeof input.maxOutputBytes === 'number' ? input.maxOutputBytes : 1_048_576
        );
        return {
          ok: true,
          message: 'Shell opened',
          data: { shellId: record.id, status: record.status },
          truncated: false
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'shell_open failed';
        return { ok: false, message: msg, error: { code: 'CONFLICT', message: msg, retryable: false }, truncated: false };
      }
    }

    if (operation === 'shell_io') {
      try {
        const text = typeof input.input === 'string' ? input.input : '';
        this.operationManager.shellIo(this.workspaceId, String(input.shellId || ''), text);
        const record = this.operationManager.shellIo(this.workspaceId, String(input.shellId || ''));
        const result = this.operationManager.viewSince(record, typeof input.cursor === 'string' ? input.cursor : undefined);
        return {
          ok: true,
          message: 'Shell IO processed',
          data: result.data,
          cursor: result.cursor,
          truncated: result.truncated
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'shell_io failed';
        return { ok: false, message: msg, error: { code: 'NOT_FOUND', message: msg, retryable: false }, truncated: false };
      }
    }

    if (operation === 'shell_close') {
      try {
        const record = this.operationManager.closeShell(this.workspaceId, String(input.shellId || ''));
        return {
          ok: true,
          message: 'Shell closed',
          data: { shellId: record.id, status: record.status },
          truncated: false
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'shell_close failed';
        return { ok: false, message: msg, error: { code: 'NOT_FOUND', message: msg, retryable: false }, truncated: false };
      }
    }

    if (operation === 'sessions_open') {
      try {
        const record = await this.operationManager.openSession(
          this.workspaceId,
          String(input.name || ''),
          typeof input.command === 'string' ? input.command : undefined,
          typeof input.cwd === 'string' ? input.cwd : undefined,
          typeof input.idempotencyKey === 'string' ? input.idempotencyKey : generateIdempotencyKey(),
          typeof input.maxOutputBytes === 'number' ? input.maxOutputBytes : 1_048_576
        );
        return {
          ok: true,
          message: 'Session started',
          data: { sessionId: record.id, status: record.status },
          truncated: false
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'sessions_open failed';
        return { ok: false, message: msg, error: { code: 'CONFLICT', message: msg, retryable: false }, truncated: false };
      }
    }

    if (operation === 'sessions_io') {
      try {
        const text = typeof input.input === 'string' ? input.input : '';
        this.operationManager.sessionIo(this.workspaceId, String(input.sessionId || ''), text);
        const record = this.operationManager.sessionIo(this.workspaceId, String(input.sessionId || ''));
        const result = this.operationManager.viewSince(record, typeof input.cursor === 'string' ? input.cursor : undefined);
        return {
          ok: true,
          message: 'Session output retrieved',
          data: result.data,
          cursor: result.cursor,
          truncated: result.truncated
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'sessions_io failed';
        return { ok: false, message: msg, error: { code: 'NOT_FOUND', message: msg, retryable: false }, truncated: false };
      }
    }

    if (operation === 'sessions_close') {
      try {
        const record = this.operationManager.closeSession(this.workspaceId, String(input.sessionId || ''));
        return {
          ok: true,
          message: 'Session closed',
          data: { sessionId: record.id, status: record.status },
          truncated: false
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'sessions_close failed';
        return { ok: false, message: msg, error: { code: 'NOT_FOUND', message: msg, retryable: false }, truncated: false };
      }
    }

    if (operation === 'sessions_list') {
      const sessions = this.operationManager.listSessions(this.workspaceId);
      return {
        ok: true,
        message: `Found ${sessions.length} sessions`,
        data: { sessions: sessions.map((s) => this.operationManager.view(s)) },
        truncated: false
      };
    }

    if (operation === 'tasks_run') {
      try {
        const record = await this.operationManager.runTask(
          this.workspaceId,
          String(input.command || ''),
          typeof input.cwd === 'string' ? input.cwd : undefined,
          typeof input.idempotencyKey === 'string' ? input.idempotencyKey : generateIdempotencyKey(),
          typeof input.timeoutMs === 'number' ? input.timeoutMs : 60_000,
          typeof input.maxOutputBytes === 'number' ? input.maxOutputBytes : 1_048_576,
          Array.isArray(input.dependsOn) ? (input.dependsOn as string[]) : []
        );
        return {
          ok: true,
          message: 'Task queued',
          data: { taskId: record.id, status: record.status },
          truncated: false
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'tasks_run failed';
        return { ok: false, message: msg, error: { code: 'INVALID_INPUT', message: msg, retryable: false }, truncated: false };
      }
    }

    if (operation === 'tasks_status') {
      try {
        const record = this.operationManager.task(this.workspaceId, String(input.taskId || ''));
        if (input.cursor !== undefined) {
          const result = this.operationManager.viewSince(record, typeof input.cursor === 'string' ? input.cursor : undefined);
          return {
            ok: true,
            message: 'Task status retrieved',
            data: result.data,
            cursor: result.cursor,
            truncated: result.truncated
          };
        }
        return {
          ok: true,
          message: 'Task status retrieved',
          data: this.operationManager.view(record),
          truncated: false
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'tasks_status failed';
        return { ok: false, message: msg, error: { code: 'NOT_FOUND', message: msg, retryable: false }, truncated: false };
      }
    }

    if (operation === 'tasks_cancel') {
      try {
        const record = this.operationManager.cancelTask(this.workspaceId, String(input.taskId || ''));
        return {
          ok: true,
          message: 'Task cancelled',
          data: { taskId: record.id, status: record.status },
          truncated: false
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'tasks_cancel failed';
        return { ok: false, message: msg, error: { code: 'NOT_FOUND', message: msg, retryable: false }, truncated: false };
      }
    }

    if (operation === 'tasks_list') {
      const tasks = this.operationManager.listTasks(this.workspaceId);
      return {
        ok: true,
        message: `Found ${tasks.length} tasks`,
        data: { tasks: tasks.map((t) => this.operationManager.view(t)) },
        truncated: false
      };
    }

    if (operation === 'tasks_graph') {
      const graph = this.operationManager.taskGraph(this.workspaceId);
      return {
        ok: true,
        message: 'Task graph retrieved',
        data: graph,
        truncated: false
      };
    }

    if (operation === 'git_fetch' || operation === 'git_pull') {
      if (!this.options.gitNetwork) {
        return {
          ok: false,
          message: 'network Git operations are disabled in local mode; pass --git-network to enable',
          error: {
            code: 'FORBIDDEN',
            message: 'network Git operations are disabled in local mode; pass --git-network to enable',
            retryable: false
          },
          truncated: false
        };
      }
    }

    if (operation === 'git_push') {
      if (!this.options.gitPush) {
        return {
          ok: false,
          message: 'Git push operations are disabled in local mode; pass --git-push to enable',
          error: {
            code: 'REPOSITORY_OPERATION_NOT_AUTHORIZED',
            message: 'Git push operations are disabled in local mode; pass --git-push to enable',
            retryable: false,
            operation: 'git_push',
            repository: `local://${this.canonicalRoot}`,
            requiredCapability: 'repository.push'
          },
          truncated: false
        };
      }
    }

    // Forward file, search, symbol, git, memory, hook, deployment operations to local worker
    return await this.workerClient.call(operation, input, signal);
  }
}
