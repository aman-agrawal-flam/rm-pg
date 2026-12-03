import * as vscode from 'vscode';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const ENV_FILE = '.rmpg.env';
// Never synced: venvs/binaries differ by OS; .claude keeps Claude state on this machine; the rest are secrets.
const DEFAULT_IGNORES = [
  '.venv', 'venv', 'node_modules', '__pycache__', '.claude', ENV_FILE,
  '.env*', '*.pem', '*.key', '*env.sh', 'id_rsa*', 'id_ed25519*', 'rclone*.conf',
];
// Names that look like credentials; Connect lists them so nothing leaks unnoticed.
const SECRET_RE = /^\.env|env\.sh$|\.(pem|key|p12|pfx)$|^id_(rsa|ed25519|ecdsa)|^rclone.*\.conf$|^(credentials|secrets?|tokens?)(\.|$)/i;

interface Box {
  user: string;
  host: string;
  port: string;
  forwards: string[];
  local: string; // folder on this Mac, picked on Connect (any folder, not tied to the workspace)
  dir: string;
  session: string;
}

let out: vscode.OutputChannel;
let bar: vscode.StatusBarItem;
let timer: NodeJS.Timeout | undefined;
let extDir: string;
let state: vscode.Memento;
let global: vscode.Memento;

// Machines view: the last RECENT_MAX machines connected to, plus the ones saved under a name (kept until forgotten).
// Stored per user (globalState), so every window sees the same list. Keyed by user@host:port.
interface Machine {
  user: string;
  host: string;
  port: string;
  forwards: string[];
  name?: string; // set = saved
  local?: string; // folder last synced with it
  last: number; // ms, last connect
}
const MACHINES = 'rmpg.machines';
const RECENT_MAX = 4;
const machinesChanged = new vscode.EventEmitter<void>();
let connectedKey: string | undefined;
const machineKey = (m: Pick<Machine, 'user' | 'host' | 'port'>) => `${m.user}@${m.host}:${m.port}`;
const sshCmd = (m: Pick<Machine, 'user' | 'host' | 'port' | 'forwards'>) =>
  `ssh -p ${m.port} ${m.user}@${m.host}${m.forwards.map(f => ` -L ${f}`).join('')}`;
// Saved by name, then recent newest first.
const machines = (): Machine[] => {
  const all = global.get<Machine[]>(MACHINES, []);
  return [
    ...all.filter(m => m.name).sort((a, b) => a.name!.localeCompare(b.name!)),
    ...all.filter(m => !m.name).sort((a, b) => b.last - a.last),
  ];
};
async function setMachines(all: Machine[]) {
  const recent = all.filter(m => !m.name).sort((a, b) => b.last - a.last).slice(0, RECENT_MAX);
  await global.update(MACHINES, [...all.filter(m => m.name), ...recent]);
  machinesChanged.fire();
}
async function remember(b: Box) {
  const key = machineKey(b);
  const old = machines().find(m => machineKey(m) === key);
  await setMachines([
    { user: b.user, host: b.host, port: b.port, forwards: b.forwards, name: old?.name, local: b.local, last: Date.now() },
    ...machines().filter(m => machineKey(m) !== key),
  ]);
}
function setConnected(key: string | undefined) {
  connectedKey = key;
  machinesChanged.fire();
}
const ago = (ms: number) => {
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};
const machineTree: vscode.TreeDataProvider<Machine> = {
  onDidChangeTreeData: machinesChanged.event,
  getChildren: m => (m ? [] : machines()),
  getTreeItem: m => {
    const key = machineKey(m);
    const on = key === connectedKey;
    const item = new vscode.TreeItem(m.name ?? key, vscode.TreeItemCollapsibleState.None);
    item.id = key;
    item.description = [m.name ? key : '', on ? 'connected' : ago(m.last)].filter(Boolean).join(' · ');
    item.iconPath = new vscode.ThemeIcon(on ? 'vm-active' : m.name ? 'star-full' : 'history');
    item.tooltip = [sshCmd(m), m.local && `last folder: ${m.local}`, `last connected: ${new Date(m.last).toLocaleString()}`]
      .filter(Boolean).join('\n');
    item.contextValue = m.name ? 'machine.saved' : 'machine.recent';
    return item;
  },
};

// Sidebar: a flat list of rows rebuilt on every poll; empty list shows the welcome/Connect view.
interface Row {
  label: string;
  description?: string;
  icon: string;
  tooltip?: string;
  command?: vscode.Command;
  id?: string; // stable id keeps a section's expanded/collapsed state across refreshes
  children?: Row[];
}
let view: vscode.TreeView<Row>;
let rows: Row[] = [];
let syncRows: Row[] = [];
let computeRow: Row | undefined;
const rowsChanged = new vscode.EventEmitter<void>();
const tree: vscode.TreeDataProvider<Row> = {
  onDidChangeTreeData: rowsChanged.event,
  getChildren: r => (r ? r.children ?? [] : rows),
  getTreeItem: r =>
    Object.assign(
      new vscode.TreeItem(r.label, r.children ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None),
      { id: r.id, description: r.description, iconPath: new vscode.ThemeIcon(r.icon), tooltip: r.tooltip ?? r.description, command: r.command },
    ),
};

