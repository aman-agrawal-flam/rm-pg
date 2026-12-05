import * as vscode from 'vscode';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

// One folder can sync with several machines. Each connection keeps two files in <folder>/.rmpg/:
// <machine>.env (settings, sourced by cli/rmpg) and, when it follows a checkout, <machine>.heads
// (the git HEADs it syncs; read by the Mutagen fork's rmpg-gate, pkg/synchronization/rmpg_gate.go).
const RMPG_DIR = '.rmpg';
const LEGACY_ENV = '.rmpg.env'; // one-connection layout from before multi-machine; still read
// Never synced: venvs/binaries differ by OS; .claude keeps Claude state on this machine; the rest are secrets.
const DEFAULT_IGNORES = [
  '.venv', 'venv', 'node_modules', '__pycache__', '.claude', RMPG_DIR, LEGACY_ENV,
  '.env*', '*.pem', '*.key', '*env.sh', 'id_rsa*', 'id_ed25519*', 'rclone*.conf',
];
// Names that look like credentials; Connect lists them so nothing leaks unnoticed.
const SECRET_RE = /^\.env|env\.sh$|\.(pem|key|p12|pfx)$|^id_(rsa|ed25519|ecdsa)|^rclone.*\.conf$|^(credentials|secrets?|tokens?)(\.|$)/i;
// Connection name: `rmpg @name`, outputs/<name>/, part of the Mutagen session name (must start with a letter).
const NAME_RE = /^[A-Za-z][A-Za-z0-9-]{0,39}$/;

// branch = syncs only while the folder's git checkout is the recorded one; any = always;
// demand = paused, syncs on `rmpg sync/run/bg` or Sync Now.
type Follow = 'branch' | 'any' | 'demand';
// two-way = this Mac wins conflicts; push = Mac -> box only (one-way-safe: box-made files are kept, never sent back).
type Direction = 'two-way' | 'push';

interface Box {
  user: string;
  host: string;
  port: string;
  forwards: string[];
  local: string; // folder on this Mac, picked on Connect (any folder, not tied to the workspace)
  dir: string;
  session: string;
  machine: string;
  follow: Follow;
  direction: Direction;
  outputsPerMachine: boolean; // rmpg.outputs land in <output>/<machine>/ instead of <output>/
  envFile: string;
}

let out: vscode.OutputChannel;
let bar: vscode.StatusBarItem;
let timer: NodeJS.Timeout | undefined;
let extDir: string;
let global: vscode.Memento;

class Cancelled extends Error {}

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
let connectedKeys = new Set<string>();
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
// An unsaved machine gets saved under the connection name it was given.
async function remember(b: Box) {
  const key = machineKey(b);
  const old = machines().find(m => machineKey(m) === key);
  const name = old?.name ?? (machines().some(m => m.name === b.machine) ? undefined : b.machine);
  await setMachines([
    { user: b.user, host: b.host, port: b.port, forwards: b.forwards, name, local: b.local, last: Date.now() },
    ...machines().filter(m => machineKey(m) !== key),
  ]);
}
function setConnected(keys: string[]) {
  const next = new Set(keys);
  if ([...next].sort().join() === [...connectedKeys].sort().join()) return;
  connectedKeys = next;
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
    const on = connectedKeys.has(key);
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

// Sidebar: one section per connection, rebuilt on every poll; empty list shows the welcome/Connect view.
interface Row {
  label: string;
  description?: string;
  icon: string;
  tooltip?: string;
  command?: vscode.Command;
  id?: string; // stable id keeps a section's expanded/collapsed state across refreshes
  context?: string; // contextValue: inline buttons (package.json view/item/context)
  session?: string; // connection rows: the Mutagen session, passed to per-connection commands
  children?: Row[];
}
interface Conn {
  box: Box;
  header: Row;
  rows: Row[];
  icon: string;
  text: string; // full state, e.g. "in sync", "waiting: JAX2 on b, follows a"
  short: string; // status-bar form
  bad: boolean;
}
let view: vscode.TreeView<Row>;
let rows: Row[] = [];
let conns: Conn[] = [];
let problems: Row[] = []; // sessions without settings, Mutagen down
const rowsChanged = new vscode.EventEmitter<void>();
const tree: vscode.TreeDataProvider<Row> = {
  onDidChangeTreeData: rowsChanged.event,
  getChildren: r => (r ? r.children ?? [] : rows),
  getTreeItem: r =>
    Object.assign(
      new vscode.TreeItem(r.label, r.children ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None),
      {
        id: r.id, description: r.description, iconPath: new vscode.ThemeIcon(r.icon), tooltip: r.tooltip ?? r.description,
        command: r.command, contextValue: r.context,
      },
    ),
};

function render() {
  rows = [
    ...problems,
    ...conns.map(c => {
      const st = stats.get(statKey(c.box));
      return { ...c.header, children: [...c.rows, ...(st?.row ? [st.row] : [])] };
    }),
  ];
  rowsChanged.fire();
  vscode.commands.executeCommand('setContext', 'rmpg.connected', conns.length > 0);
}

// Folder + remote rows of one connection.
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
    command: { command: 'rmpg.terminal', title: 'Open Terminal', arguments: [{ session: box.session }] },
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
  global = ctx.globalState;
  view = vscode.window.createTreeView('rmpg.view', { treeDataProvider: tree });
  view.onDidChangeVisibility(e => e.visible && tick());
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
    // Per-connection commands: inline buttons pass the row ({session}); title bar / palette ask when there are several.
    command('rmpg.terminal', async (r?: Row) => openTerminal((await pickConn(r)).box)),
    command('rmpg.status', async (r?: Row) => showStatus((await pickConn(r)).box)),
    command('rmpg.disconnect', async (r?: Row) => disconnect((await pickConn(r)).box)),
    command('rmpg.syncNow', async (r?: Row) => syncNow((await pickConn(r)).box)),
    command('rmpg.follow', async (r?: Row) => followCurrent((await pickConn(r)).box)),
  );
  startPolling();
}

