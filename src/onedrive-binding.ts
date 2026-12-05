import type { Request } from './network';
import type { Storage } from './storage';
import { hash } from './storage';
import type { Transfers } from './transfers';
import type { OneDrive } from './onedrive';
import { OneDriveDrive } from './onedrive-drive';
import { OneDriveResumableUpload } from './onedrive-resume';
import { CloudSync } from './cloud';

export interface OneDriveConnection {
  provider: string; clientId: string; driveId: string; folderId: string; folderName: string;
}
interface Options {
  readConnection: () => OneDriveConnection | null;
  api: OneDrive; storage: Storage; transfers: Transfers;
  secrets: { getSecret(key: string): string | null; setSecret(key: string, value: string): Promise<void> };
  request: Request; ranges: (size: number) => Request; candidates: () => Promise<string[]>;
  checkpoint: () => Promise<void>; protectedPath: (path: string) => boolean;
}

/** Builds a connection-scoped adapter. This factory is not enabled in settings yet. */
export async function createOneDriveBinding(options: Options) {
  const selected = options.readConnection();
  if (!selected || selected.provider !== 'onedrive' || !selected.clientId || !selected.driveId || !selected.folderId)
    throw new Error('请先连接 OneDrive 并选择目录');
  const connection = { ...selected };
  const assertConnection = () => {
    const current = options.readConnection();
    if (!current || current.provider !== 'onedrive' || current.clientId !== connection.clientId
      || current.driveId !== connection.driveId || current.folderId !== connection.folderId) throw new Error('网盘连接已变化，请重试');
  };
  assertConnection();
  const identity = await hash(new TextEncoder().encode(JSON.stringify(['onedrive', connection.driveId, connection.folderId])));
  assertConnection();
  const upload = new OneDriveResumableUpload(options.request, options.secrets,
    (parent, name) => options.api.createUploadSession(parent, name));
  const drive = new OneDriveDrive(options.api, options.storage, connection.folderId, connection.driveId, upload, options.ranges,
    options.checkpoint, assertConnection);
  const cloud = new CloudSync(options.storage, drive, `.easy-github/cloud/${identity}.json`, options.candidates, options.transfers,
    `OneDrive / ${connection.folderName}`, identity, options.protectedPath);
  return { identity, drive, cloud };
}