function render() {
  rows = syncRows.length ? [...syncRows, ...(computeRow ? [computeRow] : [])] : [];
  rowsChanged.fire();
  vscode.commands.executeCommand('setContext', 'rmpg.connected', rows.length > 0);
}

function setRows(next: Row[]) {
  syncRows = next;
  if (!next.length) computeRow = undefined;
  render();
}

// Folder + remote rows shared by the healthy and the broken state.
const placeRows = (box: Box): Row[] => [
  {
    label: path.basename(box.local),
    description: box.local,
    icon: 'folder',
    tooltip: `${box.local}\nclick: reveal in Finder`,
    command: { command: 'revealFileInOS', title: 'Reveal', arguments: [vscode.Uri.file(box.local)] },
  },
  {
    label: `${box.host}:${box.port}`,
    description: box.dir,
    icon: 'remote',
    tooltip: `${dest(box)}:${box.port}:${box.dir}\nclick: open tmux terminal`,
    command: { command: 'rmpg.terminal', title: 'Open Terminal' },
  },
];

export function activate(ctx: vscode.ExtensionContext) {
  extDir = ctx.extensionPath;
  // VSIX installs can drop the executable bit; the bundled tools need it.
  for (const f of [bundledMutagen(), path.join(extDir, 'cli', 'rmpg')]) {
    try {
      fs.chmodSync(f, 0o755);
    } catch {
      // not bundled (source checkout before mutagen is built): run() reports how to build it
    }
  }
  state = ctx.workspaceState;
  global = ctx.globalState;
  view = vscode.window.createTreeView('rmpg.view', { treeDataProvider: tree });
  // Opening the panel re-checks for a connection made elsewhere (another window, the CLI, an older version).
  view.onDidChangeVisibility(e => e.visible && !timer && adopt());
  out = vscode.window.createOutputChannel('rm-pg');
  bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  bar.command = 'rmpg.status';
  ctx.subscriptions.push(
    out,
    bar,
    rowsChanged,
    view,
    machinesChanged,
    vscode.window.createTreeView('rmpg.machines', { treeDataProvider: machineTree }),
    { dispose: stopPolling },
    command('rmpg.connect', () => connect()),
    command('rmpg.connectMachine', (m?: Machine) => connect(m ?? requireMachine())),
    command('rmpg.nameMachine', (m?: Machine) => nameMachine(m ?? requireMachine())),
    command('rmpg.forgetMachine', (m?: Machine) => forgetMachine(m ?? requireMachine())),
    command('rmpg.terminal', async () => openTerminal(requireBox())),
    command('rmpg.status', showStatus),
    command('rmpg.disconnect', disconnect),
  );
  try {
    const box = loadBox();
    if (box) startPolling(box);
    else {
      setRows([]);
      adopt();
    }
  } catch (e) {
    fail(e);
  }
}

export function deactivate() {
  stopPolling();
}

// Every failure gets a popup + the full log; nothing fails silently.
function command(id: string, fn: (...args: any[]) => Promise<unknown>) {
  return vscode.commands.registerCommand(id, (...args: any[]) => fn(...args).catch(fail));
}

function fail(e: unknown) {
  const msg = errMsg(e);
  out.appendLine(`ERROR: ${msg}`);
  out.show(true);
  vscode.window.showErrorMessage(`rm-pg: ${msg}`);
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const cfg = () => vscode.workspace.getConfiguration('rmpg');
// Bundled fork by default; its agent bundle sits next to the binary in build/.
const bundledMutagen = () => path.join(extDir, 'third-party', 'mutagen', 'build', 'mutagen');
const mutagen = () => cfg().get<string>('mutagenPath') || bundledMutagen();
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
// LogLevel=ERROR hides Vast's login banner but keeps real errors (e.g. host key changed).
const sshOpts = (b: Box) => ['-p', b.port, '-o', 'StrictHostKeyChecking=accept-new', '-o', 'LogLevel=ERROR'];
const dest = (b: Box) => `${b.user}@${b.host}`;

function run(cmd: string, args: string[], quiet = false): Promise<string> {
  if (!quiet) out.appendLine(`$ ${cmd} ${args.join(' ')}`);
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
      if (!quiet && stderr.trim()) out.appendLine(stderr.trim());
      if (!err) return resolve(stdout);
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        const hint = cmd === bundledMutagen()
          ? ` (not built: cd ${path.join(extDir, 'third-party', 'mutagen')} && go run scripts/build.go)`
          : '';
        return reject(new Error(`${cmd} not found${hint}`));
      }
      reject(new Error(stderr.trim() || err.message));
    });
  });
}