export function deactivate() {
  stopPolling();
}

// Every failure gets a popup + the full log; nothing fails silently.
function command(id: string, fn: (...args: any[]) => Promise<unknown>) {
  return vscode.commands.registerCommand(id, (...args: any[]) => fn(...args).catch(e => e instanceof Cancelled || fail(e)));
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

// ---- Connection files

const envPath = (local: string, machine: string) => path.join(local, RMPG_DIR, `${machine}.env`);
const headsPath = (b: Box) => path.join(b.local, RMPG_DIR, `${b.machine}.heads`);
// Name of a legacy connection (no RMPG_MACHINE); cli/rmpg derives the same.
const legacyName = (host: string, port: string) => `${host.replace(/[^A-Za-z0-9]/g, '-')}-${port}`;

function envFiles(local: string): string[] {
  const d = path.join(local, RMPG_DIR);
  const files = fs.existsSync(d) ? fs.readdirSync(d).filter(f => f.endsWith('.env')).map(f => path.join(d, f)) : [];
  return fs.existsSync(path.join(local, LEGACY_ENV)) ? [...files, path.join(local, LEGACY_ENV)] : files;
}

function loadBox(local: string, file: string): Box {
  const v: Record<string, string> = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^(\w+)='(.*)'$/);
    if (m) v[m[1]] = m[2].replace(/'\\''/g, "'");
  }
  for (const k of ['RMPG_USER', 'RMPG_HOST', 'RMPG_PORT', 'RMPG_DIR', 'RMPG_SESSION']) {
    if (!v[k]) throw new Error(`${file} is missing ${k}; run "rm-pg: Connect" again`);
  }
  const follow = (v.RMPG_FOLLOW || 'any') as Follow;
  const direction = (v.RMPG_DIRECTION || 'two-way') as Direction;
  if (!['branch', 'any', 'demand'].includes(follow)) throw new Error(`${file}: bad RMPG_FOLLOW ${follow}`);
  if (!['two-way', 'push'].includes(direction)) throw new Error(`${file}: bad RMPG_DIRECTION ${direction}`);
  return {
    user: v.RMPG_USER,
    host: v.RMPG_HOST,
    port: v.RMPG_PORT,
    local,
    dir: v.RMPG_DIR,
    session: v.RMPG_SESSION,
    forwards: v.RMPG_FORWARDS ? v.RMPG_FORWARDS.split(' ') : [],
    machine: v.RMPG_MACHINE || legacyName(v.RMPG_HOST, v.RMPG_PORT),
    follow,
    direction,
    outputsPerMachine: v.RMPG_OUTPUTS === 'machine',
    envFile: file,
  };
}

// The connections stored in a folder; unreadable files are reported, not skipped silently.
function folderBoxes(local: string): { boxes: Box[]; errors: string[] } {
  const boxes: Box[] = [];
  const errors: string[] = [];
  for (const f of envFiles(local)) {
    try {
      boxes.push(loadBox(local, f));
    } catch (e) {
      errors.push(errMsg(e));
    }
  }
  return { boxes, errors };
}

// Shell-sourceable so cli/rmpg can read the same file.
function saveBox(b: Box) {
  const d = path.join(b.local, RMPG_DIR);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, '.gitignore'), '*\n'); // keeps .rmpg/ out of the project's git
  const lines = [
    ['RMPG_USER', b.user],
    ['RMPG_HOST', b.host],
    ['RMPG_PORT', b.port],
    ['RMPG_DIR', b.dir],
    ['RMPG_SESSION', b.session],
    ['RMPG_FORWARDS', b.forwards.join(' ')],
    ['RMPG_MACHINE', b.machine],
    ['RMPG_FOLLOW', b.follow],
    ['RMPG_DIRECTION', b.direction],
    ['RMPG_OUTPUTS', b.outputsPerMachine ? 'machine' : 'shared'],
  ].map(([k, v]) => `${k}=${q(v)}`);
  fs.writeFileSync(b.envFile, lines.join('\n') + '\n');
}

