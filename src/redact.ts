// Secret scrubbing for auto-captured journal text. Regex-based and
// deliberately conservative about false positives: only well-known token
// shapes and key=value pairs whose KEY names a credential.

const PEM_BLOCK =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;

const TOKEN_PATTERNS: Array<[RegExp, string]> = [
  // Provider prefixes: OpenAI/Anthropic-style sk-, GitHub, Slack, AWS, Google, npm, Stripe
  [/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, "[REDACTED:api-key]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[REDACTED:github-token]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED:github-token]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED:slack-token]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED:aws-key]"],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, "[REDACTED:google-key]"],
  [/\bnpm_[A-Za-z0-9]{20,}\b/g, "[REDACTED:npm-token]"],
  [/\b(?:rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, "[REDACTED:stripe-key]"],
  // JWT: three base64url segments starting with the {" header prefix
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, "[REDACTED:jwt]"],
  // Bearer / Basic credentials in headers or prose
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED:token]"],
];

// key = value / key: value where the key names a credential. Value must be
// at least 4 non-space chars; quoted values are matched up to the quote.
const CREDENTIAL_PAIR =
  /\b(pass(?:word|wd|phrase)?|senha|secret|client[_-]?secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|auth[_-]?token|authorization)\b(\s*[:=]\s*)(["']?)([^\s"';,]{4,})\3/gi;

export function redactSecrets(text: string): string {
  if (!text) return text;
  let out = text.replace(PEM_BLOCK, "[REDACTED:private-key]");
  for (const [pattern, placeholder] of TOKEN_PATTERNS) {
    out = out.replace(pattern, placeholder);
  }
  out = out.replace(CREDENTIAL_PAIR, (_match, key: string, sep: string, quote: string) =>
    `${key}${sep}${quote}[REDACTED]${quote}`,
  );
  return out;
}