// Accepts Vast's card text, e.g. "Direct ssh connect: ssh -p 41234 root@1.2.3.4 -L 8080:localhost:8080".
function parseSsh(input: string): Pick<Box, 'user' | 'host' | 'port' | 'forwards'> {
  const t = input.trim().split(/\s+/);
  const args = t.slice(t.lastIndexOf('ssh') + 1);
  let port = '22';
  let target = '';
  const forwards: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-p') port = args[++i];
    else if (/^-p\d+$/.test(a)) port = a.slice(2);
    else if (a === '-L') forwards.push(args[++i]);
    else if (a === '-i') throw new Error('-i is not supported: Mutagen uses plain ssh, so add the key to ssh-agent or ~/.ssh/config');
    else if (a.startsWith('-')) throw new Error(`unsupported ssh flag: ${a}`);
    else if (/^[^@]+@[^@]+$/.test(a)) target = a;
    else throw new Error(`unexpected token in ssh command: ${a}`);
  }
  if (!target) throw new Error('no user@host found in ssh command');
  if (!/^\d+$/.test(port ?? '')) throw new Error(`bad port: ${port}`);
  if (forwards.some(f => !f)) throw new Error('-L without a value');
  const [user, host] = target.split('@');
  return { user, host, port, forwards };
}

// This window remembers which folder it synced; the folder's .rmpg.env holds the rest.
// Fallback: a .rmpg.env in an open workspace folder (connected by an older version or another window).
function loadBox(): Box | undefined {
  const local =
    state.get<string>('rmpg.local') ??
    vscode.workspace.workspaceFolders?.map(f => f.uri.fsPath).find(p => fs.existsSync(path.join(p, ENV_FILE)));
  if (!local) return undefined;
  const file = path.join(local, ENV_FILE);
  if (!fs.existsSync(file)) return undefined;
  const v: Record<string, string> = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^(\w+)='(.*)'$/);
    if (m) v[m[1]] = m[2].replace(/'\\''/g, "'");
  }
  for (const k of ['RMPG_USER', 'RMPG_HOST', 'RMPG_PORT', 'RMPG_DIR', 'RMPG_SESSION']) {
    if (!v[k]) throw new Error(`${ENV_FILE} is missing ${k}; run "rm-pg: Connect" again`);
  }
  return {
    user: v.RMPG_USER,
    host: v.RMPG_HOST,
    port: v.RMPG_PORT,
    local,
    dir: v.RMPG_DIR,
    session: v.RMPG_SESSION,
    forwards: v.RMPG_FORWARDS ? v.RMPG_FORWARDS.split(' ') : [],
  };
}

// Machine-wide fallback: Mutagen knows every rm-pg session, whichever window or version created it.
// Prefers the session whose folder overlaps this window's workspace.
async function discover(): Promise<Box | undefined> {
  const raw = (await run(mutagen(), ['sync', 'list', '--template', '{{json .}}'], true)).trim();
  const sessions: any[] = (raw && JSON.parse(raw)) || [];
  const locals: string[] = sessions
    .filter(s => s.name?.startsWith('rmpg-') && s.alpha?.path && fs.existsSync(path.join(s.alpha.path, ENV_FILE)))
    .map(s => s.alpha.path);
  const ws = vscode.workspace.workspaceFolders?.map(f => f.uri.fsPath) ?? [];
  const overlaps = (l: string) => ws.some(w => w === l || w.startsWith(l + path.sep) || l.startsWith(w + path.sep));
  const local = locals.find(overlaps) ?? locals[0];
  if (!local) return undefined;
  await state.update('rmpg.local', local);
  return loadBox();
}

function adopt() {
  discover()
    .then(box => box && startPolling(box))
    .catch(e => out.appendLine(`looking for existing connection failed: ${errMsg(e)}`));
}

function requireBox(): Box {
  const box = loadBox();
  if (!box) throw new Error('not connected; run "rm-pg: Connect"');
  return box;
}

// Shell-sourceable so cli/rmpg can read the same file.
async function saveBox(b: Box) {
  const lines = [
    ['RMPG_USER', b.user],
    ['RMPG_HOST', b.host],
    ['RMPG_PORT', b.port],
    ['RMPG_DIR', b.dir],
    ['RMPG_SESSION', b.session],
    ['RMPG_FORWARDS', b.forwards.join(' ')],
  ].map(([k, v]) => `${k}=${q(v)}`);
  fs.writeFileSync(path.join(b.local, ENV_FILE), lines.join('\n') + '\n');
  await state.update('rmpg.local', b.local);
}

// Root .gitignore only; Mutagen's ignore syntax is gitignore-like.
function gitignore(dir: string): string[] {
  const f = path.join(dir, '.gitignore');
  if (!fs.existsSync(f)) return [];
  return fs
    .readFileSync(f, 'utf8')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'));
}

// rmpg.outputs: folders (relative to the synced folder) that sync remote -> this Mac only, each in its own
// one-way-safe session; the main two-way session ignores them. In two-way-resolved this Mac wins conflicts, so
// a copy taken while the box was still writing (a half-written mp4) could overwrite the finished file there.
function outputs(): string[] {
  return cfg().get<string[]>('outputs', []).map(o => o.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean).map(o => {
    if (o.split('/').includes('..')) throw new Error(`rmpg.outputs: "${o}" leaves the synced folder`);
    return o;
  });
}
const outLabel = (box: Box) => `rmpg-out=${box.session}`;
const outName = (box: Box, o: string) => `${box.session}-out-${o.replace(/[^A-Za-z0-9-]/g, '-')}`;