// ---- Git checkout that a "branch" connection follows (same rules as the fork's rmpg_gate.go)

function gitDir(repo: string): string | undefined {
  const dot = path.join(repo, '.git');
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dot);
  } catch {
    return undefined;
  }
  if (st.isDirectory()) return dot;
  const m = fs.readFileSync(dot, 'utf8').trim().match(/^gitdir: (.+)$/);
  if (!m) throw new Error(`${dot}: not a gitdir file`);
  return path.resolve(repo, m[1]);
}
const readHead = (g: string) => fs.readFileSync(path.join(g, 'HEAD'), 'utf8').trim();
const headName = (h: string) => (h.startsWith('ref: refs/heads/') ? h.slice('ref: refs/heads/'.length) : `detached ${h.slice(0, 12)}`);
interface Head { rel: string; head: string }
const repoName = (local: string, rel: string) => (rel === '.' ? path.basename(local) : rel);
const headsText = (local: string, hs: Head[]) => hs.map(h => `${repoName(local, h.rel)}@${headName(h.head)}`).join(', ');

// The folder's repo and its initialized submodules (recursive); [] when the folder is not a git repo.
async function currentHeads(local: string): Promise<Head[]> {
  if (!gitDir(local)) return [];
  const subs = (await run('git', ['-C', local, 'submodule', 'status', '--recursive'], true))
    .split('\n')
    .map(l => l.trim().split(/\s+/)[1])
    .filter(Boolean);
  return ['.', ...subs].flatMap(rel => {
    const g = gitDir(path.join(local, rel));
    return g ? [{ rel, head: readHead(g) }] : [];
  });
}

const writeHeads = (b: Box, hs: Head[]) => fs.writeFileSync(headsPath(b), hs.map(h => `${h.rel}\t${h.head}`).join('\n') + '\n');

function readHeads(b: Box): Head[] {
  return fs.readFileSync(headsPath(b), 'utf8').trim().split('\n').map(l => {
    const [rel, head] = l.split('\t');
    return { rel, head };
  });
}

