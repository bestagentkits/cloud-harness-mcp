import type { AgentApprovalDiff, AgentProxyOperation } from '@cloud-harness/contracts';

const UNKNOWN: AgentApprovalDiff = { artifactId: null, files: null, additions: null, deletions: null };

/** Lines in a text: every newline ends one, and unterminated trailing text is one more. */
export function lineCount(text: string): number {
  if (text.length === 0) return 0;
  let lines = 0;
  for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) lines += 1;
  return text.endsWith('\n') ? lines : lines + 1;
}

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/**
 * The counts an owner sees for an agent's held edit: how many files it touches and how many lines it
 * writes and removes, read from the tool input the gate held. Only numbers leave this function, never
 * content. A count the input does not determine (the lines an overwrite replaces) is null, and a call
 * that is not an edit has no summary.
 */
export function editDiffSummary(operation: AgentProxyOperation, input: Record<string, unknown>): AgentApprovalDiff {
  switch (operation) {
    case 'files_write': {
      const content = text(input.content);
      return content === null ? UNKNOWN : { artifactId: null, files: 1, additions: lineCount(content), deletions: null };
    }
    case 'files_write_batch': {
      const files = Array.isArray(input.files) ? (input.files as unknown[]) : [];
      let additions = 0;
      for (const file of files) additions += lineCount(text((file as { content?: unknown } | null)?.content) ?? '');
      return { artifactId: null, files: files.length, additions, deletions: null };
    }
    case 'files_apply_patch': {
      const before = text(input.oldText);
      const after = text(input.newText);
      return before === null || after === null ? UNKNOWN : { artifactId: null, files: 1, additions: lineCount(after), deletions: lineCount(before) };
    }
    case 'files_delete':
      return { artifactId: null, files: 1, additions: 0, deletions: null };
    case 'files_move':
      return { artifactId: null, files: 1, additions: 0, deletions: 0 };
    default:
      return UNKNOWN;
  }
}