// The output sessions of ``box`` (mutagen sync list JSON), [] when there are none.
async function outSessions(box: Box): Promise<any[]> {
  const raw = (await run(mutagen(), ['sync', 'list', '--label-selector', outLabel(box), '--template', '{{json .}}'], true)).trim();
  return (raw && JSON.parse(raw)) || [];
}

async function flushOutputs(box: Box) {
  if ((await outSessions(box)).length) await run(mutagen(), ['sync', 'flush', '--label-selector', outLabel(box)]);
}

async function terminateOutputs(box: Box) {
  if ((await outSessions(box)).length) await run(mutagen(), ['sync', 'terminate', '--label-selector', outLabel(box)]);
}

// Rough gitignore matcher for the pre-sync summary only; Mutagen does the real matching.
function matcher(patterns: string[]) {
  const res = patterns
    .filter(p => !p.startsWith('!'))
    .map(p => {
      const anchored = p.startsWith('/') || p.slice(0, -1).includes('/');
      const body = p
        .replace(/^\//, '')
        .replace(/\/$/, '')
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '\0')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]')
        .replace(/\0/g, '.*');
      return new RegExp(anchored ? `^${body}(/|$)` : `(^|/)${body}(/|$)`);
    });
  return (rel: string) => res.some(r => r.test(rel));
}

// What would upload (approximate, see matcher) and which secret-looking files stay local / would leak.
function survey(dir: string, ignored: (rel: string) => boolean) {
  let files = 0;
  let bytes = 0;
  const kept: string[] = [];
  const leaking: string[] = [];
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const skip = e.name === '.git' || ignored(r);
      if (e.isFile() && SECRET_RE.test(e.name)) (skip ? kept : leaking).push(r);
      if (skip) continue;
      if (e.isDirectory()) walk(r);
      else if (e.isFile()) {
        files++;
        bytes += fs.statSync(path.join(dir, r)).size;
      }
    }
  };
  walk('');
  return { files, bytes, kept, leaking };
}

const list = (xs: string[]) => xs.slice(0, 8).join(', ') + (xs.length > 8 ? ` …+${xs.length - 8} more` : '');

// Machines-view buttons always pass the row; the palette has none of these commands (package.json).
function requireMachine(): Machine {
  throw new Error('pick a machine in the rm-pg Machines view');
}

async function nameMachine(m: Machine) {
  const name = await vscode.window.showInputBox({
    prompt: `Name for ${machineKey(m)} (empty = unsave, it becomes a recent machine)`,
    value: m.name ?? '',
    ignoreFocusOut: true,
  });
  if (name === undefined) return;
  const key = machineKey(m);
  const taken = machines().find(o => o.name === name.trim() && machineKey(o) !== key);
  if (name.trim() && taken) throw new Error(`"${name.trim()}" is already ${machineKey(taken)}`);
  await setMachines(machines().map(o => (machineKey(o) === key ? { ...o, name: name.trim() || undefined } : o)));
}

async function forgetMachine(m: Machine) {
  await setMachines(machines().filter(o => machineKey(o) !== machineKey(m)));
}

// Saved and recent machines first; "New SSH command…" (or none stored yet) asks for one.
async function pickSsh(prev: Box | undefined): Promise<string | undefined> {
  const ms = machines();
  type Item = vscode.QuickPickItem & { m?: Machine };
  const items: Item[] = [
    ...ms.map(m => ({
      label: `$(${m.name ? 'star-full' : 'history'}) ${m.name ?? machineKey(m)}`,
      description: [m.name ? machineKey(m) : '', ago(m.last)].filter(Boolean).join(' · '),
      detail: sshCmd(m),
      m,
    })),
    { label: '$(add) New SSH command…' },
  ];
  const pick = ms.length
    ? await vscode.window.showQuickPick(items, { title: 'rm-pg: machine', placeHolder: 'Pick a machine', ignoreFocusOut: true })
    : items[items.length - 1];
  if (!pick) return undefined;
  if (pick.m) return sshCmd(pick.m);
  return vscode.window.showInputBox({
    prompt: 'Paste the SSH command (e.g. from the Vast instance card)',
    placeHolder: 'ssh -p 41234 root@1.2.3.4 -L 8080:localhost:8080',
    value: prev && sshCmd(prev),
    ignoreFocusOut: true,
  });
}

