export function hasUnescapedPercent(command) {
  let escaped = false;
  for (const char of command) {
    if (char === '%' && !escaped) return true;
    escaped = char === '\\' && !escaped;
  }
  return false;
}
