// ブログの依存関係（npm パッケージ・GitHub Actions）の更新と脆弱性をまとめて確認する。
// Dependabot の代わりに、Claude がブログの作業を始めるときに実行する。
//
// npm run から実行する（node で直接実行すると npm の場所がわからないため）。
//   npm run check-updates                       すぐに確認する
//   npm run check-updates -- --if-stale 7       前回の確認から7日以上たっているときだけ確認する
//
// 調べるだけで、ファイルは変更しない。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATE_FILE = path.join(ROOT, 'node_modules', '.cache', 'blog-update-check.json');
const WORKFLOWS_DIR = path.join(ROOT, '.github', 'workflows');
// 公開からこの日数未満の版は、乗っ取りなどで混入した悪い版の可能性を考えて様子見を勧める
const MIN_AGE_DAYS = 7;
const DAY = 24 * 60 * 60 * 1000;

function run(command, args) {
  // npm は「npm run」が渡す npm 本体（npm-cli.js）を node で直接起動する。
  // Windows の npm.cmd は shell 経由でしか起動できず、引数がエスケープされないため避ける
  if (command === 'npm') {
    if (!process.env.npm_execpath?.endsWith('.js')) {
      throw new Error('npm run check-updates から実行してください');
    }
    [command, args] = [process.execPath, [process.env.npm_execpath, ...args]];
  }
  const result = spawnSync(command, args, { cwd: ROOT, encoding: 'utf8' });
  if (result.error) throw result.error;
  return result.stdout;
}

function ageDays(date) {
  return Math.floor((Date.now() - new Date(date).getTime()) / DAY);
}

function formatAge(date) {
  if (!date) return '公開日不明';
  const days = ageDays(date);
  const note = days < MIN_AGE_DAYS ? `  ※公開から${MIN_AGE_DAYS}日未満。数日待つのが安全` : '';
  return `${new Date(date).toISOString().slice(0, 10)} 公開（${days}日前）${note}`;
}

function parseVersion(tag) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(tag);
  return match ? match.slice(1).map(Number) : null;
}

function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

// --if-stale N：前回から N 日以内なら何もしない
const staleIndex = process.argv.indexOf('--if-stale');
if (staleIndex !== -1) {
  const days = Number(process.argv[staleIndex + 1] ?? 7);
  try {
    const { lastChecked, findings = [] } = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (Date.now() - new Date(lastChecked).getTime() < days * DAY) {
      console.log(`前回の確認（${lastChecked.slice(0, 10)}）から${days}日以内のため、更新の確認は省略しました。`);
      // 前回見つかった更新が残っていれば、取り込むまで毎回知らせる
      if (findings.length > 0) {
        console.log(`前回見つかった更新候補（取り込み済みなら npm run check-updates で再確認）:`);
        for (const finding of findings) console.log(`  - ${finding}`);
      }
      process.exit(0);
    }
  } catch {
    // 記録がなければ確認する
  }
}

const findings = [];

// 1. npm パッケージの更新
console.log('■ npm パッケージ');
const outdated = JSON.parse(run('npm', ['outdated', '--json']) || '{}');
const names = Object.keys(outdated);
if (names.length === 0) {
  console.log('  すべて最新です。');
}
for (const name of names) {
  const { current, latest } = outdated[name];
  const times = JSON.parse(run('npm', ['view', name, 'time', '--json']) || '{}');
  const major = parseVersion(current)?.[0] !== parseVersion(latest)?.[0];
  console.log(`  ${name}: ${current} → ${latest}${major ? '  ※メジャー更新。変更点の確認が必要' : ''}`);
  console.log(`    ${formatAge(times[latest])}`);
  findings.push(`${name} ${current} → ${latest}`);
}

// 2. 既知の脆弱性
console.log('\n■ 脆弱性（npm audit）');
const audit = JSON.parse(run('npm', ['audit', '--json']) || '{}');
const vulnerabilities = Object.values(audit.vulnerabilities ?? {});
if (vulnerabilities.length === 0) {
  console.log('  見つかりませんでした。');
}
for (const vuln of vulnerabilities) {
  const titles = vuln.via.filter((via) => typeof via === 'object').map((via) => via.title);
  console.log(`  [${vuln.severity}] ${vuln.name}${titles.length ? `: ${titles.join(' / ')}` : '（依存先の脆弱性）'}`);
  console.log(`    修正: ${vuln.fixAvailable ? 'あり（更新で解消）' : 'まだなし'}`);
  findings.push(`脆弱性 ${vuln.name} (${vuln.severity})`);
}

