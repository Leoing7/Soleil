// @ts-check
const paths = {
  desktop: 'M5 3.5h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2ZM12 17v3m-4 .5h8',
  server: 'M5 4h14a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm0 9h14a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2Zm2-5.5h.01M7 16.5h.01m4-9h6m-6 9h6',
  terminal: 'm5 6 6 6-6 6m8 0h6',
  book: 'M12 7a6 6 0 0 0-6-3H3v14h3a7 7 0 0 1 6 3 7 7 0 0 1 6-3h3V4h-3a6 6 0 0 0-6 3v14',
  tunnel: 'M4 18v-6a8 8 0 0 1 16 0v6M2.5 18h19M8 18v-6a4 4 0 0 1 8 0v6m-4-4v4',
  settings: 'M10 3h4l.5 2.2 1.5.9 2.2-.7 2 3.4-1.7 1.6v1.8l1.7 1.6-2 3.4-2.2-.7-1.5.9-.5 2.2h-4l-.5-2.2-1.5-.9-2.2.7-2-3.4 1.7-1.6v-1.8L3.8 8.8l2-3.4 2.2.7 1.5-.9L10 3Zm5 8.4a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  plus: 'M12 5v14M5 12h14',
  qr: 'M8.5 3.5h-3a2 2 0 0 0-2 2v3m12-5h3a2 2 0 0 1 2 2v3m0 7v3a2 2 0 0 1-2 2h-3m-7 0h-3a2 2 0 0 1-2-2v-3M8 8h2.5v2.5H8zm5.5 0H16v2.5h-2.5zM8 13.5h2.5V16H8zm5.5 0h.01m2.49 0v2.5h-2.5',
  activity: 'M3 12h4l3-7 4 14 3-7h4',
  eye: 'M2 12s3.2-6 10-6 10 6 10 6-3.2 6-10 6S2 12 2 12Zm13 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  eyeOff: 'm3 3 18 18M9.2 6.3A10 10 0 0 1 12 6c6.8 0 10 6 10 6a13 13 0 0 1-2.4 2.9M6 7.7A14 14 0 0 0 2 12s3.2 6 10 6c1.5 0 2.8-.3 4-.8M9 12a3 3 0 0 0 3 3',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  edit: 'm14.5 5.5 4 4m-13 9 4.5-1 9.5-9.5a2.8 2.8 0 0 0-4-4L6 13.5l-1 5Z',
  trash: 'M4 7h16m-11 0V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5',
  copy: 'M9 9h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2ZM3 15V5a2 2 0 0 1 2-2h10',
  check: 'm5 12 4 4L19 6',
  send: 'm3 10 18-6-6 17-3-8-9-3Zm9 3 9-9',
  chevronLeft: 'm15 5-7 7 7 7',
  chevronRight: 'm9 5 7 7-7 7',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z',
  search: 'M15.5 15.5 21 21m-3-10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0Z',
  refresh: 'M20 7v5h-5M4 17v-5h5m-4-2a7.5 7.5 0 0 1 12-4l3 3M4 15l3 3a7.5 7.5 0 0 0 12-4',
  shield: 'm12 3 8 3v5c0 5-3.2 8-8 10-4.8-2-8-5-8-10V6l8-3Zm-3 9 2 2 4-4',
  lock: 'M7 10V8a5 5 0 0 1 10 0v2m-11 0h12a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2Zm6 4v2',
  x: 'm6 6 12 12M18 6 6 18',
};

export function icon(name) {
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace, 'svg');
  const attrs = { class: 'icon', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.75', 'stroke-linecap': 'round',
    'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' };
  for (const [key, value] of Object.entries(attrs)) svg.setAttribute(key, value);
  const path = document.createElementNS(namespace, 'path');
  path.setAttribute('d', paths[name]);
  svg.append(path);
  return svg;
}
