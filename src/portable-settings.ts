import type { Settings } from './engine';
import { migrateRule, type StorageRule } from './routing';

export const settingsFilename = 'EasyNotesSync.settings.json';
export const settingsFileLimit = 1024 * 1024;
export function checkSettingsFileSize(bytes: number) {
  if (bytes > settingsFileLimit) throw new Error('本插件配置 JSON 超过 1 MiB 上限');
}

export async function readPortableResource(url: string, size: number) {
  checkSettingsFileSize(size);
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`无法流式读取“${settingsFilename}”`);
  }
  const bytes = new Uint8Array(size);
  const reader = response.body.getReader();
  let offset = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if (part.value.length > size - offset) throw new Error(`“${settingsFilename}”在读取期间发生变化`);
      bytes.set(part.value, offset);
      offset += part.value.length;
    }
    if (offset !== size) throw new Error(`“${settingsFilename}”在读取期间发生变化`);
    return bytes;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

const numbers = {
  intervalMinutes: [1, 10080], startupDelaySeconds: [0, 86400], nativePackThreads: [1, 4],
  transferConcurrency: [1, 3], syncReadMiBPerSecond: [0, 256], retryDelayMinutes: [1, 1440],
  refreshIntervalSeconds: [0.1, 60], historyCleanupDays: [1, 365], historyCleanupKeep: [1, 10000],
  gitPreviewLimitMiB: [0, Number.MAX_SAFE_INTEGER], lfsThresholdMB: [Number.MIN_VALUE, 100],
  routingMarginMB: [0, 100], quarkChunkThresholdMB: [1, 100], storageChunkMB: [1, 100], cloudHashLimitMiB: [1, 100000],
} as const;
const booleans = ['autoSync', 'syncOnOpen', 'gitPreviewFollowRules', 'lfs', 'quarkChunkEnabled', 'storageChunkEnabled', 'verifyLargeCloudChanges'] as const;
const strings = ['commitTemplate', 'diffExtensions'] as const;
const keys = [...Object.keys(numbers), ...booleans, ...strings, 'storageRules'] as (keyof Settings)[];
interface PortableSettings { plugin: 'easynotessync'; version: 1; language: 'zh' | 'en'; settings: Partial<Settings>; resetToDefault?: (keyof Settings)[] }
const invalid = () => new Error('本插件配置 JSON 格式或数值无效');

export function portableSettings(language: unknown, input: Partial<Settings>): PortableSettings {
  if ((language !== 'zh' && language !== 'en') || !input || typeof input !== 'object' ||
    typeof input.autoSync !== 'boolean' || !Number.isInteger(input.intervalMinutes)) throw invalid();
  const settings: Partial<Settings> = {};
  for (const [key, [min, max]] of Object.entries(numbers)) {
    const value = input[key as keyof typeof numbers];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max ||
      (!['routingMarginMB', 'lfsThresholdMB', 'refreshIntervalSeconds'].includes(key) && !Number.isInteger(value))) throw invalid();
    settings[key as keyof typeof numbers] = value;
  }
  for (const key of booleans) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') throw invalid();
    settings[key] = value;
  }
  if (input.commitTemplate !== undefined) {
    if (typeof input.commitTemplate !== 'string' || input.commitTemplate.length > 200 || /[\r\n]/.test(input.commitTemplate)) throw invalid();
    settings.commitTemplate = input.commitTemplate;
  }
  if (input.diffExtensions !== undefined) {
    if (typeof input.diffExtensions !== 'string' || input.diffExtensions.length > 2000 || /[\r\n]/.test(input.diffExtensions)) throw invalid();
    settings.diffExtensions = input.diffExtensions;
  }
  if (input.storageRules !== undefined) {
    if (!Array.isArray(input.storageRules)) throw invalid();
    const ids = new Set<string>();
    settings.storageRules = input.storageRules.map((rule: StorageRule) => {
      const { id, name, pattern, enabled, channel, sizeCondition } = migrateRule(rule);
      if (ids.has(id)) throw invalid();
      ids.add(id);
      return { id, name, pattern, enabled, channel, sizeCondition };
    });
  }
  return { plugin: 'easynotessync', version: 1, language, settings };
}
export function readPortable(value: unknown) {
  const data = value as PortableSettings | null;
  if (data?.plugin !== 'easynotessync' || data.version !== 1) throw invalid();
  const next = portableSettings(data.language, data.settings);
  if (data.resetToDefault !== undefined) {
    if (!Array.isArray(data.resetToDefault) || data.resetToDefault.some(key => !keys.includes(key) || Object.hasOwn(next.settings, key))) throw invalid();
    next.resetToDefault = [...new Set(data.resetToDefault)];
  }
  return next;
}
export function exportPortableSettings(language: unknown, settings: Settings): PortableSettings {
  const next = portableSettings(language, settings);
  next.resetToDefault = keys.filter(key => !Object.hasOwn(next.settings, key));
  return next;
}
export function parsePortable(json: string) {
  let value: unknown;
  try { value = JSON.parse(json.replace(/^\uFEFF/, '')); }
  catch { throw invalid(); }
  if (value && typeof value === 'object' && 'version' in value && value.version === 1 &&
    'objects' in value && Array.isArray(value.objects)) throw new Error('这是配置备份包，请使用「导入配置」');
  return readPortable(value);
}
export function applyPortable(current: Settings, portable: PortableSettings) {
  const updated = { ...current };
  for (const key of portable.resetToDefault ?? []) delete updated[key];
  return Object.assign(updated, portable.settings);
}
