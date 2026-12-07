// Types for just the Node features the worker uses, written by hand to avoid an outside package (@types/node).
declare module 'node:child_process' {
  /** tests only: to try signalling a process they started themselves */
  export interface ChildProcess {
    pid?: number
    exitCode: number | null
    signalCode: string | null
    stdout: { once(event: 'data', listener: (chunk: unknown) => void): unknown } | null
    kill(signal: 'SIGKILL'): boolean
    once(event: 'exit', listener: () => void): unknown
  }
  export function spawn(
    file: string,
    args: readonly string[],
    options: { stdio: 'ignore' | readonly ('ignore' | 'pipe')[] }
  ): ChildProcess
  export function execFile(
    file: string,
    args: readonly string[],
    options: { timeout: number; maxBuffer: number; env: Record<string, string | undefined> },
    callback: (
      error: (Error & { code?: number | string; killed?: boolean }) | null,
      stdout: string,
      stderr: string
    ) => void
  ): unknown
}
declare module 'node:fs/promises' {
  interface Stats {
    mtimeMs: number
    mode: number
    /**
     * Inode number. Values above 2^53 (files on the system volume) are rounded and can only be compared with the same rounding of
     * the number lsof gives. Two different files can look equal only when both inodes fall within one rounding step and the
     * link-resolved paths are the same too.
     */
    ino: number
    /** which volume it is on (equal for the same volume) */
    dev: number
    size: number
    isFile(): boolean
    isSymbolicLink(): boolean
    isDirectory(): boolean
  }
  export function readFile(path: string | URL, encoding: 'utf8'): Promise<string>
  export function readFile(path: string): Promise<Uint8Array>
  export function readdir(path: string): Promise<string[]>
  export function writeFile(path: string, data: string | Uint8Array, options: { flag: 'wx' | 'w'; mode?: number }): Promise<void>
  export function rename(from: string, to: string): Promise<void>
  export function unlink(path: string): Promise<void>
  export function stat(path: string): Promise<Stats>
  export function lstat(path: string): Promise<Stats>
  export function realpath(path: string): Promise<string>
  /** flag 1 = fail if it already exists */
  export function copyFile(from: string, to: string, flag: 1): Promise<void>
  export function link(existing: string, path: string): Promise<void>
  /** tests only */
  export function symlink(target: string, path: string): Promise<void>
  export function mkdir(path: string, options?: { recursive: true }): Promise<unknown>
  export function rm(path: string, options: { recursive: true }): Promise<void>
  export function chmod(path: string, mode: number): Promise<void>
  export function mkdtemp(prefix: string): Promise<string>
  export function utimes(path: string, atime: number, mtime: number): Promise<void>
  export function open(path: string, flags: 'r'): Promise<{
    stat(): Promise<{ size: number }>
    read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>
    close(): Promise<void>
  }>
}
declare module 'node:fs' {
  export const realpathSync: { (path: string): string; native(path: string): string }
  export function statSync(path: string): { dev: number; mode: number; isDirectory(): boolean }
  export function readdirSync(path: string): string[]
}
declare module 'node:url' {
  /** file: URL to path; decodes things like %20 */
  export function fileURLToPath(url: URL): string
}
declare module 'node:os' {
  export function homedir(): string
  export function cpus(): { times: { user: number; nice: number; sys: number; idle: number; irq: number } }[]
  export function totalmem(): number
  export function tmpdir(): string
}
declare const process: { env: Record<string, string | undefined>; getuid(): number; pid: number; platform: string; execPath: string }
declare module 'node:crypto' {
  export function createHash(algorithm: 'sha256'): { update(data: string | Uint8Array): { digest(encoding: 'hex'): string } }
}
interface ImportMeta {
  url: string
}
