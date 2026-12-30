/**
 * Who may use ChatGPT plan inference. OpenAI offers it to open-source and locally hosted apps;
 * paid or remotely hosted apps must apply first
 * (https://developers.openai.com/siwc/token-sharing-open-source, reviewed 2026-12-29).
 *
 * The gate is closed unless every condition holds. There is deliberately no setting that opens it
 * for a hosted deployment: recording an OpenAI approval is a reviewed code change. No
 * CLOUD_HARNESS_PROFILE sets these variables. The gate cannot detect where the machine is, so
 * `local` is the operator's own statement; the other checks refuse settings that contradict it.
 */
export const CHATGPT_OAUTH_ENABLED_ENV = 'CHATGPT_OAUTH_ENABLED';
export const CHATGPT_OAUTH_DEPLOYMENT_ENV = 'CHATGPT_OAUTH_DEPLOYMENT';

export type ChatGptEligibility = { eligible: true } | { eligible: false; reasons: string[] };

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function isLoopbackHost(value: string): boolean {
  const host = value.trim().toLowerCase();
  return LOOPBACK_HOSTS.has(host) || LOOPBACK_HOSTS.has(host.replace(/:\d+$/u, ''));
}

export function evaluateChatGptEligibility(environment: Readonly<Record<string, string | undefined>>): ChatGptEligibility {
  const reasons: string[] = [];
  if (environment[CHATGPT_OAUTH_ENABLED_ENV] !== 'true') {
    reasons.push(`${CHATGPT_OAUTH_ENABLED_ENV} is not 'true' (the default is off)`);
  }
  if (environment[CHATGPT_OAUTH_DEPLOYMENT_ENV] !== 'local') {
    reasons.push(`${CHATGPT_OAUTH_DEPLOYMENT_ENV} is not 'local': only an instance running on your own computer is eligible`);
  }
  if ((environment['AUTH_MODE'] || 'owner-bearer') !== 'owner-bearer') {
    reasons.push('AUTH_MODE is not owner-bearer: a multi-user instance is a hosted service');
  }
  const publicHosts = (environment['API_PUBLIC_HOSTS'] ?? '').split(',').filter((host) => host.trim() !== '');
  if (!publicHosts.every(isLoopbackHost)) {
    reasons.push('API_PUBLIC_HOSTS names a non-loopback host: the instance is reachable remotely');
  }
  return reasons.length === 0 ? { eligible: true } : { eligible: false, reasons };
}
