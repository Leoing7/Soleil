'use strict';
const { ACTIONS } = require('./docker');
const { LEVELS, LEVEL_NAMES, PROXY_TYPES, ToolError } = require('./mcp-policy');

// ---- tool definitions ----
const machineProp = { machine: { type: 'string' } };
const hostRef = (d = 'Host name or id (see list_hosts).') => ({ type: 'string', description: d });
const tunnelRef = { type: 'string', description: 'Tunnel name or id (see list_tunnels).' };
const hostFields = {
  name: { type: 'string', description: 'Display name (defaults to the address).' },
  alias: { type:'string',description:'Unique OpenSSH Host alias.' },
  host: { type: 'string', description: 'Hostname or IP address.' },
  port: { type: 'integer', minimum: 1, maximum: 65535, description: 'SSH port, default 22.' },
  username: { type: 'string' },
  auth: { type: 'string', enum: ['auto', 'password', 'key', 'agent'], description: 'auto tries agent, default keys, then password. Default auto.' },
  keyPath: { type: 'string', description: 'Private key file on that machine (for auth=key), e.g. ~/.ssh/id_ed25519.' },
  password: { type: 'string', description: 'Login password to store (write-only; never returned). Empty string clears it.' },
  passphrase: { type: 'string', description: 'Key passphrase to store (write-only). Empty string clears it.' },
  jumpHost: { type: 'string', description: 'Name or id of another saved host to use as a jump host (ProxyJump). Empty string removes it.' },
  group: { type: 'string' },
  keepalive: { type: 'integer', minimum: 0, description: 'Keepalive interval in seconds (0 = off).' },
  notes: { type: 'string' },
};
const localForward = 'local for a listener on the selected machine that reaches the target from the SSH server';
const remoteForward = 'remote for a listener on the SSH server that reaches the target from the selected machine';
const tunnelFields = {
  name: { type: 'string' },
  type: { type: 'string', enum: ['local', 'remote', 'dynamic', 'rdynamic'], description: `Use ${localForward}, ${remoteForward}, dynamic for a proxy on the selected machine with traffic exiting at the server, or rdynamic for a proxy on the server with traffic exiting at the selected machine.` },
  host: hostRef('The saved SSH host the tunnel goes through (name or id).'),
  bindPort: { type: 'integer', minimum: 0, maximum: 65535, description: 'Port on the side chosen by type (use 0 only for a server-assigned remote port).' },
  bindHost: { type: 'string', description: 'Address on the side chosen by type (default loopback, 0.0.0.0 can expose it to the network).' },
  destHost: { type: 'string', description: 'Target address (local/remote types).' },
  destPort: { type: 'integer', minimum: 1, maximum: 65535, description: 'Target port (local/remote types).' },
  proxyMode: { type: 'string', enum: ['mixed', 'socks', 'http'], description: 'Proxy protocol for dynamic/rdynamic; mixed = SOCKS5 and HTTP on one port. Default mixed.' },
  proxyUser: { type: 'string', description: 'Proxy username (dynamic/rdynamic). For rdynamic one is generated when omitted.' },
  proxyPass: { type: 'string', description: 'Proxy password (write-only).' },
  autoStart: { type: 'boolean', description: 'Start automatically whenever Soleil starts.' },
  notes: { type: 'string' },
};

