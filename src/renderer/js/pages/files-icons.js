// @ts-check

const folder = { icon: 'folder', cls: 'dir' };
const link = { icon: 'link', cls: 'sym' };
const file = { icon: 'file', cls: '' };
const code = { icon: 'fileCode', cls: 'ft-code' };

/** @type {[{icon: string, cls: string}, string][]} */
const iconGroups = [
  [{ icon: 'fileImage', cls: 'ft-img' }, 'png jpg jpeg gif webp svg bmp ico avif'],
  [{ icon: 'fileArchive', cls: 'ft-arc' }, 'zip tar gz tgz bz2 xz 7z rar zst'],
  [code, 'js ts mjs cjs jsx tsx py sh bash zsh go rs c cpp h java rb php sql html css vue svelte'],
  [{ icon: 'fileTable', cls: 'ft-data' }, 'csv tsv json yaml yml toml xml ini env parquet'],
  [{ icon: 'fileText', cls: 'ft-doc' }, 'md txt log pdf rst doc docx'],
  [{ icon: 'fileBin', cls: 'ft-bin' }, 'bin pt pth ckpt safetensors onnx so dll exe dmg whl'],
];
const byExtension = new Map();
for (const [spec, extensions] of iconGroups) {
  for (const extension of extensions.split(' ')) byExtension.set(extension, spec);
}

/** @param {{name: string, type: string}} entry */
export function fileIconSpec(entry) {
  if (entry.type === 'l') return link;
  if (entry.type === 'd') return folder;
  const name = entry.name.toLowerCase();
  if (name === 'makefile' || name === 'dockerfile') return code;
  const dot = name.lastIndexOf('.');
  return (dot >= 0 && byExtension.get(name.slice(dot + 1))) || file;
}