async function connect(machine?: Machine) {
  const prev = loadBox();
  const picked = await vscode.window.showOpenDialog({
    canSelectFolders: true,
    canSelectFiles: false,
    canSelectMany: false,
    defaultUri: machine?.local
      ? vscode.Uri.file(machine.local)
      : prev ? vscode.Uri.file(prev.local) : vscode.workspace.workspaceFolders?.[0]?.uri,
    openLabel: 'Sync this folder',
    title: 'rm-pg: folder to sync with the remote',
  });
  if (!picked?.length) return;
  const dir = picked[0].fsPath;
  const input = machine ? sshCmd(machine) : await pickSsh(prev);
  if (!input) return;
  const name = path.basename(dir).replace(/[^A-Za-z0-9-]/g, '-');
  const box: Box = {
    ...parseSsh(input),
    local: dir,
    dir: `${cfg().get<string>('remoteRoot', '/workspace')}/${name}`,
    session: `rmpg-${name}`,
  };

  // Last look before anything leaves this machine.
  const outs = outputs();
  const ignores = [
    ...DEFAULT_IGNORES, ...gitignore(dir), ...cfg().get<string[]>('extraIgnores', []),
    ...outs.map(o => `/${o}`), // their own one-way sessions
  ];
  const sv = survey(dir, matcher(ignores));
  const detail = [
    `${dir}\n→ ${box.host}:${box.dir}`,
    outs.length ? `Outputs (box → this Mac only): ${outs.join(', ')}` : '',
    `≈ ${sv.files} files, ${size(sv.bytes)}`,
    sv.kept.length ? `Kept local (secret-looking): ${list(sv.kept)}` : '',
    sv.leaking.length
      ? `⚠️ WILL UPLOAD secret-looking files: ${list(sv.leaking)}\nAdd them to .gitignore or rmpg.extraIgnores to keep them local.`
      : '',
  ].filter(Boolean).join('\n\n');
  const ok = sv.leaking.length ? 'Upload anyway' : 'Sync';
  if ((await vscode.window.showWarningMessage('rm-pg: start two-way sync?', { modal: true, detail }, ok)) !== ok) return;

  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'rm-pg' },
    async p => {
      p.report({ message: 'checking ssh…' });
      await run('ssh', [
        ...sshOpts(box), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', dest(box),
        `mkdir -p ${[box.dir, ...outs.map(o => `${box.dir}/${o}`)].map(q).join(' ')} && { command -v tmux >/dev/null || { echo 'tmux missing on remote: apt-get install -y tmux' >&2; exit 3; }; }`,
      ]);

      p.report({ message: 'creating sync session (first run installs the Mutagen agent on the remote)…' });
      // Fails when no previous session exists, which is the normal case.
      await run(mutagen(), ['sync', 'terminate', box.session]).catch(() => undefined);
      await terminateOutputs(box);
      // One sync per window: switching folders stops the old one (its files stay on both sides).
      if (prev && prev.session !== box.session) {
        await run(mutagen(), ['sync', 'terminate', prev.session])
          .catch(e => out.appendLine(`old session ${prev.session} already gone: ${errMsg(e)}`));
        await terminateOutputs(prev);
        fs.rmSync(path.join(prev.local, ENV_FILE), { force: true });
      }
      await run(mutagen(), [
        'sync', 'create',
        '--name', box.session,
        '--mode', 'two-way-resolved', // local wins conflicts
        '--ignore-vcs',
        ...ignores.map(i => `--ignore=${i}`),
        dir,
        `${box.user}@${box.host}:${box.port}:${box.dir}`,
      ]);
      // Outputs: alpha = the box, beta = this Mac. one-way-safe never sends anything to the box and never
      // deletes or overwrites a file changed on this Mac (that shows as a conflict instead).
      for (const o of outs) {
        fs.mkdirSync(path.join(dir, o), { recursive: true });
        await run(mutagen(), [
          'sync', 'create',
          '--name', outName(box, o),
          '--label', outLabel(box),
          '--mode', 'one-way-safe',
          '--ignore-vcs',
          '--ignore=.DS_Store',
          `${box.user}@${box.host}:${box.port}:${box.dir}/${o}`,
          path.join(dir, o),
        ]);
      }
      await saveBox(box);
      await remember(box);
      // The session exists from here on: show it even if the initial sync below fails.
      startPolling(box);

      await flushWithProgress(p, box.session, 'initial sync');
      await flushOutputs(box);
    },
  );

  openTerminal(box);
  vscode.window.showInformationMessage(`rm-pg: ${dir} ⇄ ${box.host}:${box.dir}`);
}

function openTerminal(box: Box) {
  vscode.window
    .createTerminal({
      name: `rm-pg ${box.host}`,
      shellPath: 'ssh',
      shellArgs: [
        '-t', ...sshOpts(box), ...box.forwards.flatMap(f => ['-L', f]), dest(box),
        `tmux new -A -s ${box.session} -c ${q(box.dir)}`,
      ],
    })
    .show();
}

async function showStatus() {
  const box = requireBox();
  out.appendLine(await run(mutagen(), ['sync', 'list', '--long', box.session]));
  if ((await outSessions(box)).length) {
    out.appendLine(await run(mutagen(), ['sync', 'list', '--long', '--label-selector', outLabel(box)]));
  }
  out.show();
}