// 3. GitHub Actions（コミット SHA で固定しているもの）
console.log('\n■ GitHub Actions');
const USES = /uses:\s*([\w.-]+\/[\w.-]+)(?:\/[^@\s]*)?@([0-9a-f]{40})\s*#\s*(v\d+\.\d+\.\d+)/g;
const pins = new Map();
for (const file of fs.existsSync(WORKFLOWS_DIR) ? fs.readdirSync(WORKFLOWS_DIR) : []) {
  const text = fs.readFileSync(path.join(WORKFLOWS_DIR, file), 'utf8');
  for (const [, repo, sha, tag] of text.matchAll(USES)) pins.set(repo, { sha, tag });
}
for (const [repo, { sha, tag }] of pins) {
  // タグとコミットの対応は GitHub から直接取る（注釈付きタグは ^{} の行が実際のコミット）
  const tags = new Map();
  for (const line of run('git', ['ls-remote', '--tags', `https://github.com/${repo}.git`]).split('\n')) {
    const [commit, ref] = line.split('\t');
    if (!ref) continue;
    const name = ref.replace('refs/tags/', '').replace('^{}', '');
    if (ref.endsWith('^{}') || !tags.has(name)) tags.set(name, commit);
  }
  if (tags.get(tag) !== sha) {
    console.log(`  ${repo}: ※固定している SHA が ${tag} のタグと一致しません。設定を確認してください`);
    findings.push(`${repo} の SHA 不一致`);
  }
  const latest = [...tags.keys()]
    .filter((name) => parseVersion(name))
    .sort((a, b) => compareVersions(parseVersion(b), parseVersion(a)))[0];
  if (!latest || compareVersions(parseVersion(latest), parseVersion(tag)) <= 0) {
    console.log(`  ${repo}: ${tag}（最新）`);
    continue;
  }
  let published;
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/releases/tags/${latest}`);
    if (res.ok) published = (await res.json()).published_at;
  } catch {
    // 公開日が取れなくても続ける
  }
  const major = parseVersion(tag)[0] !== parseVersion(latest)[0];
  console.log(`  ${repo}: ${tag} → ${latest}${major ? '  ※メジャー更新。変更点の確認が必要' : ''}`);
  console.log(`    新しい SHA: ${tags.get(latest)}`);
  console.log(`    ${formatAge(published)}`);
  findings.push(`${repo} ${tag} → ${latest}`);
}

// 4. Node.js の要件（最新の Astro が求める版を、手元の Node.js が満たすか）
console.log('\n■ Node.js');
const required = run('npm', ['view', 'astro@latest', 'engines.node']).trim();
const minimum = parseVersion((/(\d+\.\d+\.\d+)/.exec(required) ?? [])[1] ?? '');
const local = parseVersion(process.version);
if (minimum && local && compareVersions(local, minimum) < 0) {
  console.log(`  手元の Node.js ${process.version} は、最新の Astro の要件（${required}）を満たしていません。`);
  findings.push(`Node.js の更新（${required}）`);
} else {
  console.log(`  手元の Node.js ${process.version}（最新の Astro の要件: ${required}）`);
}

// 5. 直近の公開（GitHub Actions のデプロイ）が成功しているか。失敗通知のメールを切っていても気づけるように
console.log('\n■ 直近の公開');
const remote = run('git', ['remote', 'get-url', 'origin']).trim();
const repoMatch = /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(remote);
try {
  const res = await fetch(
    `https://api.github.com/repos/${repoMatch[1]}/actions/workflows/deploy.yml/runs?branch=main&per_page=1`,
  );
  const lastRun = res.ok ? (await res.json()).workflow_runs?.[0] : undefined;
  if (!lastRun) {
    console.log('  公開の記録が取得できませんでした。');
  } else if (lastRun.status !== 'completed') {
    console.log(`  実行中（${lastRun.created_at.slice(0, 10)} 開始）`);
  } else if (lastRun.conclusion === 'success') {
    console.log(`  成功（${lastRun.updated_at.slice(0, 10)}）`);
  } else {
    console.log(`  ※失敗（${lastRun.updated_at.slice(0, 10)}、${lastRun.conclusion}）: ${lastRun.html_url}`);
    findings.push('直近の公開が失敗');
  }
} catch {
  console.log('  公開の記録が取得できませんでした。');
}

console.log(`\n${findings.length === 0 ? '更新が必要なものはありません。' : `更新候補: ${findings.length}件`}`);

fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
fs.writeFileSync(STATE_FILE, JSON.stringify({ lastChecked: new Date().toISOString(), findings }, null, 2));
