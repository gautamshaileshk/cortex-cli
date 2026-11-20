#!/usr/bin/env node
// cortex (alias: ctx) — create a repo on your Gitea server, commit and push in one command.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { parseArgs } from 'node:util';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const ENV_URL = normalizeUrl(process.env.CORTEX_URL || '');

function normalizeUrl(u) {
  u = u.trim().replace(/\/+$/, '');
  if (!u) return '';
  return /^https?:\/\//i.test(u) ? u : `https://${u}`;
}
const CONFIG_DIR = path.join(os.homedir(), '.config', 'cortex');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const TOKEN_SCOPES = ['write:repository', 'write:issue', 'write:user', 'read:organization', 'read:misc', 'read:notification'];
const DEFAULT_GITIGNORE = 'node_modules/\n.env\n.env.*\n!.env.example\n.DS_Store\ndist/\nbuild/\n*.log\n';

// ---------------------------------------------------------------- output helpers
const tty = process.stdout.isTTY;
const paint = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const c = { green: paint(32), red: paint(31), yellow: paint(33), bold: paint(1), dim: paint(2) };
const step = (m) => console.log(`\n${c.bold('==> ' + m)}`);
const ok = (m) => console.log(`  ${c.green('✓')} ${m}`);
const warn = (m) => console.log(`  ${c.yellow('!')} ${m}`);

class CliError extends Error {}
const die = (m) => { throw new CliError(m); };

// ---------------------------------------------------------------- git / prompts / api
function git(args, { check = true, inherit = false, input, env } = {}) {
  const r = spawnSync('git', args, {
    encoding: 'utf8',
    input,
    stdio: inherit ? 'inherit' : 'pipe',
    env: { ...process.env, ...env },
  });
  if (r.error) die(`could not run git (${r.error.code || r.error.message}) — is git installed?`);
  if (check && r.status !== 0) {
    die(`git ${args[0]} failed${r.stderr ? ':\n' + r.stderr.trim() : ''}`);
  }
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

function ask(question, { hidden = false } = {}) {
  if (!process.stdin.isTTY) die('input needed — run this command in an interactive terminal');
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let answered = false;
    if (hidden) rl._writeToOutput = (s) => { if (s.includes(question)) rl.output.write(s); };
    rl.on('close', () => { if (!answered) { process.stdout.write('\n'); process.exit(130); } });
    rl.question(question, (a) => {
      answered = true;
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(a.trim());
    });
  });
}

const basicAuth = (u, p) => 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64');