// Why a "branch" connection is held back right now, or undefined when it may sync.
function gateReason(b: Box): string | undefined {
  if (b.follow !== 'branch') return undefined;
  let want: Head[];
  try {
    want = readHeads(b);
  } catch (e) {
    return `${RMPG_DIR}/${b.machine}.heads unreadable (${errMsg(e)}); reconnect`;
  }
  const diffs: string[] = [];
  for (const { rel, head } of want) {
    const g = gitDir(path.join(b.local, rel));
    if (!g) {
      diffs.push(`${rel}: not a git repo`);
      continue;
    }
    if (['index.lock', 'HEAD.lock'].some(l => fs.existsSync(path.join(g, l)))) return `git operation in progress in ${repoName(b.local, rel)}`;
    const got = readHead(g);
    if (got !== head) diffs.push(`${repoName(b.local, rel)} on ${headName(got)}, follows ${headName(head)}`);
  }
  return diffs.length ? diffs.join(' · ') : undefined;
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
// one-way-safe session; the main session ignores them. In two-way-resolved this Mac wins conflicts, so
// a copy taken while the box was still writing (a half-written mp4) could overwrite the finished file there.
function outputs(): string[] {
  return cfg().get<string[]>('outputs', []).map(o => o.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean).map(o => {
    if (o.split('/').includes('..')) throw new Error(`rmpg.outputs: "${o}" leaves the synced folder`);
    return o;
  });
}
const outLabel = (box: Box) => `rmpg-out=${box.session}`;
const outName = (box: Box, o: string) => `${box.session}-out-${o.replace(/[^A-Za-z0-9-]/g, '-')}`;
// Where an output folder lands on this Mac.
const outLocal = (box: Box, o: string) => (box.outputsPerMachine ? path.join(box.local, o, box.machine) : path.join(box.local, o));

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

async function pickConn(r?: Row): Promise<Conn> {
  if (r?.session) {
    const c = conns.find(c => c.box.session === r.session);
    if (!c) throw new Error(`connection ${r.session} is gone`);
    return c;
  }
  if (!conns.length) throw new Error('not connected; run "rm-pg: Connect"');
  if (conns.length === 1) return conns[0];
  const pick = await vscode.window.showQuickPick(
    conns.map(c => ({ label: `@${c.box.machine}`, description: `${c.box.host}:${c.box.port} · ${c.text}`, detail: c.box.local, c })),
    { title: 'rm-pg: which connection?', ignoreFocusOut: true },
  );
  if (!pick) throw new Cancelled();
  return pick.c;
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
async function pickSsh(): Promise<string | undefined> {
  const ms = machines();
  type Item = vscode.QuickPickItem & { m?: Machine };
  const items: Item[] = [
    ...ms.map(m => ({
      label: `$(${m.name ? 'star-full' : 'history'}) ${m.name ?? machineKey(m)}`,
      description: [m.name ? machineKey(m) : '', connectedKeys.has(machineKey(m)) ? 'connected' : ago(m.last)].filter(Boolean).join(' · '),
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
    ignoreFocusOut: true,
  });
}

// Connection name: kept on reconnect, else the machine's saved name, else asked.
async function pickName(ssh: Pick<Box, 'user' | 'host' | 'port'>, same: Box | undefined, others: Box[]): Promise<string | undefined> {
  const taken = (n: string) => others.some(b => b.machine === n);
  const check = (n: string) =>
    !NAME_RE.test(n) ? 'letters, digits and "-", starting with a letter (max 40)'
      : taken(n) ? `@${n} is already connected to this folder (another machine)` : undefined;
  const saved = machines().find(m => machineKey(m) === machineKey(ssh))?.name?.trim().replace(/[^A-Za-z0-9-]+/g, '-');
  for (const n of [same?.machine, saved]) if (n && !check(n)) return n;
  return vscode.window.showInputBox({
    title: 'rm-pg: name this machine',
    prompt: `Used as rmpg @name and outputs/<name>/ (${machineKey(ssh)}); saved in the Machines view`,
    value: saved ?? '',
    validateInput: v => check(v.trim()),
    ignoreFocusOut: true,
  }).then(v => v?.trim());
}

// Asked on every Connect.
async function pickSettings(dir: string, name: string, heads: Head[], outs: string[]) {
  type P<T> = vscode.QuickPickItem & { v: T };
  const ask = async <T>(title: string, items: P<T>[]): Promise<T> => {
    const p = await vscode.window.showQuickPick(items, { title: `rm-pg @${name}: ${title}`, ignoreFocusOut: true });
    if (!p) throw new Cancelled();
    return p.v;
  };
  const follow = await ask<Follow>('which code does it get?', [
    ...(heads.length
      ? [{
          label: 'Follow the current checkout', v: 'branch' as Follow,
          description: headsText(dir, heads),
          detail: 'Syncs only while this folder is on exactly these branches/commits; paused while you are on another.',
        }]
      : []),
    { label: 'Any branch', v: 'any', detail: 'Always syncs whatever this folder holds (one machine per folder before).' },
    { label: 'On demand', v: 'demand', detail: 'Paused; syncs only on rmpg sync/run/bg or Sync Now.' },
  ]);
  const direction = await ask<Direction>('sync direction', [
    { label: 'Two-way', v: 'two-way', detail: 'Edits on either side sync; this Mac wins conflicts. Box-made files reach the Mac (and from there other two-way machines).' },
    { label: 'Mac → box only', v: 'push', detail: 'Box-made files in the code folder stay on the box; results come back only through rmpg.outputs.' },
  ]);
  const outputsPerMachine = outs.length
    ? await ask<boolean>('where do outputs land on this Mac?', [
        { label: 'Per machine', v: true, description: outs.map(o => `${o}/${name}/`).join(', ') },
        { label: 'Shared', v: false, description: outs.map(o => `${o}/`).join(', '), detail: 'Files from several machines with the same name collide.' },
      ])
    : true;
  return { follow, direction, outputsPerMachine };
}

const settingsText = (b: Box) =>
  [
    b.follow === 'branch' ? 'follows checkout' : b.follow === 'any' ? 'any branch' : 'on demand',
    b.direction === 'push' ? 'Mac → box' : 'two-way',
  ].join(' · ');

async function connect(machine?: Machine) {
  const picked = await vscode.window.showOpenDialog({
    canSelectFolders: true,
    canSelectFiles: false,
    canSelectMany: false,
    defaultUri: machine?.local
      ? vscode.Uri.file(machine.local)
      : conns[0] ? vscode.Uri.file(conns[0].box.local) : vscode.workspace.workspaceFolders?.[0]?.uri,
    openLabel: 'Sync this folder',
    title: 'rm-pg: folder to sync with the remote',
  });
  if (!picked?.length) return;
  const dir = picked[0].fsPath;
  const input = machine ? sshCmd(machine) : await pickSsh();
  if (!input) return;
  const ssh = parseSsh(input);
  const { boxes: existing, errors } = folderBoxes(dir);
  if (errors.length) throw new Error(`unreadable connection files in ${dir}: ${errors.join('; ')}`);
  // Connecting the same machine to the same folder again replaces that connection.
  const same = existing.find(b => machineKey(b) === machineKey(ssh));
  const others = existing.filter(b => b !== same);
  const name = await pickName(ssh, same, others);
  if (!name) return;
  const heads = await currentHeads(dir);
  const outs = outputs();
  const settings = await pickSettings(dir, name, heads, outs);
  const folder = path.basename(dir).replace(/[^A-Za-z0-9-]/g, '-');
  const box: Box = {
    ...ssh,
    local: dir,
    dir: `${cfg().get<string>('remoteRoot', '/workspace')}/${folder}`,
    session: `rmpg-${folder}-${name}`,
    machine: name,
    ...settings,
    envFile: envPath(dir, name),
  };

  // Last look before anything leaves this machine.
  const ignores = [
    ...DEFAULT_IGNORES, ...gitignore(dir), ...cfg().get<string[]>('extraIgnores', []),
    ...outs.map(o => `/${o}`), // their own one-way sessions
  ];
  const sv = survey(dir, matcher(ignores));
  const detail = [
    `${dir}\n→ @${name} ${box.host}:${box.dir}`,
    `${settingsText(box)}${box.follow === 'branch' ? `: ${headsText(dir, heads)}` : ''}`,
    outs.length ? `Outputs (box → this Mac only): ${outs.map(o => path.relative(dir, outLocal(box, o)) + '/').join(', ')}` : '',
    others.length ? `Also connected to this folder: ${others.map(b => `@${b.machine} (${settingsText(b)})`).join(', ')}` : '',
    same ? `Replaces the existing connection to this machine (@${same.machine}).` : '',
    `≈ ${sv.files} files, ${size(sv.bytes)}`,
    sv.kept.length ? `Kept local (secret-looking): ${list(sv.kept)}` : '',
    sv.leaking.length
      ? `⚠️ WILL UPLOAD secret-looking files: ${list(sv.leaking)}\nAdd them to .gitignore or rmpg.extraIgnores to keep them local.`
      : '',
  ].filter(Boolean).join('\n\n');
  const ok = sv.leaking.length ? 'Upload anyway' : 'Sync';
  if ((await vscode.window.showWarningMessage(`rm-pg: start sync with @${name}?`, { modal: true, detail }, ok)) !== ok) return;

  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `rm-pg @${name}` },
    async p => {
      p.report({ message: 'checking ssh…' });
      await run('ssh', [
        ...sshOpts(box), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', dest(box),
        `mkdir -p ${[box.dir, ...outs.map(o => `${box.dir}/${o}`)].map(q).join(' ')} && { command -v tmux >/dev/null || { echo 'tmux missing on remote: apt-get install -y tmux' >&2; exit 3; }; }`,
      ]);

      p.report({ message: 'creating sync session (first run installs the Mutagen agent on the remote)…' });
      if (same) {
        await run(mutagen(), ['sync', 'terminate', same.session])
          .catch(e => out.appendLine(`old session ${same.session} already gone: ${errMsg(e)}`));
        await terminateOutputs(same);
        fs.rmSync(same.envFile, { force: true });
        fs.rmSync(headsPath(same), { force: true });
      }
      // Fails when no previous session exists, which is the normal case.
      await run(mutagen(), ['sync', 'terminate', box.session]).catch(() => undefined);
      await terminateOutputs(box);
      saveBox(box);
      // The gate reads the heads file from the first cycle on. Start with one that can never match: the first
      // cycle must report it as waiting, which proves the running daemon has the fork's gate.
      if (box.follow === 'branch') writeHeads(box, [{ rel: '.', head: 'ref: refs/heads/rmpg-gate-probe' }]);
      await run(mutagen(), [
        'sync', 'create',
        '--name', box.session,
        ...(box.follow === 'branch' ? ['--label', `rmpg-gate=${box.machine}`] : []),
        '--mode', box.direction === 'push' ? 'one-way-safe' : 'two-way-resolved',
        '--ignore-vcs',
        ...ignores.map(i => `--ignore=${i}`),
        dir,
        `${box.user}@${box.host}:${box.port}:${box.dir}`,
      ]);
      if (box.follow === 'branch') {
        p.report({ message: 'checking the branch gate…' });
        await proveGate(box);
        writeHeads(box, heads);
      }
      // Outputs: alpha = the box, beta = this Mac. one-way-safe never sends anything to the box and never
      // deletes or overwrites a file changed on this Mac (that shows as a conflict instead).
      for (const o of outs) {
        fs.mkdirSync(outLocal(box, o), { recursive: true });
        await run(mutagen(), [
          'sync', 'create',
          '--name', outName(box, o),
          '--label', outLabel(box),
          '--mode', 'one-way-safe',
          '--ignore-vcs',
          '--ignore=.DS_Store',
          `${box.user}@${box.host}:${box.port}:${box.dir}/${o}`,
          outLocal(box, o),
        ]);
      }
      await remember(box);
      // The session exists from here on: show it even if the initial sync below fails.
      tick();

      await flushWithProgress(p, box.session, 'initial sync');
      await flushOutputs(box);
      if (box.follow === 'demand') await run(mutagen(), ['sync', 'pause', box.session]);
    },
  );

  openTerminal(box);
  vscode.window.showInformationMessage(`rm-pg: ${dir} ⇄ @${name} ${box.host}:${box.dir} (${settingsText(box)})`);
}

// A daemon without the fork's gate would ignore the rmpg-gate label and sync every branch: refuse that.
async function proveGate(box: Box) {
  const until = Date.now() + 20000;
  while (Date.now() < until) {
    if (String((await snapshot(box.session)).lastError ?? '').includes('rmpg-gate-probe')) return;
    await new Promise(r => setTimeout(r, 500));
  }
  await run(mutagen(), ['sync', 'terminate', box.session]).catch(() => undefined);
  fs.rmSync(box.envFile, { force: true });
  fs.rmSync(headsPath(box), { force: true });
  throw new Error(
    'the running Mutagen daemon has no rmpg branch gate, so "Follow the current checkout" would sync every branch. ' +
    `Rebuild the fork (cd ${path.join(extDir, 'third-party', 'mutagen')} && go run scripts/build.go), ` +
    `restart its daemon (${mutagen()} daemon stop), then Connect again. Nothing was synced.`,
  );
}

function openTerminal(box: Box) {
  vscode.window
    .createTerminal({
      name: `rm-pg @${box.machine}`,
      shellPath: 'ssh',
      shellArgs: [
        '-t', ...sshOpts(box), ...box.forwards.flatMap(f => ['-L', f]), dest(box),
        `tmux new -A -s ${box.session} -c ${q(box.dir)}`,
      ],
    })
    .show();
}

async function showStatus(box: Box) {
  out.appendLine(await run(mutagen(), ['sync', 'list', '--long', box.session]));
  if ((await outSessions(box)).length) {
    out.appendLine(await run(mutagen(), ['sync', 'list', '--long', '--label-selector', outLabel(box)]));
  }
  out.show();
}

// Code + outputs now; an on-demand connection is paused again afterwards.
async function syncNow(box: Box) {
  const gate = gateReason(box);
  if (gate) throw new Error(`@${box.machine} is waiting (${gate}); switch back or use Follow Current Checkout`);
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `rm-pg @${box.machine}` }, async p => {
    if (box.follow === 'demand') await run(mutagen(), ['sync', 'resume', box.session]);
    try {
      await flushWithProgress(p, box.session, 'sync');
      p.report({ message: 'sync: outputs…' });
      await flushOutputs(box);
    } finally {
      if (box.follow === 'demand') await run(mutagen(), ['sync', 'pause', box.session]);
    }
  });
  tick();
}

