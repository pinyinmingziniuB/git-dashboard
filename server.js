const express = require('express');
const cors = require('cors');
const simpleGit = require('simple-git');
const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
  }
}));

// ─── 配置文件路径 ───
const CONFIG_FILE = path.join(__dirname, 'repos.json');
const LOG_FILE = path.join(__dirname, 'operation-log.json');

// ─── 工具函数 ───
function loadRepos() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));
    }
  } catch (e) { /* ignore */ }
  return [];
}

function saveRepos(repos) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(repos, null, 2), 'utf-8');
}

function appendLog(entry) {
  let logs = [];
  try {
    if (fs.existsSync(LOG_FILE)) {
      logs = JSON.parse(fs.readFileSync(LOG_FILE, 'utf-8'));
    }
  } catch (e) { /* ignore */ }
  logs.unshift({ ...entry, time: new Date().toISOString() });
  if (logs.length > 500) logs = logs.slice(0, 500);
  fs.writeFileSync(LOG_FILE, JSON.stringify(logs, null, 2), 'utf-8');
}

function getRepoPath(id) {
  const repos = loadRepos();
  const repo = repos.find(r => r.id === id);
  return repo ? repo.path : null;
}

function scanForGitRepos(dir) {
  const results = [];
  function walk(d, depth = 0) {
    if (depth > 3) return;
    try {
      const items = fs.readdirSync(d, { withFileTypes: true });
      for (const item of items) {
        if (!item.isDirectory()) continue;
        const full = path.join(d, item.name);
        if (item.name === '.git') {
          results.push(d);
          return;
        }
        if (!item.name.startsWith('.') && item.name !== 'node_modules') {
          walk(full, depth + 1);
        }
      }
    } catch (e) { /* skip */ }
  }
  walk(dir);
  return results;
}

// ─── API: 仓库管理 ───