async function api(url, method, apiPath, { body, auth } = {}) {
  const headers = { Accept: 'application/json', Authorization: auth };
  if (body) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(`${url}/api/v1${apiPath}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    die(`cannot reach ${url} (${e.cause?.code || e.name}) — check Wi-Fi/VPN`);
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { message: text.slice(0, 200) }; }
  return { ok: res.ok, status: res.status, data };
}

const tokenAuth = (cfg) => `token ${cfg.token}`;
const enc = encodeURIComponent;

// ---------------------------------------------------------------- config (multiple accounts)
// config.json: { current: "user@host", accounts: { "user@host": { url, user, token, tokenName, gitName?, gitEmail? } } }
const accountId = (cfg) => `${cfg.user}@${new URL(cfg.url).host}`;

function loadStore() {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { return { current: null, accounts: {} }; }
  if (raw.accounts) return raw;
  if (raw.token) return { current: accountId(raw), accounts: { [accountId(raw)]: raw } }; // old single-account format
  return { current: null, accounts: {} };
}

function saveStore(store) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(CONFIG_FILE, 0o600);
}

function loadConfig() {
  const store = loadStore();
  return (store.current && store.accounts[store.current]) || null;
}

function saveConfig(cfg) {
  const store = loadStore();
  store.accounts[accountId(cfg)] = cfg;
  store.current = accountId(cfg);
  saveStore(store);
}

// git args/env so commits and pushes use the current account instead of whatever the keychain holds
function identityArgs(cfg) {
  return cfg?.gitName && cfg?.gitEmail ? ['-c', `user.name=${cfg.gitName}`, '-c', `user.email=${cfg.gitEmail}`] : [];
}

function pushAuth(cfg, remote) {
  if (!cfg?.token || !remote.startsWith('http') || remoteHost(remote) !== new URL(cfg.url).host) return { args: [], env: {} };
  const helper = '!f() { test "$1" = get && echo "username=$CORTEX_GIT_USER" && echo "password=$CORTEX_GIT_TOKEN"; }; f';
  return {
    args: ['-c', 'credential.helper=', '-c', `credential.helper=${helper}`],
    env: { CORTEX_GIT_USER: cfg.user, CORTEX_GIT_TOKEN: cfg.token },
  };
}

// ---------------------------------------------------------------- commands
async function setup({ newAccount = false } = {}) {
  const current = loadConfig();
  let url = ENV_URL || (newAccount ? '' : current?.url);
  if (!url) {
    if (newAccount) step('Add account');
    const def = current?.url || '';
    url = normalizeUrl((await ask(`  Gitea server URL${def ? ` [${def}]` : ' (e.g. https://git.example.com)'}: `)) || def);
    if (!url) die('a server URL is required (or set CORTEX_URL)');
  }
  let host;
  try { host = new URL(url).host; } catch { die(`not a valid URL: ${url}`); }

  if (!current?.token && !newAccount) await scan();

  step('Git');
  ok(git(['--version']).out);
  for (const [key, label] of [['user.name', 'Your name for commits'], ['user.email', 'Your email for commits']]) {
    let val = git(['config', '--global', '--get', key], { check: false }).out;
    if (!val) {
      val = await ask(`  ${label}: `);
      if (!val) die(`${key} is required`);
      git(['config', '--global', key, val]);
    }
    ok(`${key} = ${val}`);
  }
  let helper = git(['config', '--get', 'credential.helper'], { check: false }).out;
  if (!helper) {
    helper = process.platform === 'darwin' ? 'osxkeychain' : process.platform === 'win32' ? 'manager' : 'store';
    git(['config', '--global', 'credential.helper', helper]);
  }
  ok(`credential.helper = ${helper}`);

  step(newAccount ? `Log in to ${url}` : `Login to ${url}`);
  if (!newAccount && current?.token && current.url === url) {
    const r = await api(current.url, 'GET', '/user', { auth: tokenAuth(current) });
    if (r.ok) {
      ok(`already set up as ${r.data.login}`);
      console.log(`  ${c.dim('add another account: ctx account add · switch: ctx switch')}`);
      return current;
    }
    warn('saved token is no longer valid — creating a new one');
  }

  // first setup reuses the git login saved in the keychain; a new account always asks
  let user = '';
  let pass = '';
  if (!newAccount) {
    const filled = git(['credential', 'fill'], {
      check: false,
      input: `protocol=https\nhost=${host}\n\n`,
      env: { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' },
    }).out;
    user = /^username=(.*)$/m.exec(filled)?.[1] || '';
    pass = /^password=(.*)$/m.exec(filled)?.[1] || '';
  }
  let profile = null;
  const checkLogin = async () => {
    const r = await api(url, 'GET', '/user', { auth: basicAuth(user, pass) });
    profile = r.ok ? r.data : null;
    return profile?.login || null;
  };

  let login = user && pass ? await checkLogin() : null;
  if (login) ok(`using saved git login (${user})`);
  while (!login) {
    if (user && !newAccount) warn(`saved login for '${user}' missing or invalid`);
    user = (await ask(`  Gitea username${user ? ` [${user}]` : ''}: `)) || user;
    pass = await ask('  Gitea password: ', { hidden: true });
    login = await checkLogin();
    if (login) {
      if (!newAccount) {
        git(['credential', 'approve'], { input: `protocol=https\nhost=${host}\nusername=${user}\npassword=${pass}\n\n` });
        ok('password saved for git');
      }
    } else {
      warn('login failed — try again (Ctrl+C to abort)');
    }
  }

  const tokenName = `cortex-${os.hostname().split('.')[0]}-${Date.now()}`;
  const r = await api(url, 'POST', `/users/${enc(login)}/tokens`, {
    auth: basicAuth(user, pass),
    body: { name: tokenName, scopes: TOKEN_SCOPES },
  });
  if (!r.ok || !r.data?.sha1) die(`could not create access token (HTTP ${r.status}): ${r.data?.message || ''}`);
  const cfg = { url, user: login, token: r.data.sha1, tokenName };
  if (newAccount) {
    // commits made while this account is active use its own name/email
    const defName = profile?.full_name || login;
    const defEmail = profile?.email || '';
    cfg.gitName = (await ask(`  Name for commits [${defName}]: `)) || defName;
    cfg.gitEmail = (await ask(`  Email for commits${defEmail ? ` [${defEmail}]` : ''}: `)) || defEmail;
    if (!cfg.gitEmail) die('an email for commits is required');
  }
  saveConfig(cfg);
  ok(`access token '${tokenName}' saved to ${CONFIG_FILE.replace(os.homedir(), '~')}`);
  ok(`ready — active account: ${accountId(cfg)}`);
  return cfg;
}

// ---------------------------------------------------------------- accounts
function listAccounts() {
  const store = loadStore();
  const ids = Object.keys(store.accounts);
  step('Accounts');
  if (!ids.length) return void warn('no accounts yet — run: ctx setup');
  ids.forEach((id, i) => {
    const a = store.accounts[id];
    const mark = id === store.current ? c.green('*') : ' ';
    const who = a.gitEmail ? c.dim(` — commits as ${a.gitName} <${a.gitEmail}>`) : c.dim(' — commits as your global git identity');
    console.log(`  ${mark} ${i + 1}. ${id === store.current ? c.bold(id) : id}${who}`);
  });
  console.log(`\n  ${c.dim('switch: ctx switch <number|name> · add: ctx account add · remove: ctx account remove <number|name>')}`);
}

async function pickAccount(arg, verb) {
  const store = loadStore();
  const ids = Object.keys(store.accounts);
  if (!ids.length) die('no accounts yet — run: ctx setup');
  if (!arg) {
    listAccounts();
    arg = await ask(`\n  Account to ${verb} (number or name): `);
  }
  const byNum = /^\d+$/.test(arg) ? ids[Number(arg) - 1] : null;
  const matches = byNum ? [byNum] : ids.filter((id) => id === arg || id.split('@')[0] === arg || id.split('@')[1] === arg);
  if (matches.length === 0) die(`no account matches '${arg}' — see: ctx accounts`);
  if (matches.length > 1) die(`'${arg}' matches several accounts (${matches.join(', ')}) — use the number or full name`);
  return { store, id: matches[0] };
}

async function switchAccount(arg) {
  const { store, id } = await pickAccount(arg, 'switch to');
  store.current = id;
  saveStore(store);
  ok(`switched to ${c.bold(id)}`);
}

async function removeAccount(arg) {
  const { store, id } = await pickAccount(arg, 'remove');
  const { tokenName, url } = store.accounts[id];
  delete store.accounts[id];
  if (store.current === id) store.current = Object.keys(store.accounts)[0] || null;
  saveStore(store);
  ok(`removed ${id} from cortex`);
  if (tokenName) console.log(`  ${c.dim(`its access token '${tokenName}' still exists — delete it at ${url}/user/settings/applications`)}`);
  store.current ? ok(`active account: ${store.current}`) : warn('no accounts left — run: ctx setup');
}

async function whoami() {
  const cfg = loadConfig();
  if (!cfg?.token) die('not set up yet — run: cortex setup');
  const r = await api(cfg.url, 'GET', '/user', { auth: tokenAuth(cfg) });
  if (!r.ok) die(`token rejected (HTTP ${r.status}) — run: cortex setup`);
  const others = Object.keys(loadStore().accounts).length - 1;
  console.log(`${r.data.login} on ${cfg.url}${others > 0 ? c.dim(`  (+${others} other account${others > 1 ? 's' : ''} — ctx accounts)`) : ''}`);
}

function sanitizeName(s) {
  return s.trim().replace(/\s+/g, '-').replace(/[^A-Za-z0-9._-]/g, '').replace(/^[.-]+/, '');
}

// ---------------------------------------------------------------- system scan
function run(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 15000 });
  if (r.error) return null;
  return { code: r.status, out: `${r.stdout || ''}\n${r.stderr || ''}`.trim() };
}

function remoteHost(u) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
    try { return new URL(u).host; } catch { return null; }
  }
  const m = /^(?:[^@/]+@)?([^:/]+):/.exec(u);
  return m ? m[1] : null;
}

function findRepos(roots, maxDepth = 4, limit = 1000) {
  const found = [];
  const skip = new Set(['node_modules', 'Library', 'Applications', 'vendor', 'Pods', 'build', 'dist', 'venv']);
  const walk = (dir, depth) => {
    if (found.length >= limit || depth > maxDepth) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (entries.some((e) => e.name === '.git')) found.push(dir);
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.') && !skip.has(e.name)) walk(path.join(dir, e.name), depth + 1);
    }
  };
  for (const r of new Set(roots)) if (fs.existsSync(r)) walk(r, 0);
  return found;
}

async function scan() {
  const home = os.homedir();
  const short = (p) => p.replace(home, '~');

  step('Scan: git installations');
  const lookup = process.platform === 'win32' ? run('where', ['git']) : run('which', ['-a', 'git']);
  const candidates = [
    ...(lookup?.code === 0 ? lookup.out.split('\n') : []),
    '/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git',
  ].map((s) => s.trim()).filter((p) => p && fs.existsSync(p));
  const seen = new Set();
  for (const p of candidates) {
    let real = p;
    try { real = fs.realpathSync(p); } catch {}
    if (seen.has(real)) continue;
    seen.add(real);
    const v = run(p, ['--version']);
    if (v?.code === 0) ok(`${p} — ${v.out.replace(/^git version /, '')}`);
  }
  if (!seen.size) warn('git not found');

  step('Scan: git configuration');
  for (const key of ['user.name', 'user.email', 'credential.helper', 'init.defaultBranch']) {
    const val = git(['config', '--get', key], { check: false }).out;
    val ? ok(`${key} = ${val}`) : warn(`${key} not set`);
  }

  step('Scan: CLI logins');
  const gh = run('gh', ['auth', 'status']);
  if (!gh) warn('gh (GitHub CLI) not installed');
  else {
    const logins = [...gh.out.matchAll(/Logged in to (\S+) (?:account|as) (\S+)/g)];
    logins.length ? logins.forEach((m) => ok(`gh: ${m[2]} @ ${m[1]}`)) : warn('gh installed but not logged in');
  }
  const glab = run('glab', ['auth', 'status']);
  if (glab) {
    const logins = [...glab.out.matchAll(/Logged in to (\S+) as (\S+)/g)];
    logins.length ? logins.forEach((m) => ok(`glab: ${m[2]} @ ${m[1]}`)) : warn('glab installed but not logged in');
  }
  const tea = run('tea', ['logins', 'list', '--output', 'simple']);
  if (!tea) warn('tea (Gitea CLI) not installed');
  else {
    const rows = tea.out.split('\n').map((l) => l.trim().split(/\s+/)).filter((t) => /^https?:\/\//.test(t[1] || ''));
    rows.length ? rows.forEach((t) => ok(`tea: ${t[3] || '?'} @ ${t[1]} (login '${t[0]}')`)) : warn('tea installed but no logins');
  }
  const store = loadStore();
  for (const id of Object.keys(store.accounts)) ok(`cortex: ${id}${id === store.current ? ' (active)' : ''}`);

  step('Scan: SSH');
  const sshDir = path.join(home, '.ssh');
  let keys = [];
  try {
    keys = fs.readdirSync(sshDir).filter((f) => fs.existsSync(path.join(sshDir, f + '.pub')));
  } catch {}
  keys.length ? ok(`keys: ${keys.join(', ')}`) : warn('no SSH key pairs in ~/.ssh');
  try {
    const cfgText = fs.readFileSync(path.join(sshDir, 'config'), 'utf8');
    let host = null;
    for (const line of cfgText.split('\n')) {
      const m = /^\s*(Host|HostName)\s+(.+?)\s*$/i.exec(line);
      if (!m) continue;
      if (m[1].toLowerCase() === 'host') host = m[2];
      else if (host) { ok(`ssh host '${host}' → ${m[2]}`); host = null; }
    }
  } catch {}

  step('Scan: git servers used by local projects');
  const roots = ['Desktop', 'Documents', 'Projects', 'projects', 'code', 'Code', 'dev', 'src', 'workspace', 'work', 'repos', 'git', 'Developer', '4biq']
    .map((d) => path.join(home, d));
  const repos = findRepos(roots);
  const hosts = new Map();
  for (const repo of repos) {
    let text = '';
    try { text = fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8'); } catch { continue; }
    const urls = [...text.matchAll(/^\s*url\s*=\s*(.+?)\s*$/gm)].map((m) => m[1]);
    if (!urls.length) (hosts.get('(no remote)') || hosts.set('(no remote)', []).get('(no remote)')).push(repo);
    for (const h of new Set(urls.map(remoteHost).filter(Boolean))) {
      (hosts.get(h) || hosts.set(h, []).get(h)).push(repo);
    }
  }
  console.log(`  ${c.dim(`${repos.length} repos found under ${roots.filter(fs.existsSync).map(short).join(', ')}`)}`);
  for (const [h, list] of [...hosts].sort((a, b) => b[1].length - a[1].length)) {
    let saved = '';
    if (process.platform === 'darwin' && h !== '(no remote)') {
      saved = run('security', ['find-internet-password', '-s', h])?.code === 0 ? c.green(' [login saved]') : c.yellow(' [no saved login]');
    }
    ok(`${h} — ${list.length} repo${list.length > 1 ? 's' : ''}${saved}`);
    for (const r of list.slice(0, 3)) console.log(`      ${c.dim(short(r))}`);
    if (list.length > 3) console.log(`      ${c.dim(`…and ${list.length - 3} more`)}`);
  }
}

// ---------------------------------------------------------------- commit message
function generateCommitMessage(hasHead, top) {
  const files = git(['diff', '--cached', '--name-status', '-M']).out.split('\n').filter(Boolean).map((l) => {
    const [st, a, b] = l.split('\t');
    return { st: st[0], file: b || a, from: b ? a : null };
  });
  let plus = 0, minus = 0;
  for (const l of git(['diff', '--cached', '--numstat', '-M']).out.split('\n').filter(Boolean)) {
    const [a, d] = l.split('\t');
    plus += Number(a) || 0;
    minus += Number(d) || 0;
  }

  const isDoc = (f) => /\.(md|mdx|txt|rst)$/i.test(f.file) || /^docs?\//i.test(f.file);
  const isTest = (f) => /(^|\/)(__tests__|tests?|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$/i.test(f.file);
  const isDeps = (f) => /(^|\/)(package(-lock)?\.json|yarn\.lock|pnpm-lock\.yaml|requirements\.txt|Pipfile(\.lock)?|go\.(mod|sum)|Cargo\.(toml|lock)|composer\.(json|lock)|Gemfile(\.lock)?|pubspec\.(yaml|lock))$/.test(f.file);
  const isConfig = (f) => /(^|\/)(\.[^/]+rc(\.\w+)?|\.gitignore|\.env\.example|[^/]*\.config\.[cm]?[jt]s|tsconfig[^/]*\.json|Dockerfile|docker-compose[^/]*\.ya?ml)$|^\.github\//.test(f.file);
  const isStyle = (f) => /\.(css|scss|sass|less)$/i.test(f.file);
  const all = (p) => files.length > 0 && files.every(p);
  const of = (s) => files.filter((f) => f.st === s);
  const added = of('A'), modified = of('M'), deleted = of('D'), renamed = of('R');

  // new dependencies in package.json
  const deps = [];
  for (const f of modified.filter((f) => /(^|\/)package\.json$/.test(f.file))) {
    const d = git(['diff', '--cached', '-U0', '--', f.file], { check: false }).out;
    const before = new Set([...d.matchAll(/^-\s+"([^"]+)":/gm)].map((m) => m[1]));
    for (const m of d.matchAll(/^\+\s+"([^"]+)":\s*"[\^~>=<]*\d[^"]*"/gm)) {
      if (m[1] !== 'version' && !before.has(m[1])) deps.push(m[1]);
    }
  }

  // scope = shared folder of all changed files
  const segs = files.map((f) => f.file.split('/'));
  let scope = '';
  if (segs.length && segs.every((s) => s.length > 1 && s[0] === segs[0][0])) {
    scope = segs[0][0];
    if (['src', 'app', 'lib', 'packages'].includes(scope) && segs.every((s) => s.length > 2 && s[1] === segs[0][1])) scope = segs[0][1];
  }

  const stats = `${files.length} file${files.length === 1 ? '' : 's'} changed, +${plus} −${minus}`;
  const listing = files.slice(0, 15).map((f) => `${f.st} ${f.from ? `${f.from} → ` : ''}${f.file}`);
  if (files.length > 15) listing.push(`…and ${files.length - 15} more`);
  const body = [...listing, '', stats].join('\n');

  if (!hasHead) {
    let project = path.basename(top);
    try { project = JSON.parse(fs.readFileSync(path.join(top, 'package.json'), 'utf8')).name || project; } catch {}
    return { subject: `Initial commit: ${project} (${files.length} files)`, body };
  }

  let type = '';
  if (all(isDoc)) type = 'docs';
  else if (all(isTest)) type = 'test';
  else if (all(isDeps) && deps.length) { type = 'chore'; scope = 'deps'; }
  else if (all((f) => isDeps(f) || isConfig(f))) type = 'chore';
  else if (all(isStyle)) type = 'style';
  else if (all((f) => f.st === 'R')) type = 'refactor';
  else if (added.length && added.length >= modified.length) type = 'feat';

  const name = (f) => path.basename(f.file);
  const phrase = (verb, list) => (!list.length ? null : list.length <= 2 ? `${verb} ${list.map(name).join(', ')}` : `${verb} ${list.length} files`);
  const depFiles = deps.length ? new Set(modified.filter((f) => /(^|\/)package(-lock)?\.json$/.test(f.file))) : new Set();
  const lockOnly = (f) => /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(f.file);
  const parts = [
    deps.length ? `add ${deps.slice(0, 3).join(', ')}${deps.length > 3 ? ` +${deps.length - 3} more` : ''}` : null,
    phrase('add', added),
    phrase('update', modified.filter((f) => !depFiles.has(f) && !(deps.length && lockOnly(f)))),
    phrase('remove', deleted),
    renamed.length === 1 ? `rename ${path.basename(renamed[0].from)} → ${name(renamed[0])}` : phrase('rename', renamed),
  ].filter(Boolean);

  const prefix = type ? `${type}${scope ? `(${scope})` : ''}: ` : '';
  let text = parts.join(', ');
  if (!text || (prefix + text).length > 72) {
    text = `update ${files.length} files${scope && !prefix ? ` in ${scope}` : ''}`;
  }
  if (!prefix) text = text[0].toUpperCase() + text.slice(1);
  return { subject: prefix + text, body };
}

async function push(argName, opts) {
  let cfg = loadConfig();
  if (!cfg?.token || (ENV_URL && cfg.url !== ENV_URL)) {
    step(cfg?.token ? `Switching server to ${ENV_URL}` : 'First run — setting up');
    cfg = await setup();
  }

  step(`Project: ${process.cwd().replace(os.homedir(), '~')}`);
  const inRepo = git(['rev-parse', '--is-inside-work-tree'], { check: false }).out === 'true';
  if (!inRepo) {
    if (process.cwd() === os.homedir()) die('refusing to turn your whole home folder into a repo — cd into a project folder first');
    git(['init', '-b', opts.branch || 'main']);
    ok('initialised new git repo');
    if (!fs.existsSync('.gitignore')) {
      fs.writeFileSync('.gitignore', DEFAULT_GITIGNORE);
      ok('created .gitignore (node_modules, .env, build output…)');
    }
  } else {
    ok('git repo found');
  }
  const top = git(['rev-parse', '--show-toplevel']).out;
  if (top === os.homedir()) die('your home folder is a git repo — cd into a project folder first');

  let webUrl;
  const remote = git(['remote', 'get-url', 'origin'], { check: false }).out;
  if (remote) {
    ok(`remote origin = ${remote}`);
    if (argName) warn(`origin already set — ignoring repo name '${argName}'`);
    webUrl = remote.replace(/\.git$/, '');
  } else {
    const owner = opts.org || cfg.user;
    const fallback = `${sanitizeName(path.basename(top)) || 'repo'}-${randomBytes(2).toString('hex')}`;
    let name = sanitizeName(argName || '');
    if (!name && process.stdin.isTTY) {
      name = sanitizeName(await ask(`  Repo name (leave blank for "${fallback}"): `));
    }
    if (!name) name = fallback;
    ok(`repo name: ${name}`);

    const existing = await api(cfg.url, 'GET', `/repos/${enc(owner)}/${enc(name)}`, { auth: tokenAuth(cfg) });
    let repo;
    if (existing.ok) {
      repo = existing.data;
      warn(`repo ${repo.full_name} already exists on the server — using it`);
    } else if (existing.status === 404) {
      const endpoint = opts.org ? `/orgs/${enc(opts.org)}/repos` : '/user/repos';
      const created = await api(cfg.url, 'POST', endpoint, {
        auth: tokenAuth(cfg),
        body: { name, private: !!opts.private, description: opts.desc || '', default_branch: opts.branch || 'main' },
      });
      if (!created.ok) die(`could not create repo (HTTP ${created.status}): ${created.data?.message || ''}`);
      repo = created.data;
      ok(`created ${repo.private ? 'private' : 'public'} repo ${repo.full_name}`);
    } else if (existing.status === 401) {
      die('access token rejected — run: cortex setup');
    } else {
      die(`could not check repo (HTTP ${existing.status}): ${existing.data?.message || ''}`);
    }
    git(['remote', 'add', 'origin', repo.clone_url]);
    ok(`origin → ${repo.clone_url}`);
    webUrl = repo.html_url;
  }

  step('Commit');
  git(['add', '-A']);
  const hasHead = git(['rev-parse', '--verify', '--quiet', 'HEAD'], { check: false }).code === 0;
  const hasChanges = git(['diff', '--cached', '--quiet'], { check: false }).code !== 0;
  if (hasChanges) {
    let msg = opts.message;
    let body = '';
    if (!msg) {
      ({ subject: msg, body } = generateCommitMessage(hasHead, top));
      console.log(`  ${c.dim('generated message:')}\n    ${c.bold(msg)}`);
      console.log(body.split('\n').map((l) => `    ${c.dim(l)}`).join('\n'));
      if (process.stdin.isTTY && !opts.yes) {
        const typed = await ask('  Press Enter to use it, or type your own message: ');
        if (typed) { msg = typed; body = ''; }
      }
    }
    git([...identityArgs(cfg), 'commit', '-m', msg, ...(body ? ['-m', body] : [])]);
    const files = git(['show', '--stat', '--format=', 'HEAD']).out.split('\n').pop();
    ok(`committed "${msg}"${files ? c.dim(' — ' + files.trim()) : ''}`);
  } else if (!hasHead) {
    die('nothing to commit — the folder is empty');
  } else {
    ok('no new changes to commit');
  }

  step('Push');
  const branch = git(['symbolic-ref', '--short', 'HEAD'], { check: false }).out;
  if (!branch) die('not on a branch (detached HEAD) — checkout a branch first');
  const auth = pushAuth(cfg, git(['remote', 'get-url', 'origin']).out);
  if (auth.args.length) ok(`as ${accountId(cfg)}`);
  const pushed = git([...auth.args, 'push', '-u', 'origin', branch], { check: false, inherit: true, env: auth.env });
  if (pushed.code !== 0) {
    die(`push failed — if the server repo already has commits, run "git pull --rebase origin ${branch}" then cortex push again`);
  }
  ok(`pushed ${branch}`);
  console.log(`\n  ${c.bold(webUrl)}\n`);
}

async function rename(newArg) {
  const cfg = loadConfig();
  if (!cfg?.token) die('not set up yet — run: cortex setup');

  const remote = git(['remote', 'get-url', 'origin'], { check: false }).out;
  if (!remote) die('this folder has no origin remote — run cortex rename inside a project pushed with cortex');
  if (!remote.includes(new URL(cfg.url).host)) die(`origin is not on ${cfg.url}: ${remote}`);
  const m = /[:/]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(remote);
  if (!m) die(`could not read owner/repo from origin: ${remote}`);
  const [, owner, oldName] = m;

  step(`Rename ${owner}/${oldName}`);
  let name = sanitizeName(newArg || '');
  if (!name) name = sanitizeName(await ask('  New repo name: '));
  if (!name) die('no new name given');
  if (name === oldName) die(`repo is already named '${name}'`);

  const r = await api(cfg.url, 'PATCH', `/repos/${enc(owner)}/${enc(oldName)}`, {
    auth: tokenAuth(cfg),
    body: { name },
  });
  if (r.status === 404) die(`repo ${owner}/${oldName} not found on the server`);
  if (r.status === 409 || r.status === 422) die(`a repo named '${name}' already exists`);
  if (!r.ok) die(`could not rename repo (HTTP ${r.status}): ${r.data?.message || ''}`);
  ok(`renamed on server: ${owner}/${oldName} → ${r.data.full_name}`);

  git(['remote', 'set-url', 'origin', r.data.clone_url]);
  ok(`origin → ${r.data.clone_url}`);
  console.log(`\n  ${c.bold(r.data.html_url)}\n`);
}

// ---------------------------------------------------------------- self-update
function compareVersions(a, b) {
  const pa = a.split('-')[0].split('.').map(Number);
  const pb = b.split('-')[0].split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

async function update(opts) {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const installedAt = fs.realpathSync(new URL('..', import.meta.url));

  step('Update');
  ok(`installed: ${pkg.name}@${VERSION} ${c.dim(`(${installedAt.replace(os.homedir(), '~')})`)}`);

  let latest;
  try {
    const res = await fetch(`https://registry.npmjs.org/${pkg.name}/latest`, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) die(`npm registry returned HTTP ${res.status}`);
    latest = (await res.json()).version;
  } catch (e) {
    if (e instanceof CliError) throw e;
    die(`cannot reach the npm registry (${e.cause?.code || e.name})`);
  }
  ok(`latest:    ${pkg.name}@${latest}`);

  const diff = compareVersions(latest, VERSION);
  if (diff <= 0 && !opts.force) {
    ok(c.green('already up to date'));
    return;
  }
  if (opts.check) {
    warn(`update available: ${VERSION} → ${latest} — run: ctx update`);
    return;
  }
  if (!installedAt.split(path.sep).includes('node_modules') && !opts.force) {
    warn('this is a local development copy (npm link), not an npm install');
    die(`not replacing it — run "ctx update --force" to switch to the published ${latest}`);
  }

  step(`Installing ${pkg.name}@${latest}`);
  // a just-published version can take a minute to reach npm's mirrors (ETARGET) — bypass the cache and retry
  for (let attempt = 1; attempt <= 4; attempt++) {
    const r = spawnSync('npm', ['install', '-g', `${pkg.name}@${latest}`, '--prefer-online', '--no-fund', '--no-audit'], {
      encoding: 'utf8',
      stdio: ['inherit', 'inherit', 'pipe'],
      shell: process.platform === 'win32',
    });
    if (r.error) die(`could not run npm (${r.error.code || r.error.message})`);
    if (r.status === 0) return void ok(`updated ${VERSION} → ${latest}`);
    if (!/ETARGET|notarget/.test(r.stderr || '') || attempt === 4) {
      process.stderr.write(r.stderr || '');
      die('npm install failed — if it is a permissions error, fix your npm global folder or run with sudo');
    }
    warn(`${latest} was just published and is not downloadable yet — retrying in 30s (${attempt}/3)`);
    await new Promise((res) => setTimeout(res, 30000));
  }
}

