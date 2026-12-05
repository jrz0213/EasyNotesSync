import type { InstallGuardInfo } from './storage';
import { TEXT_LIMIT } from './file-io';

export function mobileAttachmentPath(path: string) {
  const name = path.split('/').pop()?.toLowerCase() ?? '';
  return !(['.gitignore', '.gitattributes'].includes(name) || /\.(?:md|markdown|txt|json|ya?ml|css|js|ts|py|csv|tsv|xml|html|htm|log)$/i.test(name));
}

export class MobileAttachmentDecision extends Error {
  constructor(readonly info: InstallGuardInfo) {
    const local = info.backupPath ? `原文件保存在 ${info.backupPath}。` : info.beforeSize === null ? '本机没有原文件。' : '本机原文件未被替换。';
    const downloaded = info.downloadedPath ? `下载副本保存在 ${info.downloadedPath}。` : '此版本要求删除该附件。';
    super(`安卓已暂停自动处理附件“${info.path}”。${local}${downloaded}请在文件管理器中选择保留的版本并处理。`);
  }
}

/** Mobile adapters cannot atomically refuse an existing destination. */
export function mobileAttachmentGuard(info: InstallGuardInfo) {
  if (!mobileAttachmentPath(info.path) && Math.max(info.beforeSize ?? 0, info.afterSize ?? 0) <= TEXT_LIMIT) return;
  throw new MobileAttachmentDecision(info);
}
