import { z } from 'zod';

/**
 * MCP Prompts: reusable, argument-checked workflow starters a client can offer its user. A prompt
 * only returns text for the conversation; it calls no tool and grants nothing, so every step it
 * suggests still runs through `tools/call` with the session's own authorization. Prompt arguments
 * are strings on the wire, so each schema bounds and shapes them as strings.
 */
const repositoryUrl = z.string().trim().max(2048).regex(/^https:\/\/[^\s@]+$/u, 'an https repository URL without credentials')
  .describe('HTTPS repository URL to open, without credentials (for example https://github.com/owner/repo).');
const ref = z.string().trim().min(1).max(255).regex(/^[A-Za-z0-9._/-]+$/u, 'a branch, tag, or commit')
  .describe('Optional branch, tag, or commit to start from; the default branch when omitted.');
const issueOrPull = z.string().trim().regex(/^#?\d{1,10}$/u, 'a number such as 123 or #123');
const freeText = (max: number) => z.string().trim().min(1).max(max);

export const MCP_PROMPT_MAX_REPOSITORIES = 10;

export const FixIssuePromptArgsSchema = z.object({
  repositoryUrl,
  issue: issueOrPull.describe('Issue number in that repository, for example 123 or #123.'),
  ref: ref.optional()
}).strict();

export const ReviewPrPromptArgsSchema = z.object({
  repositoryUrl,
  pullRequest: issueOrPull.describe('Pull request number in that repository, for example 45 or #45.'),
  focus: freeText(500).optional().describe('Optional areas to weigh most, for example security or tests.')
}).strict();

export const ShipFeaturePromptArgsSchema = z.object({
  repositoryUrl,
  feature: freeText(2000).describe('What the feature should do and how to tell it is done.'),
  ref: ref.optional()
}).strict();

export const MultiRepoChangePromptArgsSchema = z.object({
  repositories: freeText(MCP_PROMPT_MAX_REPOSITORIES * 2049)
    .refine((value) => {
      const urls = value.split(/[\s,]+/u).filter(Boolean);
      return urls.length >= 2 && urls.length <= MCP_PROMPT_MAX_REPOSITORIES && urls.every((url) => repositoryUrl.safeParse(url).success);
    }, `two to ${MCP_PROMPT_MAX_REPOSITORIES} https repository URLs separated by commas or spaces`)
    .describe(`Two to ${MCP_PROMPT_MAX_REPOSITORIES} HTTPS repository URLs, separated by commas or spaces, in the order changes should land.`),
  change: freeText(2000).describe('The change to make across the repositories and how to tell it is done.')
}).strict();

export const MCP_PROMPT_SPECS = [
  {
    name: 'fix-issue',
    title: 'Fix a GitHub issue',
    description: 'Open the repository, read the issue, reproduce it, fix it with a test, and finalize the change for review.',
    argsSchema: FixIssuePromptArgsSchema
  },
  {
    name: 'review-pr',
    title: 'Review a pull request',
    description: 'Open the repository, read the pull request and its diff, verify it, and report findings without pushing changes.',
    argsSchema: ReviewPrPromptArgsSchema
  },
  {
    name: 'ship-feature',
    title: 'Ship a feature',
    description: 'Open the repository, plan and implement a feature with tests, verify it, and finalize it on a branch for review.',
    argsSchema: ShipFeaturePromptArgsSchema
  },
  {
    name: 'multi-repo-change',
    title: 'Change several repositories',
    description: 'Open one multi-repository workspace, make a coordinated change, verify each repository, and finalize them in order.',
    argsSchema: MultiRepoChangePromptArgsSchema
  }
] as const;

export type McpPromptName = (typeof MCP_PROMPT_SPECS)[number]['name'];

/**
 * Read-only context resources. Each is a principal-scoped, bounded projection of a tool the session
 * could call itself (`workspace_status`, `git_status` and `git_diff`, `agent_list`); a workspace the
 * session does not own reads as not found. They are disjoint from MCP App `ui://` resources.
 */
export const CONTEXT_RESOURCE_SCHEME = 'cloudharness';
export const CONTEXT_RESOURCE_KINDS = ['summary', 'git-status', 'agents'] as const;
export type ContextResourceKind = (typeof CONTEXT_RESOURCE_KINDS)[number];
export const CONTEXT_RESOURCE_URI_PATTERN = /^cloudharness:\/\/workspaces\/(ws_[A-Za-z0-9_-]{20,80})\/(summary|git-status|agents)$/u;
export const CONTEXT_RESOURCE_MIME_TYPE = 'application/json';
export const CONTEXT_RESOURCE_LIMITS = {
  /** Serialized bound for any one resource body. */
  maxBytes: 64 * 1024,
  /** Changed paths a git-status resource lists before it reports the rest as a count. */
  maxChangedPaths: 200,
  /** Characters kept from one path or branch line. */
  maxPathChars: 512,
  /** Most recent agents an agents resource lists. */
  maxAgents: 25
} as const;

export function contextResourceUri(workspaceId: string, kind: ContextResourceKind): string {
  return `${CONTEXT_RESOURCE_SCHEME}://workspaces/${workspaceId}/${kind}`;
}
