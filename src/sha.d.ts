declare module 'sha.js' {
  interface Hash { update(bytes: Uint8Array): Hash; digest(encoding: 'hex'): string }
  function createHash(name: 'sha1' | 'sha256'): Hash;
  export = createHash;
}
