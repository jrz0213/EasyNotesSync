import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { synchronizeParent } from '../src/parent-sync';

test('a newly staged candidate keeps its index and working versions', async () => {
  const root = await fs.promises.mkdtemp(path.join(tmpdir(), 'ens-stage-race-'));
  const run = async (args: string[], env = {}) => (await promisify(execFile)('git', ['-C', root, ...args], {env: {...process.env, ...env}})).stdout;
  try {
    await run(['init','-b','main']);
    await run(['config','user.name','Test']);
    await run(['config','user.email','t@example.invalid']);
    await run(['remote','add','origin',root]);
    await fs.promises.mkdir(path.join(root,'vault'));
    const put = (file: string, value: string) => fs.promises.writeFile(path.join(root,'vault', file), value);
    await put('note','base');
    await run(['add','.']); await run(['commit','-m','base']);
    await put('note','staged'); await put('new','allowed');
    let raced = false;
    const git = async (args: string[], env = {}) => {
      if (args.includes('fetch')) throw new Error('stop after commit');
      if (args.includes('commit')) {
        await assert.rejects(run(['add','vault/note']), /index\.lock/);
      }
      const result = await run(args, env);
      if (!raced && args.includes('status')) {
        raced = true;
        await run(['add','vault/note']); await put('note','working');
      }
      return result;
    };
    await assert.rejects(synchronizeParent(git,fs,path,root,{branch:'main',remote:'origin',remoteBranch:'main',url:root,prefix:'vault'},false,'sync',{name:'T',email:'t@example.invalid'},()=>true,()=>{}), /stop after commit/);
    assert.equal(await run(['show','HEAD:vault/new']), 'allowed');
    assert.equal(await run(['show','HEAD:vault/note']), 'base');
    assert.equal(await run(['show',':vault/note']), 'staged');
    assert.equal(await fs.promises.readFile(path.join(root,'vault/note'),'utf8'), 'working');
  } finally { await fs.promises.rm(root,{recursive:true,force:true}); }
});

test('a failed index publication restores the branch and preserves the original index', async () => {
  const root = await fs.promises.mkdtemp(path.join(tmpdir(), 'ens-index-fail-'));
  const run = async (args: string[], env = {}) => (await promisify(execFile)('git', ['-C',root,...args], {env:{...process.env,...env}})).stdout;
  try {
    await run(['init','-b','main']);
    await run(['config','user.name','Test']);
    await run(['config','user.email','t@example.invalid']);
    await run(['remote','add','origin',root]);
    await fs.promises.mkdir(path.join(root,'vault'));
    const note = path.join(root,'vault','note');
    await fs.promises.writeFile(note,'base');
    await run(['add','.']); await run(['commit','-m','base']);
    const original = await run(['rev-parse','HEAD']);
    await fs.promises.writeFile(note,'edit');
    const nativeFs = {...fs, promises: {...fs.promises, rename: async () => { throw new Error('publication failed'); }}} as typeof fs;
    await assert.rejects(synchronizeParent(run,nativeFs,path,root,{branch:'main',remote:'origin',remoteBranch:'main',url:root,prefix:'vault'},false,'sync',{name:'T',email:'t@example.invalid'},()=>true,()=>{}), /publication failed/);
    assert.equal(await run(['rev-parse','HEAD']), original);
    assert.equal(await run(['show',':vault/note']), 'base');
    assert.equal(await fs.promises.readFile(note,'utf8'), 'edit');
    assert.equal(fs.existsSync(path.join(root,'.git','index.lock')),false);
  } finally { await fs.promises.rm(root,{recursive:true,force:true}); }
});

for (const failure of ['uncertain commit','rollback failed']) test('keeps recovery index when ' + failure, async () => {
  const root = await fs.promises.mkdtemp(path.join(tmpdir(), 'ens-index-recover-'));
  const run = async (args: string[], env = {}) => (await promisify(execFile)('git', ['-C',root,...args], {env:{...process.env,...env}})).stdout;
  try {
    await run(['init','-b','main']);
    await run(['config','user.name','Test']); await run(['config','user.email','t@example.invalid']);
    await run(['remote','add','origin',root]);
    await fs.promises.mkdir(path.join(root,'vault'));
    const note = path.join(root,'vault','note');
    await fs.promises.writeFile(note,'base'); await run(['add','.']); await run(['commit','-m','base']);
    await fs.promises.writeFile(note,'edit');
    const git = async (args: string[], env = {}) => {
      if (failure === 'rollback failed' && args[0] === 'update-ref') throw new Error(failure);
      const result = await run(args,env);
      if (failure === 'uncertain commit' && args.includes('commit')) throw new Error(failure);
      return result;
    };
    const nativeFs = failure === 'uncertain commit' ? fs : {...fs, promises: {...fs.promises, rename: async () => { throw new Error('publication failed'); }}} as typeof fs;
    await assert.rejects(synchronizeParent(git,nativeFs,path,root,{branch:'main',remote:'origin',remoteBranch:'main',url:root,prefix:'vault'},false,'sync',{name:'T',email:'t@example.invalid'},()=>true,()=>{}), /index\.lock/);
    assert.equal(await run(['show','HEAD:vault/note']), 'edit');
    assert.equal(await run(['show',':vault/note']), 'base');
    assert.equal(await run(['show',':vault/note'],{GIT_INDEX_FILE:path.join(root,'.git','index.lock')}), 'edit');
  } finally { await fs.promises.rm(root,{recursive:true,force:true}); }
});