async function disconnect() {
  const box = requireBox();
  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'rm-pg' },
      async p => {
        await flushWithProgress(p, box.session, 'final sync');
        p.report({ message: 'final sync: outputs…' });
        await flushOutputs(box);
      },
    );
  } catch (e) {
    const go = await vscode.window.showWarningMessage(
      `Final sync failed: ${errMsg(e)}\nDisconnect anyway? Remote changes not yet synced will NOT reach this machine.`,
      { modal: true },
      'Disconnect',
    );
    if (go !== 'Disconnect') return;
  }
  await run(mutagen(), ['sync', 'terminate', box.session]);
  await terminateOutputs(box);
  fs.rmSync(path.join(box.local, ENV_FILE), { force: true });
  await state.update('rmpg.local', undefined);
  stopPolling();
  setConnected(undefined);
  bar.hide();
  setRows([]);
  vscode.window.showInformationMessage('rm-pg: disconnected. Files on the box were left in place.');
}

// One session from `mutagen sync list` JSON (field names: pkg/api/models/synchronization).
async function snapshot(session: string) {
  const [s] = JSON.parse(await run(mutagen(), ['sync', 'list', session, '--template', '{{json .}}'], true));
  if (!s) throw new Error(`mutagen has no session ${session}`);
  return s;
}

const size = (n = 0) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : `${(n / 1e6).toFixed(1)} MB`);

// Transfer speed from totalReceivedSize deltas over the last few seconds (sidebar polls every 2 s, flush every 0.5 s).
// Counts reconstructed file bytes, so rsync-reused blocks count too; for new files it is ~wire speed (pre-compression).
const RATE_WINDOW_MS = 4000;
let rateSamples: { t: number; bytes: number; key: string }[] = [];
function rate(key: string, bytes: number): number | undefined {
  const now = Date.now();
  const last = rateSamples[rateSamples.length - 1];
  // New staging pass (other direction or counter restarted): start over.
  if (last && (last.key !== key || bytes < last.bytes || now - last.t > RATE_WINDOW_MS)) rateSamples = [];
  rateSamples.push({ t: now, bytes, key });
  while (rateSamples.length > 2 && now - rateSamples[0].t > RATE_WINDOW_MS) rateSamples.shift();
  const first = rateSamples[0];
  return now - first.t >= 400 ? ((bytes - first.bytes) * 1000) / (now - first.t) : undefined;
}
const speed = (bps: number) => `${(bps / 1e6).toFixed(1)} MB/s (${((bps * 8) / 1e6).toFixed(0)} Mbps)`;

// Phase + progress in words. Mutagen only knows byte sizes per file, so % is by file count.
// staging-beta = files being received by the remote (upload); staging-alpha = by this Mac.
function describe(s: any): { text: string; file?: string } {
  const stage = (verb: string, p: any) => {
    if (!p?.expectedFiles) return { text: `${verb}…` };
    const r = rate(`${s.identifier}/${verb}`, p.totalReceivedSize ?? 0);
    return {
      text: `${verb} ${p.receivedFiles}/${p.expectedFiles} files (${Math.floor((100 * p.receivedFiles) / p.expectedFiles)}%) · ${size(p.totalReceivedSize)}${r === undefined ? '' : ` · ${speed(r)}`}`,
      file: p.path,
    };
  };
  switch (s.status) {
    case 'watching': return { text: 'in sync' };
    case 'connecting-alpha':
    case 'connecting-beta': return { text: 'connecting…' };
    case 'scanning': return { text: 'scanning files…' };
    case 'staging-beta': return stage('uploading', s.beta?.stagingProgress);
    case 'staging-alpha': return stage('downloading', s.alpha?.stagingProgress);
    case 'reconciling':
    case 'transitioning':
    case 'saving': return { text: 'applying changes…' };
    default: return { text: s.status };
  }
}

// Flush, mirroring live sync progress into the notification until it completes.
async function flushWithProgress(p: vscode.Progress<{ message?: string }>, session: string, label: string) {
  p.report({ message: `${label}…` });
  let logged = false;
  const t = setInterval(async () => {
    try {
      const d = describe(await snapshot(session));
      p.report({ message: `${label}: ${d.text}${d.file ? ` · ${d.file}` : ''}` });
    } catch (e) {
      // The flush itself surfaces real failures; note why progress is missing once.
      if (!logged) out.appendLine(`progress unavailable: ${errMsg(e)}`);
      logged = true;
    }
  }, 500);
  try {
    await run(mutagen(), ['sync', 'flush', session]);
  } finally {
    clearInterval(t);
  }
}

