/**
 * Normalizes line endings (CRLF/CR -> LF), trims trailing whitespace from each line,
 * and removes trailing empty lines while preserving leading and internal whitespace.
 */
function normalizeOutput(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return '';
  }
  const lines = text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''));

  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  return lines.join('\n');
}

/**
 * Truncates a string to at most maxBytes in UTF-8 without splitting multibyte codepoints.
 */
function truncateUtf8Bytes(text, maxBytes, suffix = '\n...[truncated]') {
  if (typeof text !== 'string' || text.length === 0) {
    return '';
  }
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    return '';
  }

  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) {
    return text;
  }

  const suffixBuf = suffix ? Buffer.from(suffix, 'utf8') : Buffer.alloc(0);
  if (maxBytes <= suffixBuf.length) {
    return sliceValidUtf8(buf, maxBytes);
  }

  const headBudget = maxBytes - suffixBuf.length;
  return `${sliceValidUtf8(buf, headBudget)}${suffix}`;
}

function sliceValidUtf8(buf, maxBytes) {
  if (maxBytes <= 0) return '';
  if (buf.length <= maxBytes) return buf.toString('utf8');

  let end = maxBytes;
  // Walk back while pointing inside UTF-8 continuation bytes (10xxxxxx)
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

module.exports = {
  normalizeOutput,
  truncateUtf8Bytes,
};
