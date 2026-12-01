const sensitivePatterns = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gi,
  /\b(?:sk|pk|ghp|gho|github_pat)_[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/gi,
  /\bnpm_[A-Za-z0-9]{20,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /(?:[A-Za-z0-9+\/]{60,}={0,2}[ \t]*\n)+-----END [A-Z ]*PRIVATE KEY-----/g, // PEM whose BEGIN line was cut off
  /(?:^|\n)(?:[A-Za-z0-9+\/]{64,76}={0,2}[ \t]*(?:\n|$)){3,}/g, // long base64 block (PEM body without markers)
  /[A-Za-z0-9_-]*(?:api[_-]?key|(?:access|auth|refresh)?[_-]?token|secret|password)\s*[:=]\s*[^\s,;]+/gi
];

export function redactText(value) {
  if (typeof value !== "string") return value;
  return sensitivePatterns.reduce((text, pattern) => text.replace(pattern, "[REDACTED]"), value);
}

export function redact(value) {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redact(entry)]));
  }
  return value;
}
