import nacl from 'tweetnacl';
import { Buffer } from 'buffer';

function uint32(value: number): Buffer { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(value); return bytes; }
function field(value: string | Uint8Array): Buffer {
  const bytes = typeof value === 'string' ? Buffer.from(value) : Buffer.from(value);
  return Buffer.concat([uint32(bytes.length), bytes]);
}

export function generateKeys(comment: string): { publicKey: string; privateKey: string } {
  const pair = nacl.sign.keyPair();
  const publicBlob = Buffer.concat([field('ssh-ed25519'), field(pair.publicKey)]);
  const check = Buffer.from(crypto.getRandomValues(new Uint8Array(4)));
  let privateBlob = Buffer.concat([check, check, field('ssh-ed25519'), field(pair.publicKey), field(pair.secretKey), field(comment)]);
  const padding = 8 - privateBlob.length % 8;
  privateBlob = Buffer.concat([privateBlob, Buffer.from(Array.from({ length: padding }, (_, index) => index + 1))]);
  const bytes = Buffer.concat([Buffer.from('openssh-key-v1\0'), field('none'), field('none'), field(''), uint32(1), field(publicBlob), field(privateBlob)]);
  return {
    publicKey: `ssh-ed25519 ${publicBlob.toString('base64')} ${comment.replace(/[\r\n]/g, '')}`,
    privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${bytes.toString('base64').match(/.{1,70}/g)!.join('\n')}\n-----END OPENSSH PRIVATE KEY-----\n`,
  };
}