function startPolling(box: Box) {
  stopPolling();
  setConnected(machineKey(box));
  const tick = async () => {
    try {
      const s = await snapshot(box.session);
      const d = describe(s);
      const conflicts = s.conflicts?.length ?? 0;
      const outs = await outSessions(box);
      const outBad = outs.some(o => o.lastError || o.conflicts?.length);
      const bad = Boolean(s.lastError) || conflicts > 0 || outBad;
      const icon = bad ? 'warning' : s.status === 'watching' ? 'check' : 'sync~spin';
      bar.text = `$(${icon}) rm-pg: ${d.text}${conflicts ? ` · ${conflicts} conflicts` : ''}`;
      bar.tooltip = s.lastError || [d.file, `${dest(box)}:${box.port} ⇄ ${box.dir}`].filter(Boolean).join('\n');
      bar.backgroundColor = bad ? new vscode.ThemeColor('statusBarItem.errorBackground') : undefined;
      const status: vscode.Command = { command: 'rmpg.status', title: 'Show Sync Status' };
      setRows([
        { label: d.text, icon, description: s.status, command: status },
        ...(d.file ? [{ label: d.file, icon: 'file', description: 'transferring' }] : []),
        ...outs.map(o => {
          const od = describe(o);
          od.text = od.text.replace(/^uploading/, 'downloading'); // beta is this Mac here, not the box
          const err = o.lastError || (o.conflicts?.length ? `${o.conflicts.length} conflicts (this Mac's copy kept)` : '');
          return {
            label: `↓ ${String(o.name).replace(`${box.session}-out-`, '')}: ${err || od.text}`,
            icon: err ? 'warning' : 'cloud-download',
            description: 'box → Mac only',
            command: status,
          };
        }),
        ...placeRows(box),
        ...(conflicts ? [{ label: `${conflicts} conflicts`, icon: 'warning', description: 'your Mac wins', command: status }] : []),
        ...(s.lastError ? [{ label: s.lastError, icon: 'error', command: status }] : []),
      ]);
    } catch (e) {
      bar.text = '$(error) rm-pg: sync down';
      bar.tooltip = errMsg(e);
      bar.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
      setRows([{ label: 'sync down', icon: 'error', description: errMsg(e) }, ...placeRows(box)]);
    }
    bar.show();
  };
  tick();
  timer = setInterval(tick, 2000);
  startStats(box);
}

function stopPolling() {
  if (timer) clearInterval(timer);
  timer = undefined;
  if (statsTimer) clearInterval(statsTimer);
  statsTimer = undefined;
  lastCpu = undefined;
}

// ---- Compute section: one ssh call per poll. Container numbers come from cgroups (v1 or v2):
// /proc/stat and /proc/meminfo on a Vast box describe the whole shared host, not this instance.
const PROBE = [
  'echo T $(date +%s%N)',
  "nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,power.draw,power.limit,temperature.gpu,clocks.sm,clocks.max.sm --format=csv,noheader,nounits | sed 's/^/G /'",
  "nvidia-smi --query-compute-apps=pid,used_memory --format=csv,noheader,nounits | sed 's/^/P /'",
  "echo C $(cat /sys/fs/cgroup/cpuacct/cpuacct.usage 2>/dev/null || awk '/^usage_usec/{printf \"%d\", $2*1000}' /sys/fs/cgroup/cpu.stat)",
  'echo Q $(cat /sys/fs/cgroup/cpu/cpu.cfs_quota_us /sys/fs/cgroup/cpu/cpu.cfs_period_us 2>/dev/null || cat /sys/fs/cgroup/cpu.max) $(nproc)',
  "echo M $(cat /sys/fs/cgroup/memory/memory.usage_in_bytes /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null || cat /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory.max) $(awk '/^(total_)?inactive_file /{print $2; exit}' /sys/fs/cgroup/memory/memory.stat /sys/fs/cgroup/memory.stat 2>/dev/null)",
  "ps -eo pid=,etimes=,pcpu=,args= --sort=-pcpu | head -60 | sed 's/^/J /'",
].join('; ');

let statsTimer: NodeJS.Timeout | undefined;
let lastCpu: { t: number; ns: number } | undefined;

