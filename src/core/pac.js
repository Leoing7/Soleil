// @ts-check
'use strict';

const { isIP } = require('node:net');
const { validatePacRule, cleanPacRules } = require('../shared/config-validators');

const MODES = new Set(['global', 'include', 'exclude']);
const PROXY_MODES = new Set(['mixed', 'http', 'socks5']);

/** @typedef {{ decision: 'PROXY' | 'DIRECT', matchedRule: string | null, reason: string }} PacDecision */
/** @typedef {(host: string, ip: string, mask: string) => boolean} InNet */
/** @typedef {(host: string, domain: string) => boolean} DomainIs */

// These functions also run in the PAC engine. Keep their dependencies local and their syntax ES5.
/** @param {string} host */
function normalizeHost(host) {
  return host.toLowerCase().replace(/^\[([^\]]*:[^\]]*)\]$/, '$1').replace(/\.$/, '');
}

/** @param {string} host */
function ipv4Number(host) {
  if (!/^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/.test(host)) return null;
  var octets = host.split('.');
  var address = 0;
  for (var i = 0; i < octets.length; i++) {
    var octet = Number(octets[i]);
    if (octet > 255) return null;
    address = (address << 8) | octet;
  }
  return address >>> 0;
}

/**
 * @param {string} host @param {string} rule @param {number | null} ip
 * @param {InNet | null} [inNet] @param {DomainIs | null} [domainIs]
 */
function hostMatchesRule(host, rule, ip, inNet, domainIs) {
  var slash = rule.indexOf('/');
  if (slash >= 0) {
    if (ip === null) return false;
    var network = rule.slice(0, slash);
    var bits = Number(rule.slice(slash + 1));
    var mask = bits === 0 ? 0 : -1 << (32 - bits);
    if (inNet) {
      var dottedMask = [mask >>> 24, (mask >>> 16) & 255, (mask >>> 8) & 255, mask & 255].join('.');
      return inNet(host, network, dottedMask);
    }
    return (ip & mask) === (ipv4Number(network) & mask);
  }
  if (rule.slice(0, 2) === '*.') {
    var suffix = rule.slice(1);
    return ip === null && host.length > suffix.length &&
      (domainIs ? domainIs(host, suffix) : host.slice(-suffix.length) === suffix);
  }
  return host === rule;
}

/**
 * @param {string} host @param {string} mode @param {string[]} rules
 * @param {InNet | null} [inNet] @param {DomainIs | null} [domainIs] @returns {PacDecision}
 */
function decidePac(host, mode, rules, inNet, domainIs) {
  var ip = ipv4Number(host);
  var local = host === '::1' || (ip !== null && (ip >>> 24) === 127) ||
    host.slice(-6) === '.local' || (host.indexOf('.') < 0 && host.indexOf(':') < 0);
  if (local && mode !== 'include') return { decision: 'DIRECT', matchedRule: null, reason: '本地地址' };
  if (mode !== 'global') {
    for (var i = 0; i < rules.length; i++) {
      if (hostMatchesRule(host, rules[i], ip, inNet, domainIs)) {
        return mode === 'include'
          ? { decision: 'PROXY', matchedRule: rules[i], reason: '命中代理规则' }
          : { decision: 'DIRECT', matchedRule: rules[i], reason: '命中直连规则' };
      }
    }
  }
  if (mode === 'include') return { decision: 'DIRECT', matchedRule: null, reason: local ? '本地地址' : '未命中代理规则' };
  return { decision: 'PROXY', matchedRule: null, reason: mode === 'global' ? '全局代理' : '未命中直连规则' };
}

/** @param {unknown} mode @param {unknown} rules */
function normalizeSettings(mode = 'global', rules = []) {
  if (typeof mode !== 'string' || !MODES.has(mode)) throw new Error('PAC 分流模式无效');
  return { mode, rules: cleanPacRules(rules) };
}

/** @param {string} host */
function validateHost(host) {
  if (isIP(host) === 6) return host;
  if (host.includes('*') || host.includes('/')) throw new Error('主机名无效');
  return validatePacRule(host);
}

