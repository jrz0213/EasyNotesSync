import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diagnostic, setLanguage, tr, trf } from '../src/i18n';
import { redact } from '../src/diagnostics';

test('sync status and nested exclusion errors follow the selected language', () => {
  try {
    setLanguage('en');
    assert.equal(tr('正在下载附件（45 MB）'), 'Downloading attachment (45 MB)');
    assert.equal(tr('正在上传附件（1.5 MB）'), 'Uploading attachment (1.5 MB)');
    assert.equal(tr('已接入本地 Git 仓库'), 'Local Git repository connected');
    assert.equal(tr('Git 忽略更新失败 · 分支名称格式不正确'), 'Failed to update Git exclusions · Invalid branch name.');
    assert.equal(diagnostic('本机忽略规则已处理，共享 .gitignore 更新失败 · Git 忽略文件发生变化，请重试'),
      'Local exclusions processed. Failed to update shared .gitignore · The Git exclusion file changed. Try again.');
    const safe = diagnostic(redact('failed https://example.com/?token=secret Bearer hidden-token'));
    assert.equal(safe, 'failed [URL hidden] [authorization hidden]');
    assert.doesNotMatch(safe, /secret|hidden-token/);
    assert.equal(diagnostic('应用退出时同步尚未完成，可以重试'), 'Sync was interrupted when the app closed. You can retry.');
    assert.equal(tr('接收网盘迁回 Git 的文件'), 'Receive a file moved from cloud storage to Git');
    assert.equal(diagnostic('迁移路径已有暂存内容，请先处理'), 'The migration path already has staged changes. Review those changes first.');
    assert.equal(diagnostic('Git 交接状态需要人工确认。已保留暂存区文件 .git/index.lock'),
      'The Git handoff needs review. The pending index was kept at .git/index.lock.');
    setLanguage('zh');
    assert.equal(tr('Git 忽略更新失败 · 分支名称格式不正确'), 'Git 忽略更新失败 · 分支名称格式不正确');
  } finally { setLanguage('zh'); }
});

test('parent merge warnings keep paths intact in both languages', () => {
  const file = 'vault/笔记/new.md';
  const collision = '合并可能覆盖本机未跟踪的文件或目录，请先移到仓库外再同步：' + file;
  try {
    setLanguage('en');
    assert.equal(diagnostic(collision), 'Move this untracked file or folder outside the repository before syncing to prevent it from being overwritten. ' + file);
    assert.equal(diagnostic('远端包含当前规则排除的文件，请检查后继续：' + file),
      'Check this remote file excluded by your storage rules before continuing. ' + file);
    assert.equal(diagnostic('请在 GitHub Desktop 检查特殊文件：' + file), 'Review this special file in GitHub Desktop. ' + file);
    assert.equal(diagnostic('无法确定待合并的提交'), 'Could not identify the commits to merge.');
    assert.match(diagnostic('当前仓库使用稀疏检出或 skip-worktree 标记，请先恢复完整工作区再同步'), /sparse checkout.*skip-worktree/);
    assert.match(diagnostic('Git 暂存区包含 assume-unchanged 标记，请先清除此标记再同步'), /Clear.*assume-unchanged/);
  } finally { setLanguage('zh'); }
  assert.equal(diagnostic(collision), collision);
});

test('cancelled changes message is shown in English', () => {
  try { setLanguage('en'); assert.equal(tr('已取消修改'), 'Changes cancelled'); }
  finally { setLanguage('zh'); }
});

test('Git connection reset is explained without showing the native command', () => {
  const error = "Command failed: git fetch -- [连接地址]\nfatal: unable to access '[连接地址]': Recv failure: Connection was reset\n";
  try {
    assert.equal(diagnostic(error), 'Git 网络连接中断，请检查网络后重试');
    setLanguage('en');
    assert.equal(diagnostic(error), 'The Git network connection was interrupted. Check your connection and try again.');
    assert.match(diagnostic('error: failed to push some refs'), /failed to push/);
  } finally { setLanguage('zh'); }
});

test('Android transport failures identify network trouble without assuming the provider', () => {
  for (const error of ['Request Failed. IOException unexpected end of stream on com.android.okhttp.Address@1234',
    'Request Failed. ConnectException Failed to connect to example.org/192.0.2.1:443']) {
    try {
      assert.equal(diagnostic(error), '网络连接失败，请检查网络后重试');
      setLanguage('en');
      assert.equal(diagnostic(error), 'Check your network connection and try again.');
    } finally { setLanguage('zh'); }
  }
});

test('remote cache label is shown in English', () => {
  try { setLanguage('en'); assert.equal(tr('远程缓存'), 'Remote cache'); }
  finally { setLanguage('zh'); }
});

test('Dropbox connection notice translates the account placeholder', () => {
  try { setLanguage('en'); assert.equal(trf`Dropbox 连接正常 · ${'Alice'}`, 'Dropbox connected · Alice'); }
  finally { setLanguage('zh'); }
});

test('parent repository inspection error is translated with its detail', () => {
  try { setLanguage('en'); assert.equal(trf`上级仓库检查失败：${'Access denied'}`, 'Parent repository check failed: Access denied'); }
  finally { setLanguage('zh'); }
});

test('connected provider heading is translated with the provider name', () => {
  try { setLanguage('en'); assert.equal(trf`${'GitLab'} 已连接`, 'GitLab connected'); }
  finally { setLanguage('zh'); }
});

test('unsupported LFS rule explanation is translated', () => {
  try { setLanguage('en'); assert.equal(tr('此设备不支持 LFS。保存此规则将使用所选的新位置。'), 'LFS is not supported on this device. Saving this rule will use the selected destination.'); }
  finally { setLanguage('zh'); }
});

test('dynamic messages retain their values in Chinese', () => {
  try {
    setLanguage('zh');
    assert.equal(trf`Dropbox 连接正常 · ${'Alice'}`, 'Dropbox 连接正常 · Alice');
    assert.equal(trf`上级仓库检查失败：${'拒绝访问'}`, '上级仓库检查失败：拒绝访问');
    assert.equal(trf`${'GitLab'} 已连接`, 'GitLab 已连接');
  } finally { setLanguage('zh'); }
});