const gb = (mib: number) => `${(mib / 1024).toFixed(1)}`;
const num = (s: string | undefined) => (s === undefined || /N\/A|\[/.test(s) ? NaN : Number(s));
const fmtNum = (n: number, d = 0) => (Number.isFinite(n) ? n.toFixed(d) : '?');
const elapsed = (sec: number) =>
  sec >= 3600 ? `${Math.floor(sec / 3600)}h${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}m` : `${Math.floor(sec / 60)}m${String(sec % 60).padStart(2, '0')}s`;

// Training / inference is a guess from the command line; the full command is always shown next to it.
function jobKind(args: string): { kind: string; icon: string } {
  if (/train/i.test(args)) return { kind: 'training', icon: 'flame' };
  if (/infer|render|variants|flowpaste|vdrive|predict|eval|sample|serve|generate/i.test(args)) return { kind: 'inference', icon: 'play' };
  return { kind: 'job', icon: 'gear' };
}

function computeRows(text: string): Row[] {
  const lines = text.split('\n');
  const get = (k: string) => lines.filter(l => l.startsWith(`${k} `)).map(l => l.slice(k.length + 1).trim());
  const out: Row[] = [];

  for (const g of get('G').map(l => l.split(',').map(s => s.trim()))) {
    const [idx, name, util, used, total, pw, pwMax, temp, clk, clkMax] = g;
    out.push({
      label: `GPU${idx} ${fmtNum(num(util))}%`,
      description: `VRAM ${gb(num(used))}/${gb(num(total))} GB · ${fmtNum(num(pw))}/${fmtNum(num(pwMax))} W · ${fmtNum(num(temp))}°C · SM ${fmtNum(num(clk) / 1000, 2)}/${fmtNum(num(clkMax) / 1000, 2)} GHz`,
      icon: 'circuit-board',
      tooltip: `${name}\nutilization = share of time a kernel ran (not FLOPs)`,
    });
  }

  const t = Number(get('T')[0]);
  const ns = Number(get('C')[0]);
  const [q, p, n] = (get('Q')[0] ?? '').split(/\s+/);
  const cores = Number(q) > 0 && Number(p) > 0 ? Number(q) / Number(p) : Number(n);
  const cpu = lastCpu && Number.isFinite(ns) && t > lastCpu.t ? ((ns - lastCpu.ns) / (t - lastCpu.t) / cores) * 100 : NaN;
  if (Number.isFinite(ns) && Number.isFinite(t)) lastCpu = { t, ns };
  out.push({ label: `CPU ${fmtNum(cpu)}%`, description: `of ${fmtNum(cores, 1)} cores (container quota)`, icon: 'server-process' });

  const [usage, limit, inactive] = (get('M')[0] ?? '').split(/\s+/).map(Number);
  const used = (usage - (inactive || 0)) / 1e9;
  out.push({
    label: `RAM ${fmtNum(used, 1)} GB`,
    description: Number.isFinite(limit) && limit < 1e15 ? `of ${fmtNum(limit / 1e9, 0)} GB (container limit)` : 'container (no limit)',
    icon: 'database',
  });

  out.push({
    label: 'TFLOPS: not measurable here',
    description: 'needs DCGM profiling counters',
    icon: 'info',
    tooltip: 'Achieved FLOPs need NVIDIA DCGM (or Nsight) profiling counters, which this box does not expose.\nGPU utilization is the share of time a kernel ran, not throughput, so it is not converted into TFLOPS.',
  });

  // Jobs: processes holding GPU memory (the reliable signal); same-command processes (e.g. DDP ranks) folded together.
  const gpuMem = new Map(get('P').map(l => l.split(',').map(s => s.trim())).map(([pid, mib]) => [pid, Number(mib)]));
  const seen = new Map<string, Row & { n: number }>();
  for (const l of get('J')) {
    const m = l.match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(.*)$/);
    if (!m) continue;
    const [, pid, secs, , args] = m;
    if (!gpuMem.has(pid)) continue;
    const prev = seen.get(args);
    if (prev) { prev.n++; continue; }
    const { kind, icon } = jobKind(args);
    const short = args.replace(/\S*\/(?=[^/\s]+)/g, '');
    seen.set(args, {
      n: 0,
      label: `${kind} · ${elapsed(Number(secs))}`,
      description: `${gb(gpuMem.get(pid)!)} GB VRAM · ${short}`,
      icon,
      tooltip: `pid ${pid}\n${args}\n(kind guessed from the command line)`,
    });
    gpuMem.delete(pid);
  }
  const jobs: Row[] = [...seen.values()].map(({ n, ...r }) => (n ? { ...r, label: `${r.label} (×${n + 1})` } : r));
  for (const [pid, mib] of gpuMem) jobs.push({ label: `GPU process ${pid}`, description: `${gb(mib)} GB VRAM · not visible from this container's ps`, icon: 'question' });
  out.push(
    jobs.length
      ? { label: `Jobs (${jobs.length})`, icon: 'pulse', id: 'rmpg.jobs', children: jobs }
      : { label: 'No training or inference running', icon: 'circle-slash' },
  );
  return out;
}

function startStats(box: Box) {
  if (statsTimer) clearInterval(statsTimer);
  lastCpu = undefined;
  // ControlMaster: one reused ssh connection; Vast's proxy takes seconds per new handshake.
  const ssh = [
    ...sshOpts(box), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10',
    '-o', 'ControlMaster=auto', '-o', `ControlPath=${path.join(os.homedir(), '.ssh', 'rmpg-%C')}`, '-o', 'ControlPersist=120',
    dest(box), PROBE,
  ];
  let busy = false;
  const tick = async () => {
    if (busy || !view?.visible) return; // only while the sidebar is open; never overlap slow polls
    busy = true;
    try {
      computeRow = { label: 'Compute', icon: 'dashboard', id: 'rmpg.compute', description: new Date().toLocaleTimeString(), children: computeRows(await run('ssh', ssh, true)) };
    } catch (e) {
      computeRow = { label: 'Compute stats unavailable', icon: 'error', id: 'rmpg.compute', description: errMsg(e), tooltip: errMsg(e) };
    } finally {
      busy = false;
    }
    if (syncRows.length) render();
  };
  tick();
  statsTimer = setInterval(tick, 5000);
}