// Point a "branch" connection at what the folder has checked out now; its files then sync to the box.
async function followCurrent(box: Box) {
  if (box.follow !== 'branch') throw new Error(`@${box.machine} does not follow a checkout (${settingsText(box)})`);
  const now = await currentHeads(box.local);
  if (!now.length) throw new Error(`${box.local} is no longer a git repo`);
  const go = await vscode.window.showWarningMessage(
    `rm-pg: @${box.machine} follows ${headsText(box.local, now)} from now on?`,
    { modal: true, detail: `Was: ${headsText(box.local, readHeads(box))}\nThis folder's current files then sync to ${box.host}:${box.dir}.` },
    'Follow',
  );
  if (go !== 'Follow') return;
  writeHeads(box, now);
  tick();
}

async function disconnect(box: Box) {
  const gate = gateReason(box);
  let flushCode = true;
  if (gate) {
    const go = await vscode.window.showWarningMessage(
      `rm-pg: @${box.machine} is waiting (${gate}). Disconnect without a final code sync?`,
      { modal: true, detail: 'Box-side changes in the code folder since the last sync will NOT reach this Mac. Outputs are still synced.' },
      'Disconnect',
    );
    if (go !== 'Disconnect') return;
    flushCode = false;
  }
  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `rm-pg @${box.machine}` },
      async p => {
        if (flushCode) {
          if (box.follow === 'demand') await run(mutagen(), ['sync', 'resume', box.session]);
          await flushWithProgress(p, box.session, 'final sync');
        }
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
  fs.rmSync(box.envFile, { force: true });
  fs.rmSync(headsPath(box), { force: true });
  tick();
  vscode.window.showInformationMessage(`rm-pg: @${box.machine} disconnected. Files on the box were left in place.`);
}