function help() {
  const server = ENV_URL || loadConfig()?.url;
  console.log(`${c.bold('cortex')} ${VERSION} — create repo + commit + push to your Gitea server${server ? c.dim(` (${server})`) : ''}
${c.dim('Short alias: ctx  (e.g. ctx push)')}

${c.bold('Usage')}
  cortex push [repo-name] [options]   create repo (if needed), commit everything, push
                                     (no name given: asks; blank = folder name + random suffix)
  cortex rename [new-name]            rename this folder's repo on the server (asks if no name)
  cortex setup                        one-time login (runs automatically on first push)
  cortex scan                         find git installs, logins, SSH keys and servers on this machine
  cortex msg                          stage all changes and preview the generated commit message
  cortex whoami                       show the active account
  cortex accounts                     list accounts (* = active)
  cortex account add                  log in to another account / server (alias: login)
  cortex switch [number|name]         switch the active account (asks if not given)
  cortex account remove [number|name] remove an account from cortex (alias: logout)
  cortex update                       show installed vs latest version and install the latest
                                     (alias: upgrade · --check only checks · --force reinstalls)

${c.bold('Push options')}
  -m, --message <msg>   commit message (default: generated from your changes)
  -y, --yes             use the generated message without asking
  -d, --desc <text>     repo description (new repos only)
  -o, --org <name>      create the repo under an organization/team
  -b, --branch <name>   branch for new repos (default: main)
      --private         make a new repo private (default: public)

${c.bold('Examples')}
  cd ~/Desktop/my-app && cortex push            asks for a name (blank → "my-app-3f9a")
  cortex push card-scanner -m "first version"
  cortex push -m "fix login bug"               later updates: commit + push
  cortex rename card-scanner-v2                rename repo, update origin
`);
}

