import { Buffer } from 'buffer';

const iterations = 310_000;
const maxPackage = 24 * 1024 * 1024;
const encoder = new TextEncoder();

async function keyFor(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: new Uint8Array(salt), iterations }, material,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function encryptBackup(bytes: Uint8Array, password: string): Promise<Uint8Array> {
  if (!password) throw new Error('请输入备份密码');
  if (bytes.length > maxPackage) throw new Error('配置包过大');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await keyFor(password, salt), new Uint8Array(bytes));
  return encoder.encode(JSON.stringify({ format: 'easynotessync-encrypted-backup', version: 1,
    salt: Buffer.from(salt).toString('base64'), iv: Buffer.from(iv).toString('base64'), data: Buffer.from(ciphertext).toString('base64') }));
}

export function isEncryptedBackup(bytes: Uint8Array): boolean {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))?.format === 'easynotessync-encrypted-backup'; }
  catch { return false; }
}

export async function decryptBackup(bytes: Uint8Array, password: string): Promise<Uint8Array> {
  if (!password) throw new Error('请输入备份密码');
  if (bytes.length > maxPackage * 2) throw new Error('配置包过大');
  let pack: { format?: unknown; version?: unknown; salt?: unknown; iv?: unknown; data?: unknown };
  try { pack = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw new Error('加密配置包格式有误'); }
  const decode = (value: unknown) => {
    if (typeof value !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw new Error('加密配置包格式有误');
    return new Uint8Array(Buffer.from(value, 'base64'));
  };
  if (!pack || pack.format !== 'easynotessync-encrypted-backup' || pack.version !== 1) throw new Error('加密配置包格式有误');
  const salt = decode(pack.salt), iv = decode(pack.iv), data = decode(pack.data);
  if (salt.length !== 16 || iv.length !== 12 || data.length < 16 || data.length > maxPackage + 16) throw new Error('加密配置包格式有误');
  try { return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await keyFor(password, salt), data)); }
  catch { throw new Error('密码不正确或备份已损坏'); }
}