// One session from `mutagen sync list` JSON (field names: pkg/api/models/synchronization).
async function snapshot(session: string) {
  const [s] = JSON.parse(await run(mutagen(), ['sync', 'list', session, '--template', '{{json .}}'], true));
  if (!s) throw new Error(`mutagen has no session ${session}`);
  return s;
}

const size = (n = 0) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : `${(n / 1e6).toFixed(1)} MB`);

// Transfer speed from totalReceivedSize deltas over the last few seconds, per session (sidebar polls every 2 s,
// flush every 0.5 s). Counts reconstructed file bytes, so rsync-reused blocks count too; for new files it is
// ~wire speed (pre-compression).
const RATE_WINDOW_MS = 4000;
const rateSamples = new Map<string, { t: number; bytes: number; verb: string }[]>();
function rate(session: string, verb: string, bytes: number): number | undefined {
  const now = Date.now();
  let xs = rateSamples.get(session) ?? [];
  const last = xs[xs.length - 1];
  // New staging pass (other direction or counter restarted): start over.
  if (last && (last.verb !== verb || bytes < last.bytes || now - last.t > RATE_WINDOW_MS)) xs = [];
  xs.push({ t: now, bytes, verb });
  while (xs.length > 2 && now - xs[0].t > RATE_WINDOW_MS) xs.shift();
  rateSamples.set(session, xs);
  return now - xs[0].t >= 400 ? ((bytes - xs[0].bytes) * 1000) / (now - xs[0].t) : undefined;
}
const speed = (bps: number) => `${(bps / 1e6).toFixed(1)} MB/s (${((bps * 8) / 1e6).toFixed(0)} Mbps)`;

