import type { CloudDrive } from './cloud';
import { hash } from './storage';
import { migrateRule, type StorageRule } from './routing';
export interface SharedSettings { version: 1 | 2 | 3 | 4; intervalMinutes: number; autoSync: boolean; rules: StorageRule[] }
interface Publication { id: string; parents: string[]; config: string; plugin: Record<string, string> }
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
async function object(drive: CloudDrive, oid: string) {
  if (!/^[a-f0-9]{64}$/.test(oid)) throw new Error('云配置校验值有误');
  const bytes = await drive.download(`objects/${oid}`);
  if (await hash(bytes) !== oid) throw new Error('云配置内容校验失败'); return bytes;
}
async function publications(drive: CloudDrive) {
  const rows: Publication[] = [];
  for (const key of await drive.list('bootstrap')) {
    const row = JSON.parse(new TextDecoder().decode(await drive.download(key))) as Publication;
    if (!row || typeof row.id !== 'string' || !Array.isArray(row.parents)) throw new Error('云配置版本记录有误');
    rows.push(row);
  }
  return rows;
}
export async function publishSettings(drive: CloudDrive, config: SharedSettings, plugin: Record<string, Uint8Array>) {
  const safe: SharedSettings = { version: 4, intervalMinutes: config.intervalMinutes, autoSync: config.autoSync,
    rules: config.rules.map(migrateRule).map(rule => ({ id: rule.id, name: rule.name, pattern: rule.pattern, enabled: rule.enabled, channel: rule.channel,
      sizeCondition: rule.sizeCondition })) };
  const configBytes = encode(safe); const configHash = await hash(configBytes); await drive.upload(`objects/${configHash}`, configBytes);
  const files: Record<string, string> = {};
  for (const name of ['main.js', 'styles.css', 'manifest.json']) {
    if (!plugin[name]) throw new Error('插件发行文件不完整');
    const oid = await hash(plugin[name]); await drive.upload(`objects/${oid}`, plugin[name]); files[name] = oid;
  }
  const previous = await publications(drive); const id = crypto.randomUUID();
  await drive.upload(`bootstrap/${id}`, encode({ id, parents: previous.map(item => item.id), config: configHash, plugin: files }));
}
export async function readSettings(drive: CloudDrive) {
  const rows = await publications(drive); if (!rows.length) return null;
  const parents = new Set(rows.flatMap(row => row.parents)); const heads = rows.filter(row => !parents.has(row.id));
  if (heads.length !== 1) throw new Error('云配置存在多个并发版本，请先明确保留的配置');
  const head = heads[0];
  const config = JSON.parse(new TextDecoder().decode(await object(drive, head.config))) as SharedSettings;
  if ([1, 2, 3].includes(config.version)) throw new Error('旧版云配置使用正则规则，请重新发布 Glob 配置后再导入');
  if (config.version !== 4 || !Array.isArray(config.rules) || !Number.isInteger(config.intervalMinutes) || config.intervalMinutes < 1 || config.intervalMinutes > 10080 || typeof config.autoSync !== 'boolean') throw new Error('云配置版本或内容不受支持');
  config.rules = config.rules.map(migrateRule);
  const files: Record<string, Uint8Array> = {};
  files['manifest.json'] = await object(drive, head.plugin['manifest.json']);
  const manifest = JSON.parse(new TextDecoder().decode(files['manifest.json']));
  if (!['easynotessync', 'easy-github'].includes(manifest.id) || typeof manifest.version !== 'string') throw new Error('云端插件包身份不匹配');
  for (const name of ['main.js', 'styles.css']) files[name] = await object(drive, head.plugin[name]);
  return { id: head.id, config, files, pluginVersion: manifest.version as string };
}
