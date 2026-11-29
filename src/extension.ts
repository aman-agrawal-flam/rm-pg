import * as vscode from 'vscode';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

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

// Sidebar: a flat list of rows rebuilt on every poll; empty list shows the welcome/Connect view.
interface Row {
  label: string;
  description?: string;
  icon: string;
  tooltip?: string;
  command?: vscode.Command;
}
let rows: Row[] = [];
const rowsChanged = new vscode.EventEmitter<void>();
const tree: vscode.TreeDataProvider<Row> = {
  onDidChangeTreeData: rowsChanged.event,
  getChildren: () => rows,
  getTreeItem: r =>
    Object.assign(new vscode.TreeItem(r.label), {
      description: r.description,
      iconPath: new vscode.ThemeIcon(r.icon),
      tooltip: r.tooltip ?? r.description,
      command: r.command,
    }),
};

function setRows(next: Row[]) {
  rows = next;
  rowsChanged.fire();
  vscode.commands.executeCommand('setContext', 'rmpg.connected', next.length > 0);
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
  const view = vscode.window.createTreeView('rmpg.view', { treeDataProvider: tree });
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
    { dispose: stopPolling },
    command('rmpg.connect', connect),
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
function command(id: string, fn: () => Promise<unknown>) {
  return vscode.commands.registerCommand(id, () => fn().catch(fail));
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

async function connect() {
  const prev = loadBox();
  const picked = await vscode.window.showOpenDialog({
    canSelectFolders: true,
    canSelectFiles: false,
    canSelectMany: false,
    defaultUri: prev ? vscode.Uri.file(prev.local) : vscode.workspace.workspaceFolders?.[0]?.uri,
    openLabel: 'Sync this folder',
    title: 'rm-pg: folder to sync with the remote',
  });
  if (!picked?.length) return;
  const dir = picked[0].fsPath;
  const input = await vscode.window.showInputBox({
    prompt: 'Paste the SSH command (e.g. from the Vast instance card)',
    placeHolder: 'ssh -p 41234 root@1.2.3.4 -L 8080:localhost:8080',
    value: prev && `ssh -p ${prev.port} ${dest(prev)}${prev.forwards.map(f => ` -L ${f}`).join('')}`,
    ignoreFocusOut: true,
  });
  if (!input) return;
  const name = path.basename(dir).replace(/[^A-Za-z0-9-]/g, '-');
  const box: Box = {
    ...parseSsh(input),
    local: dir,
    dir: `${cfg().get<string>('remoteRoot', '/workspace')}/${name}`,
    session: `rmpg-${name}`,
  };

  // Last look before anything leaves this machine.
  const ignores = [...DEFAULT_IGNORES, ...gitignore(dir), ...cfg().get<string[]>('extraIgnores', [])];
  const sv = survey(dir, matcher(ignores));
  const detail = [
    `${dir}\n→ ${box.host}:${box.dir}`,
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
        `mkdir -p ${q(box.dir)} && { command -v tmux >/dev/null || { echo 'tmux missing on remote: apt-get install -y tmux' >&2; exit 3; }; }`,
      ]);

      p.report({ message: 'creating sync session (first run installs the Mutagen agent on the remote)…' });
      // Fails when no previous session exists, which is the normal case.
      await run(mutagen(), ['sync', 'terminate', box.session]).catch(() => undefined);
      // One sync per window: switching folders stops the old one (its files stay on both sides).
      if (prev && prev.session !== box.session) {
        await run(mutagen(), ['sync', 'terminate', prev.session])
          .catch(e => out.appendLine(`old session ${prev.session} already gone: ${errMsg(e)}`));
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
      await saveBox(box);
      // The session exists from here on: show it even if the initial sync below fails.
      startPolling(box);

      await flushWithProgress(p, box.session, 'initial sync');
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
  out.show();
}

async function disconnect() {
  const box = requireBox();
  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'rm-pg' },
      p => flushWithProgress(p, box.session, 'final sync'),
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
  fs.rmSync(path.join(box.local, ENV_FILE), { force: true });
  await state.update('rmpg.local', undefined);
  stopPolling();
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

// Phase + progress in words. Mutagen only knows byte sizes per file, so % is by file count.
// staging-beta = files being received by the remote (upload); staging-alpha = by this Mac.
function describe(s: any): { text: string; file?: string } {
  const stage = (verb: string, p: any) =>
    p?.expectedFiles
      ? {
          text: `${verb} ${p.receivedFiles}/${p.expectedFiles} files (${Math.floor((100 * p.receivedFiles) / p.expectedFiles)}%) · ${size(p.totalReceivedSize)}`,
          file: p.path,
        }
      : { text: `${verb}…` };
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
  const tick = async () => {
    try {
      const s = await snapshot(box.session);
      const d = describe(s);
      const conflicts = s.conflicts?.length ?? 0;
      const bad = Boolean(s.lastError) || conflicts > 0;
      const icon = bad ? 'warning' : s.status === 'watching' ? 'check' : 'sync~spin';
      bar.text = `$(${icon}) rm-pg: ${d.text}${conflicts ? ` · ${conflicts} conflicts` : ''}`;
      bar.tooltip = s.lastError || [d.file, `${dest(box)}:${box.port} ⇄ ${box.dir}`].filter(Boolean).join('\n');
      bar.backgroundColor = bad ? new vscode.ThemeColor('statusBarItem.errorBackground') : undefined;
      const status: vscode.Command = { command: 'rmpg.status', title: 'Show Sync Status' };
      setRows([
        { label: d.text, icon, description: s.status, command: status },
        ...(d.file ? [{ label: d.file, icon: 'file', description: 'transferring' }] : []),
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
}

function stopPolling() {
  if (timer) clearInterval(timer);
  timer = undefined;
}