// Phase + progress in words. Mutagen only knows byte sizes per file, so % is by file count.
// staging-beta = files being received by the remote (upload); staging-alpha = by this Mac.
function describe(s: any): { text: string; file?: string; pct?: number } {
  const stage = (verb: string, p: any) => {
    if (!p?.expectedFiles) return { text: `${verb}…` };
    const r = rate(String(s.identifier), verb, p.totalReceivedSize ?? 0);
    const pct = Math.floor((100 * p.receivedFiles) / p.expectedFiles);
    return {
      text: `${verb} ${p.receivedFiles}/${p.expectedFiles} files (${pct}%) · ${size(p.totalReceivedSize)}${r === undefined ? '' : ` · ${speed(r)}`}`,
      file: p.path,
      pct,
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

// ---- Polling: one `mutagen sync list` for every connection on this Mac (any window, the CLI, older versions).

function startPolling() {
  stopPolling();
  tick();
  timer = setInterval(tick, 2000);
}

function stopPolling() {
  if (timer) clearInterval(timer);
  timer = undefined;
  for (const st of stats.values()) clearInterval(st.timer);
  stats.clear();
}

let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const raw = (await run(mutagen(), ['sync', 'list', '--template', '{{json .}}'], true)).trim();
    const all: any[] = (raw && JSON.parse(raw)) || [];
    const next: Conn[] = [];
    const probs: Row[] = [];
    for (const s of all) {
      if (!String(s.name ?? '').startsWith('rmpg-') || s.labels?.['rmpg-out']) continue;
      const local: string = s.alpha?.path ?? '';
      const { boxes, errors } = local ? folderBoxes(local) : { boxes: [], errors: ['session has no local alpha path'] };
      const box = boxes.find(b => b.session === s.name);
      if (!box) {
        probs.push({
          label: `${s.name}: no connection file`,
          icon: 'warning',
          description: local,
          tooltip: [`No ${RMPG_DIR}/*.env in ${local} names this session.`, ...errors, `Remove it: mutagen sync terminate ${s.name}`].join('\n'),
        });
        continue;
      }
      next.push(connRows(box, s, all.filter(o => o.labels?.['rmpg-out'] === s.name)));
    }
    conns = next;
    problems = probs;
  } catch (e) {
    conns = [];
    problems = [{ label: 'sync status unavailable', icon: 'error', description: errMsg(e), tooltip: errMsg(e) }];
  } finally {
    ticking = false;
  }
  setConnected(conns.map(c => machineKey(c.box)));
  syncStats();
  updateBar();
  render();
}

function connRows(box: Box, s: any, outs: any[]): Conn {
  const d = describe(s);
  let gate: string | undefined;
  try {
    gate = gateReason(box);
  } catch (e) {
    gate = `gate check failed: ${errMsg(e)}`;
  }
  const paused = Boolean(s.paused);
  const conflicts = s.conflicts?.length ?? 0;
  // The fork's gate reports through lastError ("waiting: …"); that shows as the waiting row instead.
  const lastError = s.lastError && !/(^|: )waiting: /.test(s.lastError) ? String(s.lastError) : '';
  const outBad = outs.some(o => o.lastError || o.conflicts?.length);
  const bad = Boolean(lastError) || conflicts > 0 || outBad;
  const icon = bad ? 'warning' : gate || paused ? 'debug-pause' : s.status === 'watching' ? 'check' : 'sync~spin';
  const text = gate ? `waiting: ${gate}` : paused ? 'paused' : d.text;
  const arg = { session: box.session };
  const status: vscode.Command = { command: 'rmpg.status', title: 'Show Sync Status', arguments: [arg] };
  let follows: Row[] = [];
  if (box.follow === 'branch') {
    try {
      follows = [{ label: `follows ${headsText(box.local, readHeads(box))}`, icon: 'git-branch', description: 'syncs only on this checkout' }];
    } catch {
      // gateReason already reports the unreadable heads file
    }
  }
  const rows: Row[] = [
    gate
      ? {
          label: text, icon: 'debug-pause', description: 'click: follow the current checkout',
          tooltip: `${gate}\nNothing syncs to @${box.machine} until this folder is back on what it follows.`,
          command: { command: 'rmpg.follow', title: 'Follow Current Checkout', arguments: [arg] },
        }
      : paused
        ? { label: box.follow === 'demand' ? 'paused: syncs on rmpg sync/run/bg or Sync Now' : 'paused', icon: 'debug-pause', command: status }
        : { label: d.text, icon, description: s.status, command: status },
    ...follows,
    ...(d.file && !gate && !paused ? [{ label: d.file, icon: 'file', description: 'transferring' }] : []),
    ...outs.map(o => {
      const od = describe(o);
      od.text = od.text.replace(/^uploading/, 'downloading'); // beta is this Mac here, not the box
      const err = o.lastError || (o.conflicts?.length ? `${o.conflicts.length} conflicts (this Mac's copy kept)` : '');
      return {
        label: `↓ ${String(o.name).replace(`${box.session}-out-`, '')}: ${err || od.text}`,
        icon: err ? 'warning' : 'cloud-download',
        description: `box → ${path.relative(box.local, o.beta?.path ?? '') || 'Mac'}`,
        command: status,
      };
    }),
    ...placeRows(box),
    ...(conflicts ? [{ label: `${conflicts} conflicts`, icon: 'warning', description: 'your Mac wins', command: status }] : []),
    ...(lastError ? [{ label: lastError, icon: 'error', command: status }] : []),
  ];
  return {
    box,
    rows,
    icon,
    text,
    bad,
    short: bad ? '⚠' : gate ? 'waiting' : paused ? 'paused' : s.status === 'watching' ? '✓' : d.pct !== undefined ? `${d.pct}%` : '…',
    header: {
      label: `@${box.machine}`,
      description: `${settingsText(box)} · ${text}`,
      icon,
      id: `rmpg.conn.${box.session}`,
      session: box.session,
      context: `conn.${box.follow}`,
      tooltip: [`${dest(box)}:${box.port} ⇄ ${box.dir}`, box.local, settingsText(box), text].join('\n'),
    },
  };
}

function updateBar() {
  if (!conns.length && !problems.length) {
    bar.hide();
    return;
  }
  const bad = problems.length > 0 || conns.some(c => c.bad);
  bar.text = conns.length === 1 && !problems.length
    ? `$(${conns[0].icon}) rm-pg @${conns[0].box.machine}: ${conns[0].text}`
    : `$(${bad ? 'warning' : 'remote'}) rm-pg: ${[...conns.map(c => `@${c.box.machine} ${c.short}`), ...problems.map(p => p.label)].join(' · ')}`;
  bar.tooltip = [...conns.map(c => `@${c.box.machine} ${dest(c.box)}:${c.box.port}: ${c.text}`), ...problems.map(p => `${p.label} ${p.description ?? ''}`)].join('\n');
  bar.backgroundColor = bad ? new vscode.ThemeColor('statusBarItem.errorBackground') : undefined;
  bar.show();
}

// ---- Compute section, per connection: one ssh call per poll. Container numbers come from cgroups (v1 or v2):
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

interface Stats {
  timer: NodeJS.Timeout;
  lastCpu?: { t: number; ns: number };
  row?: Row;
}
// Keyed by session + machine, so reconnecting a name to another host restarts its stats.
const stats = new Map<string, Stats>();
const statKey = (b: Box) => `${b.session}|${machineKey(b)}`;

function syncStats() {
  const live = new Set(conns.map(c => statKey(c.box)));
  for (const [k, st] of stats) {
    if (!live.has(k)) {
      clearInterval(st.timer);
      stats.delete(k);
    }
  }
  for (const c of conns) if (!stats.has(statKey(c.box))) startStats(c.box);
}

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

function computeRows(text: string, st: Stats, session: string): Row[] {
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
  const cpu = st.lastCpu && Number.isFinite(ns) && t > st.lastCpu.t ? ((ns - st.lastCpu.ns) / (t - st.lastCpu.t) / cores) * 100 : NaN;
  if (Number.isFinite(ns) && Number.isFinite(t)) st.lastCpu = { t, ns };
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
      ? { label: `Jobs (${jobs.length})`, icon: 'pulse', id: `rmpg.jobs.${session}`, children: jobs }
      : { label: 'No training or inference running', icon: 'circle-slash' },
  );
  return out;
}

function startStats(box: Box) {
  const key = statKey(box);
  const id = `rmpg.compute.${box.session}`;
  // ControlMaster: one reused ssh connection per box; Vast's proxy takes seconds per new handshake.
  const ssh = [
    ...sshOpts(box), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10',
    '-o', 'ControlMaster=auto', '-o', `ControlPath=${path.join(os.homedir(), '.ssh', 'rmpg-%C')}`, '-o', 'ControlPersist=120',
    dest(box), PROBE,
  ];
  let busy = false;
  const st: Stats = { timer: setInterval(() => poll(), 5000) };
  stats.set(key, st);
  const poll = async () => {
    if (busy || !view?.visible) return; // only while the sidebar is open; never overlap slow polls
    busy = true;
    try {
      st.row = { label: 'Compute', icon: 'dashboard', id, description: new Date().toLocaleTimeString(), children: computeRows(await run('ssh', ssh, true), st, box.session) };
    } catch (e) {
      st.row = { label: 'Compute stats unavailable', icon: 'error', id, description: errMsg(e), tooltip: errMsg(e) };
    } finally {
      busy = false;
    }
    if (stats.get(key) === st) render();
  };
  poll();
}
