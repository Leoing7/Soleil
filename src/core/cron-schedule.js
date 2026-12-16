'use strict';

const monthNames = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
const weekNames = 'sun mon tue wed thu fri sat'.split(' ');
const weekLabels = '日一二三四五六';
const macros = Object.freeze({
  '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *', '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@hourly': '0 * * * *',
});
const limits = [
  ['分钟', 0, 59], ['小时', 0, 23], ['日期', 1, 31], ['月份', 1, 12, monthNames], ['星期', 0, 7, weekNames],
];

function field(text, [label, min, max, names]) {
  const invalid = () => new Error(label + '字段无效（' + min + '–' + max + '）');
  const number = (value) => {
    const index = names ? names.indexOf(value.toLowerCase()) : -1;
    const n = index >= 0 ? index + min : /^\d{1,2}$/.test(value) ? Number(value) : NaN;
    if (!Number.isInteger(n) || n < min || n > max) throw invalid();
    return n;
  };
  const values = new Set();
  for (const part of text.split(',')) {
    const pair = part.split('/');
    if (!part || pair.length > 2 || (pair.length === 2 && !/^\d{1,3}$/.test(pair[1]))) throw invalid();
    const step = pair.length === 2 ? Number(pair[1]) : 1;
    if (step < 1) throw invalid();
    const bounds = pair[0].split('-');
    if (bounds.length > 2) throw invalid();
    const start = pair[0] === '*' ? min : number(bounds[0]);
    const end = pair[0] === '*' ? max : bounds.length === 2 ? number(bounds[1]) : start;
    if (end < start || (pair.length === 2 && bounds.length === 1 && pair[0] !== '*')) throw invalid();
    for (let n = start; n <= end; n += step) values.add(max === 7 && n === 7 ? 0 : n);
  }
  return { values, star: text.startsWith('*'), text };
}

function parseSchedule(input) {
  // Unicode Cc consists of C0, DEL and C1. The Android Node build omits ICU.
  // eslint-disable-next-line no-control-regex
  if (typeof input !== 'string' || /[\x00-\x1f\x7f-\x9f]/.test(input.replace(/\t/g, ''))) throw new Error('请输入有效的定时表达式');
  const expression = input.trim();
  if (expression === '@reboot') return { expression, macro: expression, fields: [] };
  const macro = Object.prototype.hasOwnProperty.call(macros, expression) ? expression : '';
  const parts = (macro ? macros[macro] : expression).split(/[ \t]+/);
  if (parts.length !== 5) throw new Error('请输入五段 cron 时间，或选择常用时间');
  const fields = parts.map((text, i) => field(text, limits[i]));
  return { expression: macro || parts.join(' '), macro, fields };
}

const single = (field) => field.values.size === 1 ? [...field.values][0] : null;
const any = (field) => field.text === '*';

function describeSchedule(parsed) {
  if (parsed.macro) return parsed.macro;
  const [minute, hour, day, month, week] = parsed.fields;
  const m = single(minute);
  const h = single(hour);
  if (m !== null && h !== null && any(day) && any(month)) {
    const clock = h + ':' + String(m).padStart(2, '0');
    if (any(week)) return '每天 ' + clock;
    const w = single(week);
    if (w !== null) return '每周' + weekLabels[w] + ' ' + clock;
  }
  if ([hour, day, month, week].every(any)) {
    if (any(minute)) return '每分钟';
    const interval = /^\*\/(\d+)$/.exec(minute.text);
    if (interval && +interval[1] <= 60 && 60 % +interval[1] === 0) return '每 ' + Number(interval[1]) + ' 分钟';
  }
  return parsed.expression;
}

function nextRun(parsed, unixMs, offsetMinutes) {
  if (parsed.macro === '@reboot' || !Number.isFinite(unixMs) || !Number.isFinite(offsetMinutes)) return null;
  const [minute, hour, day, month, week] = parsed.fields;
  const hours = [...hour.values].sort((a, b) => a - b);
  const minutes = [...minute.values].sort((a, b) => a - b);
  const offset = offsetMinutes * 60000;
  const start = Math.floor((unixMs + offset) / 60000) * 60000 + 60000;
  const dayMs = 86400000;
  let stamp = Math.floor(start / dayMs) * dayMs;
  const until = stamp + dayMs * (9 * 366); // enough to span a Gregorian non-leap century
  for (; stamp <= until; stamp += dayMs) {
    const date = new Date(stamp);
    if (!month.values.has(date.getUTCMonth() + 1)) continue;
    const dom = day.values.has(date.getUTCDate());
    const dow = week.values.has(date.getUTCDay());
    if (!(day.star || week.star ? dom && dow : dom || dow)) continue;
    for (const hr of hours) {
      const hourStart = stamp + hr * 3600000;
      if (hourStart + 59 * 60000 < start) continue;
      const m = minutes.find((m) => hourStart + m * 60000 >= start);
      if (m !== undefined) return hourStart + m * 60000 - offset;
    }
  }
  return null;
}

module.exports = { parseSchedule, describeSchedule, nextRun };
