// @ts-check
const parameters = /\{\{([^{}]*)\}\}/g;
const legacy = /^\s*([^{}=\n]{1,40}?)\s*(?:=([^{}\n]*))?$/;

function parse(body) {
  const equals = body.indexOf('=');
  const field = equals < 0 ? body : body.slice(0, equals);
  const def = equals < 0 ? undefined : body.slice(equals + 1);
  if (field.includes('\n') || def?.includes('\n')) return null;
  const pipe = field.indexOf('|');
  if (pipe >= 0) {
    const name = field.slice(0, pipe).trim();
    const options = [...new Set(field.slice(pipe + 1).split(',').map((value) => value.trim()).filter(Boolean))];
    if (name && name.length <= 40 && options.length > 1) {
      const preferred = def?.trim();
      return { name, def: options.includes(preferred) ? preferred : options[0], options };
    }
  }
  const match = legacy.exec(body);
  return match?.[0] === body ? { name: match[1], def: match[2] ?? '' } : null;
}

export function paramsOf(text) {
  const found = new Map();
  for (const [, body] of text.matchAll(parameters)) {
    const entry = parse(body);
    if (entry && !found.has(entry.name)) found.set(entry.name, entry);
  }
  return [...found.values()];
}

export function fill(text, values) {
  return text.replace(parameters, (original, body) => {
    const entry = parse(body);
    if (!entry) return original;
    return Object.hasOwn(values, entry.name) ? values[entry.name] : entry.def;
  });
}
