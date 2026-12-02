// Every pattern is linear or tightly bounded: redactText runs over all receipts, dispatches and reports.
const sensitivePatterns = [
  /\b(?:sk|pk|ghp|gho|github_pat)_[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/gi,
  /\bnpm_[A-Za-z0-9]{20,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  // Long base64 block (PEM body without markers): 3-200 consecutive 64-76 character lines.
  /(?<![A-Za-z0-9+\/=])(?:[A-Za-z0-9+\/]{64,76}={0,2}[ \t]*(?:\n|$)){3,200}/g,
  /\b[A-Za-z0-9_-]{0,40}(?:api[_-]?key|(?:access|auth|refresh)?[_-]?token|secret|password)\s{0,16}[:=]\s{0,16}[^\s,;]+/gi
];

// Complete PEM blocks. Each BEGIN pairs with the next END; without an END nothing later can match, so this is linear.
function redactPem(text) {
  const begin = /-----BEGIN [A-Z ]*PRIVATE KEY-----/gi;
  const end = /-----END [A-Z ]*PRIVATE KEY-----/gi;
  let output = "";
  let last = 0;
  for (let match = begin.exec(text); match; match = begin.exec(text)) {
    end.lastIndex = match.index + match[0].length;
    const close = end.exec(text);
    if (!close) break;
    output += `${text.slice(last, match.index)}[REDACTED]`;
    last = close.index + close[0].length;
    begin.lastIndex = last;
  }
  return output + text.slice(last);
}

// PEM whose BEGIN line was cut off: walks back from each END marker over up to 200 base64 lines (linear, no regex backtracking).
function redactCutPem(text) {
  if (!text.includes("-----END ")) return text;
  const marker = /-----END [A-Z ]*PRIVATE KEY-----/g;
  const body = /^[A-Za-z0-9+/]{60,100}={0,2}[ \t]*$/;
  let output = "";
  let last = 0;
  for (let match = marker.exec(text); match; match = marker.exec(text)) {
    let start = match.index;
    for (let lines = 0; lines < 200 && start - 1 >= last && text[start - 1] === "\n"; lines += 1) {
      const lineStart = text.lastIndexOf("\n", start - 2) + 1;
      if (lineStart < last || !body.test(text.slice(lineStart, start - 1))) break;
      start = lineStart;
    }
    output += `${text.slice(last, start)}[REDACTED]`;
    last = match.index + match[0].length;
  }
  return output + text.slice(last);
}

export function redactText(value) {
  if (typeof value !== "string") return value;
  return redactCutPem(sensitivePatterns.reduce((text, pattern) => text.replace(pattern, "[REDACTED]"), redactPem(value)));
}

export function redact(value) {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redact(entry)]));
  }
  return value;
}
