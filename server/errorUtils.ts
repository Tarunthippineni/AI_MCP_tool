import { ZodError } from 'zod';

/**
 * Converts low-level technical errors (Zod JSON dumps, JSON parse failures,
 * ECONNREFUSED, timeouts, HTTP codes) into clear, user-readable messages.
 */
export function toUserFriendlyError(
  err: unknown,
  fallback = 'Something went wrong while processing your request. Please try again.',
): string {
  if (err instanceof ZodError) {
    const messages = err.issues.map((issue) => {
      const msg = issue.message?.trim();
      if (msg && msg.toLowerCase() !== 'invalid input') {
        return msg;
      }
      const field = issue.path.join('.');
      return field ? `Please check the "${field}" field.` : 'Please check your input fields.';
    });
    return Array.from(new Set(messages)).join(' ');
  }

  if (err instanceof SyntaxError) {
    return 'The submitted data was not formatted properly. Please check your inputs and try again.';
  }

  const raw = err instanceof Error ? err.message : String(err ?? '');
  const cause = err instanceof Error && 'cause' in err ? (err.cause as { code?: string; message?: string } | undefined) : undefined;
  const causeDetail = [cause?.code, cause?.message].filter(Boolean).join(' ');
  const trimmed = raw.trim();
  if (!trimmed) return fallback;

  const lower = `${trimmed} ${causeDetail}`.toLowerCase();
  if (lower.includes('self_signed_cert') || lower.includes('unable_to_verify_leaf_signature') || lower.includes('untrusted_root')) {
    return 'TLS certificate verification failed when connecting to the target server. Start the server with Node --use-system-ca or set NODE_EXTRA_CA_CERTS.';
  }
  if (lower.includes('econnrefused') || lower.includes('fetch failed')) {
    return causeDetail
      ? `Could not connect to the target server (${causeDetail}). Check that the service is running and the URL is reachable.`
      : 'Could not connect to the target server. Check that the service is running and the URL is reachable.';
  }
  if (lower.includes('enotfound') || lower.includes('eai_again')) {
    return 'The server host could not be found. Check the URL spelling and your network connection.';
  }
  if (lower.includes('timed out') || lower.includes('aborterror') || lower.includes('etimedout')) {
    return 'The request timed out before the server responded. Please verify the address and try again.';
  }
  if (lower.includes('invalid url')) {
    return 'Please enter a valid web address starting with http:// or https://.';
  }
  if (lower.includes('unexpected end of json') || lower.includes('unexpected token')) {
    return 'The server returned an empty or invalid response. Please try again or check server logs.';
  }

  return trimmed;
}