const TOOLS = [
  {
    name: 'host_stats', level: 'read', picked: true, title: 'Host resource snapshot',
    description: 'Read CPU, memory, disk, GPU, and top processes on an allowed host.',
    inputSchema: { type: 'object', properties: { ...machineProp, host: hostRef() }, required: ['host'] },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: 'hostStats',
  },
  {
    name: 'get_status', level: 'read', title: 'Soleil status',
    description: 'List machines, connections, and permissions.',
    inputSchema: { type: 'object', properties: { ...machineProp } },
    annotations: { readOnlyHint: true },
    run: 'getStatus',
  },
  {
    name: 'list_hosts', level: 'read', title: 'List SSH hosts',
    description: 'List saved SSH hosts and connection state.',
    inputSchema: { type: 'object', properties: { ...machineProp } },
    annotations: { readOnlyHint: true },
    run: 'listHosts',
  },
  {
    name: 'list_tunnels', level: 'read', title: 'List tunnels and proxies',
    description: 'List tunnels and live state. Use history=true for 24h, 7d, and 30d totals.',
    inputSchema: { type: 'object', properties: { ...machineProp, status: { type: 'string', enum: ['running', 'stopped', 'error', 'any'], description: 'Filter; default any.' }, history: { type: 'boolean' } } },
    annotations: { readOnlyHint: true },
    run: 'listTunnels',
  },
  {
    name: 'get_logs', level: 'read', title: 'Recent core log',
    description: 'Read recent core log lines.',
    inputSchema: { type: 'object', properties: { ...machineProp, limit: { type: 'integer', minimum: 1, maximum: 400, description: 'Default 60.' } } },
    annotations: { readOnlyHint: true },
    run: 'getLogs',
  },
  {
    name: 'check_port', level: 'read', title: 'Check a local port',
    description: 'Check whether a TCP port is free.',
    inputSchema: { type: 'object', properties: { ...machineProp, port: { type: 'integer', minimum: 1, maximum: 65535 }, bindHost: { type: 'string', description: 'Default 127.0.0.1.' } }, required: ['port'] },
    annotations: { readOnlyHint: true },
    run: 'checkPort',
  },
  {
    name: 'start_tunnel', level: 'control', title: 'Start a tunnel',
    description: 'Start a saved tunnel and report its state.',
    inputSchema: { type: 'object', properties: { ...machineProp, tunnel: tunnelRef }, required: ['tunnel'] },
    annotations: { idempotentHint: true },
    run: 'startTunnel',
  },
  {
    name: 'stop_tunnel', level: 'control', title: 'Stop a tunnel',
    description: 'Stop a saved tunnel.',
    inputSchema: { type: 'object', properties: { ...machineProp, tunnel: tunnelRef }, required: ['tunnel'] },
    annotations: { idempotentHint: true },
    run: 'stopTunnel',
  },
  {
    name: 'test_host', level: 'control', title: 'Test an SSH host',
    description: 'Test SSH access. Use diagnose=true to check each hop.',
    inputSchema: { type: 'object', properties: { ...machineProp, host: hostRef(), diagnose: { type: 'boolean' } }, required: ['host'] },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: 'testHost',
  },
  {
    name: 'create_host', level: 'full', title: 'Add an SSH host',
    description: 'Save an SSH host with user confirmation.',
    inputSchema: { type: 'object', properties: { ...machineProp, ...hostFields }, required: ['host'] },
    run: 'createHost',
  },
  {
    name: 'update_host', level: 'full', title: 'Change an SSH host',
    description: 'Edit fields of a saved SSH host.',
    inputSchema: { type: 'object', properties: { ...machineProp, target: hostRef('The host to change (name or id).'), ...hostFields }, required: ['target'] },
    run: 'updateHost',
  },
  {
    name: 'delete_host', level: 'full', title: 'Delete an SSH host',
    description: 'Delete a host and its tunnels with confirmation.',
    inputSchema: { type: 'object', properties: { ...machineProp, host: hostRef() }, required: ['host'] },
    annotations: { destructiveHint: true },
    run: 'deleteHost',
  },
  {
    name: 'create_tunnel', level: 'full', title: 'Create a tunnel or proxy',
    description: 'Save and start a tunnel. Use start=false to save only.',
    inputSchema: { type: 'object', properties: { ...machineProp, ...tunnelFields, start: { type: 'boolean', description: 'Start it right away (default true).' } }, required: ['type', 'host', 'bindPort'] },
    run: 'createTunnel',
  },
  {
    name: 'update_tunnel', level: 'full', title: 'Change a tunnel',
    description: 'Edit fields of a saved tunnel.',
    inputSchema: { type: 'object', properties: { ...machineProp, target: tunnelRef, ...tunnelFields }, required: ['target'] },
    run: 'updateTunnel',
  },
  {
    name: 'delete_tunnel', level: 'full', title: 'Delete a tunnel',
    description: 'Stop and delete a saved tunnel with confirmation.',
    inputSchema: { type: 'object', properties: { ...machineProp, tunnel: tunnelRef }, required: ['tunnel'] },
    annotations: { destructiveHint: true },
    run: 'deleteTunnel',
  },
  {
    name: 'list_terminals', level: 'read', term: true, title: 'List terminals',
    description: 'List usable terminals and their hosts.',
    inputSchema: { type: 'object', properties: { ...machineProp } },
    annotations: { readOnlyHint: true },
    run: 'listTerminals',
  },
  {
    name: 'open_terminal', level: 'control', term: true, title: 'Open a terminal',
    description: 'Open a shell on an allowed host.',
    inputSchema: { type: 'object', properties: { ...machineProp, host: hostRef(), cols: { type: 'integer', minimum: 20, maximum: 400, description: 'Default 120.' }, rows: { type: 'integer', minimum: 5, maximum: 200, description: 'Default 32.' }, waitMs: { type: 'integer', minimum: 0, maximum: 60000, description: 'How long to wait for the first output; default 3000.' } }, required: ['host'] },
    annotations: { openWorldHint: true },
    run: 'openTerminal',
  },
  {
    name: 'terminal_send', level: 'control', term: true, title: 'Type into a terminal',
    description: 'Type text or keys and return new terminal output.',
    inputSchema: { type: 'object', properties: {
      ...machineProp, terminal: { type: 'string', description: 'Terminal id from list_terminals / open_terminal.' },
      input: { type: 'string', description: 'Text to type.' }, enter: { type: 'boolean', description: 'Press Enter after input (default true when input is given).' },
      keys: { type: 'string', description: 'Special keys, space-separated, e.g. "ctrl-c" or "escape".' },
      waitMs: { type: 'integer', minimum: 0, maximum: 120000, description: 'Longest time to wait for output; default 5000.' },
      idleMs: { type: 'integer', minimum: 100, maximum: 10000, description: 'Stop waiting once the output has been quiet this long; default 800.' },
    }, required: ['terminal'] },
    annotations: { destructiveHint: true, openWorldHint: true },
    run: 'terminalSend',
  },
  {
    name: 'terminal_read', level: 'read', term: true, title: 'Read terminal output',
    description: 'Read recent terminal output or continue from a cursor.',
    inputSchema: { type: 'object', properties: { ...machineProp, terminal: { type: 'string' }, since: { type: 'integer', minimum: 0, description: 'Cursor from an earlier call.' }, lines: { type: 'integer', minimum: 1, maximum: 2000, description: 'Without since: how many last lines to return; default 60.' } }, required: ['terminal'] },
    annotations: { readOnlyHint: true },
    run: 'terminalRead',
  },
  {
    name: 'close_terminal', level: 'control', term: true, title: 'Close a terminal',
    description: 'Close a terminal.',
    inputSchema: { type: 'object', properties: { ...machineProp, terminal: { type: 'string' } }, required: ['terminal'] },
    annotations: { destructiveHint: true },
    run: 'closeTerminal',
  },
  {
    name: 'run_command', level: 'control', exec: true, title: 'Run a command on an SSH host',
    description: 'Run a command on a saved host with confirmation.',
    inputSchema: { type: 'object', properties: { ...machineProp, host: hostRef(), command: { type: 'string' }, timeoutSeconds: { type: 'integer', minimum: 1, maximum: 600, description: 'Default 60.' } }, required: ['host', 'command'] },
    annotations: { destructiveHint: true, openWorldHint: true },
    run: 'runCommand',
  },
  {
    name: 'list_files', level: 'read', files: true, title: 'List files on an SSH host',
    description: 'List files on an allowed host.',
    inputSchema: { type: 'object', properties: { ...machineProp, host: hostRef(), path: { type: 'string', description: 'Directory on the host: absolute, or relative to the login user\'s home (~/ works too). Default: the home directory.' } }, required: ['host'] },
    annotations: { readOnlyHint: true },
    run: 'listFiles',
  },
  {
    name: 'upload_file', level: 'control', files: true, title: 'Upload to an SSH host',
    description: 'Upload a file or folder. pack enables an archive stream; fromHost and remotePath copy from another host. resume continues a failed transfer.',
    inputSchema: { type: 'object', properties: {
      ...machineProp, host: hostRef(),
      fromHost: hostRef('Source host for direct copy, with host as the destination.'),
      remotePath: { type: 'string', description: 'Source path on fromHost, absolute or relative to its login home.' },
      localPath: { type: 'string', description: 'Absolute source path on the computer running the MCP server (~ allowed).' },
      remoteDir: { type: 'string', description: 'Existing destination directory on host, absolute or relative to its login home.' },
      resume: { type: 'string', description: 'Failed resumable transfer ID from the same session. Only waitSeconds may accompany it.' },
      pack: { type: 'boolean', description: 'Stream the transfer as an archive when supported.' },
      waitSeconds: { type: 'integer', minimum: 0, maximum: 300, description: 'How long to wait for the transfer to finish; default 60.' },
    }, anyOf: [{ required: ['host', 'localPath', 'remoteDir'] }, { required: ['host', 'fromHost', 'remotePath', 'remoteDir'] }, { required: ['resume'] }] },
    annotations: { destructiveHint: true, openWorldHint: true },
    run: 'uploadFile',
  },
  {
    name: 'download_file', level: 'control', files: true, title: 'Download from an SSH host',
    description: 'Download a file or folder. pack enables an archive stream; toHost and remoteDir copy to another host. resume continues a failed transfer.',
    inputSchema: { type: 'object', properties: {
      ...machineProp, host: hostRef(),
      remotePath: { type: 'string', description: 'Source path on host, absolute or relative to its login home.' },
      toHost: hostRef('Destination host for direct copy, with host as the source.'),
      remoteDir: { type: 'string', description: 'Existing destination directory on toHost, absolute or relative to its login home.' },
      localDir: { type: 'string', description: 'Absolute path of an existing folder on the computer running the MCP server (~ allowed).' },
      resume: { type: 'string', description: 'Failed resumable transfer ID from the same session. Only waitSeconds may accompany it.' },
      pack: { type: 'boolean', description: 'Stream the transfer as an archive when supported.' },
      waitSeconds: { type: 'integer', minimum: 0, maximum: 300, description: 'How long to wait for the transfer to finish; default 60.' },
    }, anyOf: [{ required: ['host', 'remotePath', 'localDir'] }, { required: ['host', 'toHost', 'remotePath', 'remoteDir'] }, { required: ['resume'] }] },
    annotations: { destructiveHint: true, openWorldHint: true },
    run: 'downloadFile',
  },
  {
    name: 'sync_folder', level: 'control', files: true, title: 'Preview or run a folder sync',
    description: 'Preview with host and folders, then confirm a run with planId. Set deleteExtra on both calls to delete extra files on push.',
    inputSchema: { type: 'object', properties: {
      ...machineProp, host: hostRef(),
      localDir: { type: 'string', description: 'Absolute directory on this computer.' },
      remoteDir: { type: 'string', description: 'Absolute directory or ~/ on a directly connected host.' },
      direction: { type: 'string', enum: ['push', 'pull'] },
      hash: { type: 'boolean', description: 'Compare equal-size files with SHA-256.' },
      deleteExtra: { type: 'boolean', description: 'For push, set true in both the preview and execution to delete extra remote files.' },
      planId: { type: 'string', description: 'Use the planId returned by a preview in this MCP session.' },
      waitSeconds: { type: 'integer', minimum: 0, maximum: 300 },
    }, anyOf: [{ required: ['host', 'localDir', 'remoteDir', 'direction'] }, { required: ['planId'] }] },
    annotations: { destructiveHint: true, openWorldHint: true },
    run: 'syncFolder',
  },
  {
    name: 'transfer_status', level: 'read', files: true, title: 'Transfer status',
    description: 'Check an agent file transfer.',
    inputSchema: { type: 'object', properties: { transfer: { type: 'string', description: 'Transfer id returned by upload_file / download_file.' }, waitSeconds: { type: 'integer', minimum: 0, maximum: 300, description: 'Wait up to this long for it to finish; default 0.' } }, required: ['transfer'] },
    annotations: { readOnlyHint: true },
    run: 'transferStatus',
  },
  {
    name: 'list_containers', level: 'read', ctr: true, title: 'List containers on an SSH host',
    description: 'List containers on an allowed host.',
    inputSchema: { type: 'object', properties: {
      ...machineProp, host: hostRef(),
      stats: { type: 'boolean', description: 'Include CPU / memory use; default false.' },
      sudo: { type: 'boolean', description: 'Run docker through sudo, for a login user not in the docker group. The user approves this once per session and host. Default false.' },
    }, required: ['host'] },
    annotations: { readOnlyHint: true },
    run: 'listContainers',
  },
  {
    name: 'container_logs', level: 'read', ctr: true, title: 'Read container logs',
    description: 'Read recent logs from a container.',
    inputSchema: { type: 'object', properties: {
      ...machineProp, host: hostRef(), container: { type: 'string', description: 'Container name or id (see list_containers).' },
      lines: { type: 'integer', minimum: 1, maximum: 5000, description: 'How many last lines; default 200.' },
      since: { type: 'string', description: 'Only lines after this: a duration (30s, 10m, 2h, 1d), a date or time (2026-01-31, 2026-01-31T08:00:00Z) or Unix seconds.' },
      timestamps: { type: 'boolean', description: 'Prefix each line with its time; default false.' },
      sudo: { type: 'boolean', description: 'As in list_containers.' },
    }, required: ['host', 'container'] },
    annotations: { readOnlyHint: true },
    run: 'containerLogs',
  },
  {
    name: 'container_action', level: 'control', ctr: true, title: 'Start, stop or remove a container',
    description: 'Change a container state with confirmation.',
    inputSchema: { type: 'object', properties: {
      ...machineProp, host: hostRef(), container: { type: 'string', description: 'Container name or id (see list_containers).' },
      action: { type: 'string', enum: Object.keys(ACTIONS) },
      force: { type: 'boolean', description: 'remove only: also a running container (it is killed first).' },
      sudo: { type: 'boolean', description: 'As in list_containers.' },
    }, required: ['host', 'container', 'action'] },
    annotations: { destructiveHint: true, openWorldHint: true },
    run: 'containerAction',
  },
];
const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