// 获取所有仓库列表（含基本状态）
app.get('/api/repos', async (req, res) => {
  try {
    const repos = loadRepos();
    const result = [];
    for (const repo of repos) {
      try {
        const git = simpleGit(repo.path);
        const isRepo = await git.checkIsRepo().catch(() => false);
        if (!isRepo) {
          result.push({ ...repo, error: '不是有效的 git 仓库' });
          continue;
        }
        const status = await git.status();
        const branch = await git.revparse(['--abbrev-ref', 'HEAD']).catch(() => '');
        const log = await git.log({ maxCount: 1 }).catch(() => ({ latest: null }));
        result.push({
          ...repo,
          branch: branch.trim() || '尚未提交',
          modified: status.modified.length,
          added: status.created.length + status.not_added.length,
          deleted: status.deleted.length,
          staged: status.staged.length,
          ahead: status.ahead || 0,
          behind: status.behind || 0,
          lastCommit: log.latest ? {
            hash: log.latest.hash.substring(0, 7),
            message: log.latest.message,
            date: log.latest.date,
            author: log.latest.author_name
          } : null
        });
      } catch (e) {
        result.push({ ...repo, error: e.message });
      }
    }
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 添加仓库
app.post('/api/repos', async (req, res) => {
  try {
    const { dir, init } = req.body;
    if (!dir) return res.status(400).json({ error: '请提供目录路径' });
    const normalized = path.resolve(dir);
    if (!fs.existsSync(normalized)) return res.status(400).json({ error: '目录不存在' });
    const gitDir = path.join(normalized, '.git');
    const isGitRepo = fs.existsSync(gitDir);

    // 不是 git 仓库时: 没传 init 则返回询问提示；传了 init=true 则自动初始化
    if (!isGitRepo) {
      if (init !== true) {
        return res.json({ notGit: true, path: normalized, message: '该目录不是 git 仓库，是否初始化为 git 仓库？' });
      }
      // 执行 git init
      try {
        const git = simpleGit(normalized);
        await git.init();
        appendLog({ repo: path.basename(normalized), action: 'init', message: '初始化 git 仓库' });
      } catch (initErr) {
        return res.status(400).json({ error: '初始化 git 仓库失败: ' + initErr.message });
      }
    }

    const repos = loadRepos();
    if (repos.find(r => r.path === normalized)) {
      return res.status(400).json({ error: '该仓库已存在' });
    }
    const repo = {
      id: Date.now().toString(36) + Math.random().toString(36).substring(2, 6),
      path: normalized,
      name: path.basename(normalized),
      addedAt: new Date().toISOString()
    };
    repos.push(repo);
    saveRepos(repos);
    appendLog({ repo: repo.name, action: 'add', message: '添加仓库' });
    res.json(repo);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 删除仓库
app.delete('/api/repos/:id', (req, res) => {
  try {
    let repos = loadRepos();
    const repo = repos.find(r => r.id === req.params.id);
    if (!repo) return res.status(404).json({ error: '仓库不存在' });
    repos = repos.filter(r => r.id !== req.params.id);
    saveRepos(repos);
    appendLog({ repo: repo.name, action: 'remove', message: '移除仓库' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 扫描目录
app.post('/api/repos/scan', (req, res) => {
  try {
    const { dir } = req.body;
    if (!dir || !fs.existsSync(dir)) return res.status(400).json({ error: '目录不存在' });
    const found = scanForGitRepos(path.resolve(dir));
    const repos = loadRepos();
    const added = [];
    for (const p of found) {
      if (repos.find(r => r.path === p)) continue;
      const repo = {
        id: Date.now().toString(36) + Math.random().toString(36).substring(2, 6),
        path: p,
        name: path.basename(p),
        addedAt: new Date().toISOString()
      };
      repos.push(repo);
      added.push(repo);
    }
    saveRepos(repos);
    appendLog({ action: 'scan', message: `扫描 ${dir}，发现 ${found.length} 个仓库，新增 ${added.length} 个` });
    res.json({ total: found.length, added: added.map(r => r.name) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── API: 工作区状态 ───

// 获取详细状态
app.get('/api/repos/:id/status', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const git = simpleGit(repoPath);
    const status = await git.status();
    const branch = await git.revparse(['--abbrev-ref', 'HEAD']).catch(() => '');
    const log = await git.log({ maxCount: 1 }).catch(() => ({ latest: null }));
    res.json({
      branch: branch.trim() || '尚未提交',
      current: status.current,
      tracking: status.tracking,
      ahead: status.ahead || 0,
      behind: status.behind || 0,
      staged: status.staged,
      modified: status.modified,
      deleted: status.deleted,
      created: status.created,
      not_added: status.not_added,
      conflicted: status.conflicted || [],
      renamed: status.renamed || [],
      lastCommit: log.latest ? {
        hash: log.latest.hash.substring(0, 7),
        message: log.latest.message,
        date: log.latest.date,
        author: log.latest.author_name
      } : null,
      isClean: status.isClean()
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── 批量分片工具（防止命令行参数过长 ENAMETOOLONG）───
const MAX_ARG_LEN = 7000; // Windows cmd.exe 上限 8191，留安全余量
async function batchFiles(files, fn) {
  const chunks = [];
  let cur = [];
  let curLen = 0;
  for (const f of files) {
    const need = f.length + 1; // +1 是空格或空字符串开头
    if (cur.length > 0 && curLen + need > MAX_ARG_LEN) {
      chunks.push(cur);
      cur = [f];
      curLen = f.length;
    } else {
      cur.push(f);
      curLen += need;
    }
  }
  if (cur.length > 0) chunks.push(cur);
  for (let i = 0; i < chunks.length; i++) {
    await fn(chunks[i]);
    console.log(`  batch ${i + 1}/${chunks.length}: ${chunks[i].length} files`);
  }
  return chunks.length;
}

// ─── API: 文件操作 ───

// 暂存文件
app.post('/api/repos/:id/stage', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { files } = req.body;
    if (!files || files.length === 0) return res.status(400).json({ error: '请指定文件' });
    const git = simpleGit(repoPath);
    const batches = await batchFiles(files, chunk => git.add(chunk));
    appendLog({ repo: path.basename(repoPath), action: 'stage', message: `暂存 ${files.length} 个文件${batches > 1 ? ` (分 ${batches} 批)` : ''}` });
    res.json({ ok: true, batches });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 取消暂存
app.post('/api/repos/:id/unstage', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { files } = req.body;
    const git = simpleGit(repoPath);
    if (files && files.length > 0) {
      const batches = await batchFiles(files, chunk => git.reset(['HEAD', '--', ...chunk]));
      appendLog({ repo: path.basename(repoPath), action: 'unstage', message: `取消暂存 ${files.length} 个文件${batches > 1 ? ` (分 ${batches} 批)` : ''}` });
      res.json({ ok: true, batches });
    } else {
      // 全部取消暂存
      await git.reset(['HEAD']);
      appendLog({ repo: path.basename(repoPath), action: 'unstage', message: '取消全部暂存' });
      res.json({ ok: true });
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 撤销修改
app.post('/api/repos/:id/discard', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { files } = req.body;
    if (!files || files.length === 0) return res.status(400).json({ error: '请指定文件' });
    const git = simpleGit(repoPath);
    const batches = await batchFiles(files, chunk => git.checkout(chunk));
    appendLog({ repo: path.basename(repoPath), action: 'discard', message: `撤销 ${files.length} 个文件的修改${batches > 1 ? ` (分 ${batches} 批)` : ''}` });
    res.json({ ok: true, batches });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 获取文件差异
app.get('/api/repos/:id/diff', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { file, staged, cached } = req.query;
    const git = simpleGit(repoPath);
    const args = [];
    if (staged === 'true' || cached === 'true') args.push('--cached');
    if (file) args.push('--', file);
    const diff = await git.diff(args);
    res.json({ diff: diff || '(无差异)' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 提交
app.post('/api/repos/:id/commit', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { message, files } = req.body;
    if (!message) return res.status(400).json({ error: '请输入提交信息' });
    const git = simpleGit(repoPath);
    if (files && files.length > 0) {
      await git.commit(message, files);
    } else {
      await git.commit(message);
    }
    appendLog({ repo: path.basename(repoPath), action: 'commit', message: `提交: ${message}` });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── API: 提交历史 ───

app.get('/api/repos/:id/log', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { skip = 0, maxCount = 50, search, author, file } = req.query;
    const git = simpleGit(repoPath);
    const opts = { maxCount: parseInt(maxCount) };
    if (file) opts.file = file;
    const log = await git.log(opts).catch(() => ({ all: [] }));
    let entries = log.all;
    if (search) {
      const q = search.toLowerCase();
      entries = entries.filter(e => e.message.toLowerCase().includes(q));
    }
    if (author) {
      const a = author.toLowerCase();
      entries = entries.filter(e => e.author_name.toLowerCase().includes(a) || e.author_email.toLowerCase().includes(a));
    }
    const total = entries.length;
    entries = entries.slice(parseInt(skip), parseInt(skip) + parseInt(maxCount));
    res.json({
      total,
      commits: entries.map(e => ({
        hash: e.hash,
        shortHash: e.hash.substring(0, 7),
        message: e.message,
        author: e.author_name,
        email: e.author_email,
        date: e.date,
        refs: e.refs || ''
      }))
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 提交详情 diff
app.get('/api/repos/:id/commit/:hash/diff', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const git = simpleGit(repoPath);
    const diff = await git.show([req.params.hash, '--format=']);
    // 获取该提交的文件列表
    const show = await git.show([req.params.hash, '--stat', '--format=%H%n%s%n%an%n%ae%n%aI']);
    res.json({ diff, show });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 文件历史树
app.get('/api/repos/:id/tree', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { ref = 'HEAD', dir: subDir = '' } = req.query;
    const git = simpleGit(repoPath);
    const target = ref + (subDir ? ':' + subDir : '');
    try {
      const raw = await git.raw(['ls-tree', '-l', target]);
      const lines = raw.trim().split('\n').filter(Boolean);
      const items = lines.map(line => {
        const parts = line.split(/\s+/);
        const mode = parts[0];
        const type = parts[1];
        const hash = parts[2];
        const size = parseInt(parts[3]) || 0;
        const name = parts.slice(4).join(' ');
        return { mode, type, hash, size, name, isDir: type === 'tree' };
      });
      res.json(items);
    } catch (e) {
      // 如果是文件，显示内容
      const raw = await git.raw(['show', target]);
      res.json({ isFile: true, content: raw });
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── API: 分支管理 ───

app.get('/api/repos/:id/branches', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const git = simpleGit(repoPath);
    const branchSummary = await git.branch(['-a', '-v']);
    const current = branchSummary.current;
    const branches = Object.values(branchSummary.branches).map(b => ({
      name: b.name.replace(/^remotes\//, ''),
      fullName: b.name,
      isRemote: b.name.startsWith('remotes/'),
      isCurrent: b.name === current || (b.name === 'remotes/' + current) || b.name.endsWith('/' + current),
      commit: b.commit ? b.commit.substring(0, 7) : '',
      label: b.label || ''
    }));
    res.json({ current, branches });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/repos/:id/branches', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { name, from } = req.body;
    if (!name) return res.status(400).json({ error: '请输入分支名' });
    const git = simpleGit(repoPath);
    const args = [name];
    if (from) args.push(from);
    await git.branch(args);
    appendLog({ repo: path.basename(repoPath), action: 'create-branch', message: `创建分支 ${name}` });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/repos/:id/branches/:name', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { remote, force } = req.query;
    const git = simpleGit(repoPath);
    const args = [];
    if (force === 'true') args.push('--force');
    if (remote === 'true') {
      // 删除远程分支
      const parts = req.params.name.split('/');
      const remoteName = parts[0];
      const branchName = parts.slice(1).join('/');
      await git.push(remoteName, ':' + branchName);
    } else {
      args.push('-d');
      args.push(req.params.name);
      await git.branch(args);
    }
    appendLog({ repo: path.basename(repoPath), action: 'delete-branch', message: `删除分支 ${req.params.name}` });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/repos/:id/checkout', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { branch, createNew } = req.body;
    if (!branch) return res.status(400).json({ error: '请指定分支' });
    const git = simpleGit(repoPath);
    if (createNew) {
      await git.checkoutLocalBranch(branch);
    } else {
      await git.checkout(branch);
    }
    appendLog({ repo: path.basename(repoPath), action: 'checkout', message: `切换到 ${branch}` });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/repos/:id/merge', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { branch, message } = req.body;
    if (!branch) return res.status(400).json({ error: '请指定要合并的分支' });
    const git = simpleGit(repoPath);
    const opts = message ? ['--no-ff', '-m', message] : [];
    const result = await git.merge([branch, ...opts]);
    appendLog({ repo: path.basename(repoPath), action: 'merge', message: `合并 ${branch}` });
    res.json({ result: result.summary || result });
  } catch (e) {
    res.status(409).json({ error: e.message, conflict: true });
  }
});

// 分支对比
app.get('/api/repos/:id/compare', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { base, target } = req.query;
    if (!base || !target) return res.status(400).json({ error: '请指定基准分支和目标分支' });
    const git = simpleGit(repoPath);
    const diff = await git.diff([`${base}...${target}`]);
    const log = await git.log({ from: target, to: base, symmetric: false });
    res.json({ diff, commits: log.all.map(e => ({
      hash: e.hash.substring(0, 7),
      message: e.message,
      author: e.author_name,
      date: e.date
    })) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── API: 远程操作 ───

app.get('/api/repos/:id/remotes', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const git = simpleGit(repoPath);
    const remotes = await git.getRemotes(true);
    res.json(remotes);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/repos/:id/remotes', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { name, url } = req.body;
    if (!name || !url) return res.status(400).json({ error: '请提供名称和 URL' });
    const git = simpleGit(repoPath);
    await git.addRemote(name, url);
    appendLog({ repo: path.basename(repoPath), action: 'add-remote', message: `添加远程 ${name} → ${url}` });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/repos/:id/remotes/:name', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const git = simpleGit(repoPath);
    await git.removeRemote(req.params.name);
    appendLog({ repo: path.basename(repoPath), action: 'remove-remote', message: `删除远程 ${req.params.name}` });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/repos/:id/push', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { remote = 'origin', branch, force, tags } = req.body;
    const git = simpleGit(repoPath);
    const currentBranch = branch || (await git.revparse(['--abbrev-ref', 'HEAD'])).trim();
    const args = ['-u', remote, currentBranch];
    if (force) args.push('--force');
    if (tags) args.push('--tags');
    const result = await git.push(args);
    appendLog({ repo: path.basename(repoPath), action: 'push', message: `推送到 ${remote}${branch ? ' ' + branch : ''}` });
    res.json({ ok: true, result });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/repos/:id/pull', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { remote = 'origin', branch, rebase } = req.body;
    const git = simpleGit(repoPath);
    const args = [remote];
    if (branch) args.push(branch);
    if (rebase) args.push('--rebase');
    const result = await git.pull(...args);
    appendLog({ repo: path.basename(repoPath), action: 'pull', message: `拉取 ${remote}${branch ? ' ' + branch : ''}` });
    res.json({ ok: true, result: result.summary || result });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/repos/:id/fetch', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { remote = 'origin', prune } = req.body;
    const git = simpleGit(repoPath);
    const args = [remote];
    if (prune) args.push('--prune');
    const result = await git.fetch(...args);
    appendLog({ repo: path.basename(repoPath), action: 'fetch', message: `获取 ${remote}` });
    res.json({ ok: true, result });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── API: 标签管理 ───

app.get('/api/repos/:id/tags', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const git = simpleGit(repoPath);
    const tags = await git.tags();
    res.json(tags.all.map(name => ({ name })));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/repos/:id/tags', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { name, message, ref } = req.body;
    if (!name) return res.status(400).json({ error: '请输入标签名' });
    const git = simpleGit(repoPath);
    if (message) {
      await git.addAnnotatedTag(name, message, ref);
    } else {
      await git.addTag(name);
    }
    appendLog({ repo: path.basename(repoPath), action: 'tag', message: `创建标签 ${name}` });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/repos/:id/tags/:name', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const git = simpleGit(repoPath);
    await git.tag(['-d', req.params.name]);
    appendLog({ repo: path.basename(repoPath), action: 'delete-tag', message: `删除标签 ${req.params.name}` });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── API: 储藏管理 ───

app.get('/api/repos/:id/stash', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const git = simpleGit(repoPath);
    const list = await git.stashList();
    res.json(list.all.map((s, i) => ({
      index: s.index,
      message: s.message,
      date: s.date,
      branch: (s.message || '').includes('On ') ? s.message.split('On ')[1]?.split(':')[0]?.trim() : ''
    })));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/repos/:id/stash', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { message, includeUntracked } = req.body;
    const git = simpleGit(repoPath);
    const args = ['push'];
    if (message) args.push('-m', message);
    if (includeUntracked) args.push('--include-untracked');
    await git.stash(args);
    appendLog({ repo: path.basename(repoPath), action: 'stash', message: message || '储藏工作区' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/repos/:id/stash/apply', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { index, pop } = req.body;
    const git = simpleGit(repoPath);
    const args = [];
    if (index !== undefined) args.push(`stash@{${index}}`);
    if (pop) {
      await git.stash(['pop', ...args]);
    } else {
      await git.stash(['apply', ...args]);
    }
    appendLog({ repo: path.basename(repoPath), action: pop ? 'stash-pop' : 'stash-apply', message: `应用储藏 stash@{${index || 0}}` });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/repos/:id/stash/:index', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const git = simpleGit(repoPath);
    await git.stash(['drop', `stash@{${req.params.index}}`]);
    appendLog({ repo: path.basename(repoPath), action: 'stash-drop', message: `删除储藏 stash@{${req.params.index}}` });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── API: 高级操作 ───

app.post('/api/repos/:id/cherry-pick', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { commits } = req.body;
    if (!commits || commits.length === 0) return res.status(400).json({ error: '请选择提交' });
    const git = simpleGit(repoPath);
    const result = await git.raw(['cherry-pick', ...commits]);
    appendLog({ repo: path.basename(repoPath), action: 'cherry-pick', message: `拣选 ${commits.join(', ')}` });
    res.json({ ok: true, result });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/repos/:id/rebase', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { branch, onto } = req.body;
    if (!branch) return res.status(400).json({ error: '请指定目标分支' });
    const git = simpleGit(repoPath);
    const args = [branch];
    if (onto) args.unshift('--onto', onto);
    const result = await git.rebase(args);
    appendLog({ repo: path.basename(repoPath), action: 'rebase', message: `变基到 ${branch}` });
    res.json({ ok: true, result });
  } catch (e) {
    res.status(409).json({ error: e.message, conflict: true });
  }
});

app.post('/api/repos/:id/reset', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { commit, mode = 'mixed' } = req.body;
    if (!commit) return res.status(400).json({ error: '请指定提交' });
    const git = simpleGit(repoPath);
    const modeMap = { soft: '--soft', mixed: '--mixed', hard: '--hard' };
    await git.reset([modeMap[mode] || '--mixed', commit]);
    appendLog({ repo: path.basename(repoPath), action: 'reset', message: `${mode} reset 到 ${commit}` });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/repos/:id/revert', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { commit } = req.body;
    if (!commit) return res.status(400).json({ error: '请指定要回滚的提交' });
    const git = simpleGit(repoPath);
    const result = await git.revert(commit, { '--no-edit': null });
    appendLog({ repo: path.basename(repoPath), action: 'revert', message: `回滚 ${commit}` });
    res.json({ ok: true, result });
  } catch (e) {
    res.status(409).json({ error: e.message, conflict: true });
  }
});

// ─── API: 子模块 ───

app.get('/api/repos/:id/submodules', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    // Use raw git command via execSync
    const output = execSync('git submodule status', { cwd: repoPath, encoding: 'utf-8' }).trim();
    const modules = output ? output.split('\n').map(line => {
      const m = line.trim().match(/^([\s+-])([a-f0-9]+)\s+(.+?)(?:\s+\((.+)\))?$/);
      if (m) return { status: m[1], commit: m[2].substring(0, 7), path: m[3], branch: m[4] || '' };
      return { raw: line };
    }) : [];
    res.json(modules);
  } catch (e) {
    res.json([]);
  }
});

// ─── API: 配置 ───

app.get('/api/repos/:id/config', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const git = simpleGit(repoPath);
    const local = await git.listConfig('local');
    const global = await git.listConfig('global');
    res.json({ local: local.values, global: global.values });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/repos/:id/config', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { key, value, scope = 'local' } = req.body;
    if (!key) return res.status(400).json({ error: '请指定配置项' });
    const git = simpleGit(repoPath);
    await git.addConfig(key, value, false, scope);
    appendLog({ repo: path.basename(repoPath), action: 'config', message: `设置 ${scope}.${key}=${value}` });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// .gitignore
app.get('/api/repos/:id/gitignore', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const p = path.join(repoPath, '.gitignore');
    if (fs.existsSync(p)) {
      res.json({ content: fs.readFileSync(p, 'utf-8') });
    } else {
      res.json({ content: '' });
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/repos/:id/gitignore', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const { content } = req.body;
    const p = path.join(repoPath, '.gitignore');
    fs.writeFileSync(p, content, 'utf-8');
    appendLog({ repo: path.basename(repoPath), action: 'gitignore', message: '编辑 .gitignore' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── API: 批量操作 ───

app.post('/api/repos/batch-fetch', async (req, res) => {
  try {
    const { ids } = req.body;
    const repos = loadRepos();
    const targetRepos = ids ? repos.filter(r => ids.includes(r.id)) : repos;
    const results = [];
    for (const repo of targetRepos) {
      try {
        const git = simpleGit(repo.path);
        await git.fetch();
        results.push({ name: repo.name, ok: true });
      } catch (e) {
        results.push({ name: repo.name, ok: false, error: e.message });
      }
    }
    appendLog({ action: 'batch-fetch', message: `批量获取 ${targetRepos.length} 个仓库` });
    res.json(results);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/repos/batch-pull', async (req, res) => {
  try {
    const { ids } = req.body;
    const repos = loadRepos();
    const targetRepos = ids ? repos.filter(r => ids.includes(r.id)) : repos;
    const results = [];
    for (const repo of targetRepos) {
      try {
        const git = simpleGit(repo.path);
        const result = await git.pull();
        results.push({ name: repo.name, ok: true, summary: result.summary });
      } catch (e) {
        results.push({ name: repo.name, ok: false, error: e.message });
      }
    }
    appendLog({ action: 'batch-pull', message: `批量拉取 ${targetRepos.length} 个仓库` });
    res.json(results);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── API: 在资源管理器中打开 ───

app.post('/api/repos/:id/open-in-explorer', (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    if (!fs.existsSync(repoPath)) return res.status(400).json({ error: '目录不存在' });
    // Windows: use explorer, macOS: open, Linux: xdg-open
    const cmd = process.platform === 'win32' ? `explorer "${repoPath}"` :
                process.platform === 'darwin' ? `open "${repoPath}"` :
                `xdg-open "${repoPath}"`;
    require('child_process').exec(cmd, (err) => {
      if (err) console.error('打开目录失败:', err.message);
    });
    res.json({ ok: true, path: repoPath });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── API: 在 Git 网站中打开 ───

app.get('/api/repos/:id/remote-url', async (req, res) => {
  try {
    const repoPath = getRepoPath(req.params.id);
    if (!repoPath) return res.status(404).json({ error: '仓库不存在' });
    const git = simpleGit(repoPath);
    const remotes = await git.getRemotes(true);
    // 优先 origin，其次第一个 remote
    const origin = remotes.find(r => r.name === 'origin');
    const remote = origin || remotes[0];
    if (!remote) return res.json({ url: null, webUrl: null, message: '该仓库没有远程地址' });
    const rawUrl = remote.refs.fetch || remote.refs.push || '';
    // 转换为 web URL
    let webUrl = convertToWebUrl(rawUrl);
    res.json({ name: remote.name, url: rawUrl, webUrl });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

function convertToWebUrl(gitUrl) {
  // git@github.com:user/repo.git -> https://github.com/user/repo
  // https://github.com/user/repo.git -> https://github.com/user/repo
  // git@gitlab.com:user/repo.git -> https://gitlab.com/user/repo
  // git@gitee.com:user/repo.git -> https://gitee.com/user/repo
  if (!gitUrl) return null;
  let url = gitUrl;
  // SSH 格式: git@host:user/repo.git
  const sshMatch = url.match(/^git@([^:]+):(.+?)(\.git)?$/);
  if (sshMatch) {
    const host = sshMatch[1];
    const repo = sshMatch[2];
    return `https://${host}/${repo}`;
  }
  // HTTPS 格式: https://host/user/repo.git
  const httpsMatch = url.match(/^https?:\/\/([^\/]+\/.+?)(\.git)?$/);
  if (httpsMatch) {
    return `https://${httpsMatch[1]}`;
  }
  // 已经是 web URL
  if (url.match(/^https?:\/\/[^\/]+\/[^\/]+/)) {
    return url.replace(/\.git$/, '');
  }
  return null;
}

// ─── API: 操作日志 ───

app.get('/api/operation-log', (req, res) => {
  try {
    if (fs.existsSync(LOG_FILE)) {
      res.json(JSON.parse(fs.readFileSync(LOG_FILE, 'utf-8')));
    } else {
      res.json([]);
    }
  } catch (e) {
    res.json([]);
  }
});

// ─── 启动服务器 ───

const PORT = process.env.PORT || 3456;
app.listen(PORT, () => {
  console.log(`
  ╔══════════════════════════════════════╗
  ║       🔧 Git Dashboard 已启动       ║
  ║                                    ║
  ║   浏览器打开: http://localhost:${PORT}  ║
  ║                                    ║
  ╚══════════════════════════════════════╝
  `);
});
