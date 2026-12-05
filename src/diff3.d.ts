declare module 'diff3' {
  export default function merge<T>(ours: T[], base: T[], theirs: T[]): Array<{
    ok?: T[]; conflict?: { a: T[]; o: T[]; b: T[]; aIndex: number; oIndex: number; bIndex: number };
  }>;
}
