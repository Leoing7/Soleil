// @ts-check

/**
 * A plain query matches a substring. A wildcard query matches the whole filename.
 * Match fragments in order so repeated stars never introduce regex backtracking.
 * @param {string} query
 * @returns {(name: string) => boolean}
 */
export function nameMatcher(query) {
  if (!/[?*]/.test(query)) {
    const needle = query.toLowerCase();
    return (name) => name.toLowerCase().includes(needle);
  }
  const parts = query.split('*').map((part) => part.replace(/[.\\^${}()+|[\]]/g, '\\$&').replace(/\?/g, '.'));
  if (parts.length === 1) {
    const pattern = new RegExp(`^${parts[0]}$`, 'isu');
    return (name) => pattern.test(name);
  }
  const first = new RegExp(`^${parts.shift()}`, 'isu');
  const last = new RegExp(`${parts.pop()}$`, 'isu');
  const middle = parts.filter(Boolean).map((part) => new RegExp(part, 'isu'));
  return (name) => {
    const head = first.exec(name);
    const tail = last.exec(name);
    if (!head || !tail || head[0].length > tail.index) return false;
    let remaining = name.slice(head[0].length, tail.index);
    for (const fragment of middle) {
      const match = fragment.exec(remaining);
      if (!match) return false;
      remaining = remaining.slice(match.index + match[0].length);
    }
    return true;
  };
}
