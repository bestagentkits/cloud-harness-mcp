import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { HarnessError } from '@cloud-harness/contracts';

export type CommandResult = { stdout: string; stderr: string; exitCode: number; truncated: boolean };

export async function runDocker(args: string[], options: {
  stdin?: string;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  abortKillGraceMs?: number;
} = {}): Promise<CommandResult> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxBytes = options.maxBytes ?? 1_048_576;
  return await new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let settled = false;
    let truncated = false;
    // Bytes are kept until the process closes and decoded once, so a multi-byte character split across
    // two chunks is never replaced; each stream keeps at most maxBytes.
    const capture = () => {
      const chunks: Buffer[] = [];
      let kept = 0;
      return {
        push(chunk: Buffer) {
          const remaining = maxBytes - kept;
          if (chunk.length > remaining) truncated = true;
          if (remaining > 0) {
            const part = chunk.subarray(0, remaining);
            chunks.push(part);
            kept += part.length;
          }
        },
        text: () => Buffer.concat(chunks).toString('utf8')
      };
    };
    const stdout = capture();
    const stderr = capture();
    child.stdout.on('data', (chunk: Buffer) => { stdout.push(chunk); if (truncated) child.kill(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr.push(chunk); if (truncated) child.kill(); });
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      reject(error);
    };
    const abort = () => {
      if ((options.abortKillGraceMs ?? 0) > 0) {
        const forcedKill = setTimeout(() => child.kill(), options.abortKillGraceMs);
        forcedKill.unref();
      } else child.kill();
      fail(new HarnessError('CANCELLED', 'Docker operation cancelled', 499, false));
    };
    child.on('error', fail);
    const timer = setTimeout(() => { child.kill(); fail(new HarnessError('TIMEOUT', 'Docker operation timed out', 504, true)); }, timeoutMs);
    if (options.signal?.aborted) abort();
    else options.signal?.addEventListener('abort', abort, { once: true });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      resolve({ stdout: stdout.text(), stderr: stderr.text(), exitCode: code ?? 1, truncated });
    });
    if (options.stdin !== undefined) child.stdin.end(options.stdin); else child.stdin.end();
  });
}

export function spawnDocker(args: string[]): ChildProcessWithoutNullStreams {
  return spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
}

export async function terminateContainerProcessGroup(container: string, pidFile: string): Promise<void> {
  const result = await runDocker([
    'exec', container, '/bin/bash', '-c',
    'pid_file=$1; for _ in {1..20}; do if test -r "$pid_file"; then mapfile -t pids < "$pid_file"; for ((i=${#pids[@]}-1; i>=0; i--)); do [[ ${pids[$i]} =~ ^[0-9]+$ ]] && kill -TERM -- "-${pids[$i]}" 2>/dev/null || true; done; for _ in {1..20}; do alive=0; for pid in "${pids[@]}"; do [[ $pid =~ ^[0-9]+$ ]] && kill -0 -- "-$pid" 2>/dev/null && alive=1; done; ((alive == 0)) && { rm -f -- "$pid_file"; exit 0; }; sleep 0.05; done; for pid in "${pids[@]}"; do [[ $pid =~ ^[0-9]+$ ]] && kill -KILL -- "-$pid" 2>/dev/null || true; done; for _ in {1..20}; do alive=0; for pid in "${pids[@]}"; do [[ $pid =~ ^[0-9]+$ ]] && kill -0 -- "-$pid" 2>/dev/null && alive=1; done; ((alive == 0)) && { rm -f -- "$pid_file"; exit 0; }; sleep 0.05; done; exit 1; fi; sleep 0.025; done; exit 1',
    'process-cancel', pidFile
  ], { timeoutMs: 10_000, maxBytes: 8_192 });
  if (result.exitCode !== 0) throw new HarnessError('UNAVAILABLE', 'container process group could not be terminated', 503, true);
}

export async function removeContainer(name: string): Promise<void> {
  const result = await runDocker(['rm', '--force', name], { timeoutMs: 30_000 });
  if (result.exitCode !== 0 && !/No such container/i.test(result.stderr)) {
    throw new HarnessError('UNAVAILABLE', 'Docker could not remove the workspace container', 503, true);
  }
}

export async function inspectContainer(name: string): Promise<Record<string, unknown> | undefined> {
  const result = await runDocker(['inspect', name], { timeoutMs: 10_000 });
  if (result.exitCode !== 0) return undefined;
  const parsed = JSON.parse(result.stdout) as Record<string, unknown>[];
  return parsed[0];
}

/**
 * Returns undefined only when Docker answered that the network does not exist. Any other failure
 * (daemon unreachable, an error response) throws, so a caller never reads "Docker could not answer"
 * as "the network is absent".
 */
export async function inspectNetwork(name: string): Promise<Record<string, unknown> | undefined> {
  const result = await runDocker(['network', 'inspect', name], { timeoutMs: 10_000 });
  if (result.exitCode !== 0) {
    if (/no such network|network \S+ not found/i.test(result.stderr)) return undefined;
    throw new HarnessError('UNAVAILABLE', `Docker could not inspect network '${name}' (exit code ${result.exitCode})`, 503, true);
  }
  try {
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>[];
    return parsed[0];
  } catch {
    return undefined;
  }
}
