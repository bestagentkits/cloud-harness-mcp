import type { GetPromptResult, McpServer } from '@modelcontextprotocol/server';
import {
  MCP_PROMPT_SPECS,
  type FixIssuePromptArgsSchema,
  type MultiRepoChangePromptArgsSchema,
  type ReviewPrPromptArgsSchema,
  type ShipFeaturePromptArgsSchema
} from '@cloud-harness/contracts';
import type { z } from 'zod';

/**
 * Prompt bodies are fixed server text around the validated arguments. They name tools but call none:
 * every step the model takes from them is an ordinary `tools/call`, authorized as any other.
 */
const OPEN = 'Open a workspace with workspace_open';
const CLOSE = 'Close the workspace with workspace_close when you are finished.';
const SKILLS = 'Call skills_list and read any matching skill with skills_read before planning.';

function number(value: string): string {
  return value.replace(/^#/u, '');
}

function fromRef(ref: string | undefined): string {
  return ref ? ` at ref ${ref}` : '';
}

function steps(lines: readonly string[]): string {
  return lines.map((line, index) => `${index + 1}. ${line}`).join('\n');
}

function message(text: string, description: string): GetPromptResult {
  return { description, messages: [{ role: 'user', content: { type: 'text', text } }] };
}

const builders = {
  'fix-issue': (args: z.infer<typeof FixIssuePromptArgsSchema>) => [
    `Fix issue #${number(args.issue)} in ${args.repositoryUrl}.`,
    '',
    steps([
      `${OPEN} (repositoryUrl ${args.repositoryUrl}${fromRef(args.ref)}) and read workspace_context.`,
      SKILLS,
      `Read the issue with github_read (action issue_view, issueNumber ${number(args.issue)}), including its comments.`,
      'Find the cause with grep_search and files_read, and reproduce it with a failing test or command through bash before changing code.',
      'Make the smallest fix with files_apply_patch, add or update a test that proves it, and run the relevant tests.',
      'Review the change with git_diff, commit and push it on a new branch with workspace_finalize, then open a pull request that references the issue with github_action (action pr_create).',
      CLOSE
    ])
  ].join('\n'),
  'review-pr': (args: z.infer<typeof ReviewPrPromptArgsSchema>) => [
    `Review pull request #${number(args.pullRequest)} in ${args.repositoryUrl}.${args.focus ? ` Weigh most: ${args.focus}` : ''}`,
    '',
    steps([
      `${OPEN} (repositoryUrl ${args.repositoryUrl}) and read workspace_context.`,
      SKILLS,
      `Read the pull request with github_read (actions pr_view and pr_diff, prNumber ${number(args.pullRequest)}), paging pr_diff until nextCursor is null.`,
      'Fetch and check out the pull request head branch with git_fetch and git_checkout, then run the relevant tests and checks through bash.',
      'Report findings ordered by severity, each with the file and line, why it matters, and a concrete fix. Say what you verified and what you could not.',
      'Do not push commits. Post a review with github_action only if you were asked to.',
      CLOSE
    ])
  ].join('\n'),
  'ship-feature': (args: z.infer<typeof ShipFeaturePromptArgsSchema>) => [
    `Ship this feature in ${args.repositoryUrl}:`,
    args.feature,
    '',
    steps([
      `${OPEN} (repositoryUrl ${args.repositoryUrl}${fromRef(args.ref)}) and read workspace_context.`,
      SKILLS,
      'Read the code and tests the feature touches, then state a short plan with acceptance criteria before editing.',
      'Implement it with files_apply_patch or files_write_batch, with tests for the happy path and the main failure cases.',
      'Run the project\'s tests, typecheck, and lint through bash and fix what fails.',
      'Review the change with git_diff, commit and push it on a new branch with workspace_finalize, then open a pull request with github_action (action pr_create) describing the change and how it was verified.',
      CLOSE
    ])
  ].join('\n'),
  'multi-repo-change': (args: z.infer<typeof MultiRepoChangePromptArgsSchema>) => {
    const urls = args.repositories.split(/[\s,]+/u).filter(Boolean);
    return [
      'Make this change across several repositories:',
      args.change,
      '',
      'Repositories, in landing order:',
      ...urls.map((url) => `- ${url}`),
      '',
      steps([
        `${OPEN} using repositories (one entry per URL above, each with a short alias) and read workspace_context.`,
        SKILLS,
        'Plan the change per repository, including the order dependent changes must land in.',
        'Edit each checkout under repos/<alias>/ and run that repository\'s tests through bash.',
        'Review each repository with git_diff, then commit, push, and open pull requests in the order above with workspace_repos_finalize. It is not atomic: report any step that failed.',
        CLOSE
      ])
    ].join('\n');
  }
} as const;

export function registerPrompts(server: McpServer): void {
  for (const spec of MCP_PROMPT_SPECS) {
    const build = builders[spec.name] as (args: unknown) => string;
    server.registerPrompt(
      spec.name,
      { title: spec.title, description: spec.description, argsSchema: spec.argsSchema },
      (args: unknown) => message(build(args), spec.description)
    );
  }
}