function invalidArg(message, spec) {
  throw new ToolError(message + (spec?.description ? '\n' + spec.description : ''));
}

function checkArgs(args, schema) {
  for (const k of schema.required || []) {
    if (args[k] === undefined || args[k] === null || args[k] === '') invalidArg(`缺少参数 ${k}`, schema.properties[k]);
  }
  for (const [k, v] of Object.entries(args)) {
    const p = schema.properties[k];
    if (!p) throw new ToolError(`不认识的参数 ${k}`);
    if (v === null || v === undefined) continue;
    if (p.type === 'integer' && !Number.isInteger(v)) invalidArg(`参数 ${k} 要是整数`, p);
    if (p.type === 'string' && typeof v !== 'string') invalidArg(`参数 ${k} 要是字符串`, p);
    if (p.type === 'boolean' && typeof v !== 'boolean') invalidArg(`参数 ${k} 要是 true / false`, p);
    if (p.enum && !p.enum.includes(v)) invalidArg(`参数 ${k} 只能是 ${p.enum.join(' / ')}`, p);
    if (p.minimum !== undefined && v < p.minimum) invalidArg(`参数 ${k} 不能小于 ${p.minimum}`, p);
    if (p.maximum !== undefined && v > p.maximum) invalidArg(`参数 ${k} 不能大于 ${p.maximum}`, p);
  }
}