/** @param {unknown} input */
function inputHost(input) {
  const error = new Error('请输入完整 URL 或有效的主机名');
  if (typeof input !== 'string' || input.length > 4096) throw error;
  const value = input.trim();
  // eslint-disable-next-line no-control-regex
  if (!value || /[\s\\\x00-\x1f\x7f]/.test(value)) throw error;
  try {
    const host = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? new URL(value).hostname : value;
    return validateHost(normalizeHost(host));
  } catch { throw error; }
}

/** @param {string} host @param {string} rule */
function matchPacRule(host, rule) {
  const normalizedRule = validatePacRule(rule);
  const name = inputHost(host);
  return hostMatchesRule(name, normalizedRule, ipv4Number(name));
}

/** @param {string} input @param {string} [mode] @param {string[]} [rules] @returns {PacDecision} */
function evaluatePac(input, mode, rules) {
  const settings = normalizeSettings(mode, rules);
  return decidePac(inputHost(input), settings.mode, settings.rules);
}

/** @param {{ input?: unknown, pacMode?: unknown, pacRules?: unknown }} [params] */
function previewPac(params = {}) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('PAC 预览参数无效');
  const { input = '', pacMode, pacRules } = params;
  let settings;
  try {
    settings = normalizeSettings(pacMode, pacRules);
  } catch (error) {
    return { ruleError: error.message, inputError: '', result: null };
  }
  if (input === '') return { ruleError: '', inputError: '', result: null };
  try {
    return { ruleError: '', inputError: '', result: decidePac(inputHost(input), settings.mode, settings.rules) };
  } catch (error) {
    return { ruleError: '', inputError: error.message, result: null };
  }
}

/** @param {unknown} authority @param {unknown} [fallbackPort] */
function proxyAuthority(authority, fallbackPort) {
  const error = new Error('PAC 代理地址无效');
  if (typeof authority !== 'string' || authority.length > 260 || /[%\s]/.test(authority)) throw error;
  const parts = /^(\[[^\]]+\]|[^:]+)(?::([0-9]{1,5}))?$/.exec(authority);
  if (!parts) throw error;
  const [, rawHost, rawPort] = parts;
  const number = rawPort ?? fallbackPort;
  if (typeof number !== 'number' && !(typeof number === 'string' && /^[0-9]{1,5}$/.test(number))) throw error;
  const port = Number(number);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw error;
  try {
    const host = validateHost(normalizeHost(rawHost));
    if (rawHost.startsWith('[') !== (isIP(host) === 6)) throw error;
    return (isIP(host) === 6 ? '[' + host + ']' : host) + ':' + port;
  } catch { throw error; }
}

/** @param {string | undefined} mode @param {string} hostPort @param {{ pacMode?: string, pacRules?: string[] }} [options] */
function buildPacScript(mode = 'mixed', hostPort, options = {}) {
  if (!PROXY_MODES.has(mode)) throw new Error('代理协议无效');
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('PAC 分流参数无效');
  const address = proxyAuthority(hostPort);
  const settings = normalizeSettings(options.pacMode, options.pacRules);
  const http = 'PROXY ' + address;
  const socks = 'SOCKS5 ' + address + '; SOCKS ' + address;
  const route = mode === 'http' ? http : mode === 'socks5' ? socks : socks + '; ' + http;
  const args = [JSON.stringify(settings.mode), JSON.stringify(settings.rules), JSON.stringify(route)];
  return [
    'var sshDeckPac = (function (mode, rules, route) {',
    '  if (Object.freeze) Object.freeze(rules);',
    normalizeHost.toString(), ipv4Number.toString(), hostMatchesRule.toString(), decidePac.toString(),
    '  return function (host) {',
    '    var inNet = typeof isInNet === "function" ? isInNet : null;',
    '    var domainIs = typeof dnsDomainIs === "function" ? dnsDomainIs : null;',
    '    return decidePac(normalizeHost(host), mode, rules, inNet, domainIs).decision === "PROXY" ? route : "DIRECT";',
    '  };',
    '})(' + args.join(', ') + ');',
    'function FindProxyForURL(url, host) { return typeof host === "string" && host.length <= 254 ? sshDeckPac(host) : "DIRECT"; }',
    '',
  ].join('\n');
}

module.exports = { validatePacRule, matchPacRule, evaluatePac, buildPacScript, previewPac, proxyAuthority };