// ---------------------------------------------------------------- main
async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: true,
      options: {
        message: { type: 'string', short: 'm' },
        desc: { type: 'string', short: 'd' },
        org: { type: 'string', short: 'o' },
        branch: { type: 'string', short: 'b' },
        private: { type: 'boolean' },
        check: { type: 'boolean' },
        force: { type: 'boolean' },
        yes: { type: 'boolean', short: 'y' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    });
  } catch (e) {
    die(e.message);
  }
  const { values: opts, positionals } = parsed;
  if (opts.version) return console.log(VERSION);
  const [cmd, ...rest] = positionals;
  if (opts.help || !cmd || cmd === 'help') return help();
  if (cmd === 'setup') return void (await setup());
  if (cmd === 'whoami') return whoami();
  if (cmd === 'accounts' || (cmd === 'account' && (!rest[0] || rest[0] === 'list'))) return listAccounts();
  if ((cmd === 'account' && rest[0] === 'add') || cmd === 'login') return void (await setup({ newAccount: true }));
  if (cmd === 'switch' || cmd === 'use' || (cmd === 'account' && rest[0] === 'switch')) {
    return switchAccount(cmd === 'account' ? rest[1] : rest[0]);
  }
  if ((cmd === 'account' && rest[0] === 'remove') || cmd === 'logout') {
    return removeAccount(cmd === 'account' ? rest[1] : rest[0]);
  }
  if (cmd === 'scan') return scan();
  if (cmd === 'update' || cmd === 'upgrade') return update(opts);
  if (cmd === 'msg') {
    if (git(['rev-parse', '--is-inside-work-tree'], { check: false }).out !== 'true') {
      die('not a git repo — run this inside a project folder (or use: ctx push)');
    }
    git(['add', '-A']);
    if (git(['diff', '--cached', '--quiet'], { check: false }).code === 0) return console.log('no changes');
    const hasHead = git(['rev-parse', '--verify', '--quiet', 'HEAD'], { check: false }).code === 0;
    const { subject, body } = generateCommitMessage(hasHead, git(['rev-parse', '--show-toplevel']).out);
    return console.log(`${c.bold(subject)}\n\n${body}`);
  }
  if (cmd === 'push') return push(rest[0], opts);
  if (cmd === 'rename') return rename(rest[0]);
  die(`unknown command '${cmd}' — run: cortex help`);
}

main().catch((e) => {
  if (e instanceof CliError) {
    console.error(`\n  ${c.red('✗')} ${e.message}\n`);
    process.exit(1);
  }
  throw e;
});