function accessError(tool, opts) {
  if (LEVELS[opts.level] < LEVELS[tool.level]) {
    return `Soleil 给智能体的权限是「${LEVEL_NAMES[opts.level]}」，${tool.name} 需要「${LEVEL_NAMES[tool.level]}」。需要的话请用户在 Soleil → 设置 → 智能体接入（MCP）里调整。`;
  }
  if (tool.exec && !opts.allowExec) return 'Soleil 没有允许智能体在服务器上执行命令（设置 → 智能体接入（MCP）→「允许在服务器上执行命令」）。';
  if (tool.term && !opts.allowTerminal) return 'Soleil 没有允许智能体操作终端（设置 → 智能体接入（MCP）→「允许操作终端」）。';
  if (tool.files && !opts.allowFiles) return 'Soleil 没有允许智能体传输文件（设置 → 智能体接入（MCP）→「允许传输文件」）。';
  if (tool.picked && !Object.values(opts.terminalHosts).some((ids) => Array.isArray(ids) && ids.length)) return '请先在智能体可操作的主机中选择允许读取监控的主机。';
  if (tool.ctr && !opts.allowContainers) return 'Soleil 没有允许智能体管理容器（设置 → 智能体接入（MCP）→「允许管理容器」）。';
  return '';
}

const TUNNEL_LIST_PARAMETERS = ['type', 'bindPort', 'bindHost'];
const LIST_PARAMETERS = {
  create_tunnel: TUNNEL_LIST_PARAMETERS,
  update_tunnel: TUNNEL_LIST_PARAMETERS,
  upload_file: ['fromHost', 'remotePath', 'localPath', 'remoteDir'],
  download_file: ['toHost', 'remotePath', 'remoteDir', 'localDir'],
  sync_folder: ['deleteExtra', 'planId'],
};

function listSchema(tool, opts) {
  const schema = tool.inputSchema;
  const properties = {};
  const forwardsOnly = !opts.allowProxy && ['create_tunnel', 'update_tunnel'].includes(tool.name);
  const described = LIST_PARAMETERS[tool.name];
  for (const [key, { description, ...spec }] of Object.entries(schema.properties)) {
    if (forwardsOnly && ['proxyMode', 'proxyUser', 'proxyPass'].includes(key)) continue;
    if (forwardsOnly && key === 'type') {
      spec.enum = spec.enum.filter((type) => !PROXY_TYPES.has(type));
      spec.description = `Use ${localForward} or ${remoteForward}.`;
    } else if (described?.includes(key)) {
      spec.description = description;
    }
    properties[key] = spec;
  }
  return { ...schema, properties };
}

function visibleTools(opts) {
  return TOOLS.filter((tool) => !accessError(tool, opts)).map((tool) => ({
    name: tool.name, title: tool.title, description: tool.description, inputSchema: listSchema(tool, opts),
    ...(tool.annotations ? { annotations: { title: tool.title, ...tool.annotations } } : {}),
  }));
}

module.exports = { TOOLS, TOOL_MAP, checkArgs, accessError, visibleTools };
