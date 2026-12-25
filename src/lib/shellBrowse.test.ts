// @ts-nocheck -- runs under Node in vitest (uses node: modules the app tsconfig does not type)
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('expo-crypto', () => ({ randomUUID: () => '00000000-0000-0000-0000-000000000000' }));
const { extractFenced, listScript, parseListing, shq } = await import('./shellBrowse');

// Runs the exact script the app sends, in a real POSIX shell, with nasty folder names.
describe('shell folder listing', () => {
  const root = mkdtempSync(join(tmpdir(), 'dshpick-'));
  for (const n of ['src', 'My Docs', "it's", '.hidden', 'tab\there', 'ünïcode', 'new\nline']) mkdirSync(join(root, n));
  writeFileSync(join(root, 'file.txt'), 'x');
  const run = (path: string) => execFileSync('sh', ['-c', listScript(path, 'DSHPKtest')], { encoding: 'utf8' });

  it('lists only folders, hidden included, with exact names', () => {
    const fenced = extractFenced(`noise\x1b[32m$ \x1b[0m\r\n${run(root)}`, 'DSHPKtest')!;
    expect(fenced.code).toBe(0);
    const l = parseListing(fenced.body, '/home/x');
    expect(l.entries.map(e => e.name).sort()).toEqual(['.hidden', 'My Docs', "it's", 'new\nline', 'src', 'tab\there', 'ünïcode'].sort());
    expect(l.entries.find(e => e.name === '.hidden')?.hidden).toBe(true);
    expect(l.entries.every(e => e.path.startsWith(l.path + '/'))).toBe(true);
  });
  it('reports a missing folder with code 3', () => {
    expect(extractFenced(run(join(root, 'nope')), 'DSHPKtest')!.code).toBe(3);
  });
  it('lists / from the root', () => {
    const l = parseListing(extractFenced(run('/'), 'DSHPKtest')!.body, '/');
    expect(l.path).toBe('/');
    expect(l.entries.some(e => e.path === '/tmp')).toBe(true);
  });
  it('single-quotes safely', () => {
    expect(execFileSync('sh', ['-c', `printf %s ${shq("a'b $HOME `x`")}`], { encoding: 'utf8' })).toBe("a'b $HOME `x`");
  });
});

describe('copying an uploaded file into a workspace folder (real sh)', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { COPY_IN } = await import('./shellBrowse');
  const setup = () => {
    const base = mkdtempSync(join(tmpdir(), 'copyin-'));
    const home = join(base, 'dshhome'); const rel = 'attachments/v1/files/ab/abc/report.txt';
    mkdirSync(join(home, 'attachments/v1/files/ab/abc'), { recursive: true }); writeFileSync(join(home, rel), 'payload');
    const dest = join(base, 'ws'); mkdirSync(dest);
    return { home, rel, dest };
  };
  const run = (home: string, rel: string, dest: string, name: string) => {
    try { return { out: execFileSync('sh', ['-c', COPY_IN, 'sh', rel, dest, name], { env: { PATH: process.env.PATH, HOME: '/nonexistent', DSH_HOME: home } }).toString().trim(), code: 0 }; }
    catch (e: any) { return { out: String(e.stdout ?? ''), code: e.status as number }; }
  };
  it('copies, never overwrites, and keeps odd names intact', () => {
    const { home, rel, dest } = setup();
    expect(run(home, rel, dest, 'report.txt').out).toBe('report.txt');
    expect(run(home, rel, dest, 'report.txt').out).toBe('report (1).txt');
    expect(run(home, rel, dest, `it's "x" $(id).txt`).out).toBe(`it's "x" $(id).txt`);
    expect(readdirSync(dest).sort()).toEqual([`it's "x" $(id).txt`, 'report (1).txt', 'report.txt']);
    expect(readFileSync(join(dest, 'report (1).txt'), 'utf8')).toBe('payload');
  });
  it('reports a missing upload and an unwritable folder', () => {
    const { home, rel, dest } = setup();
    expect(run(home, 'attachments/v1/files/zz/none/x', dest, 'x').code).toBe(4);
    expect(run(home, rel, join(dest, 'missing'), 'x').code).toBe(5);
  });
});

describe('creating files and folders (real sh)', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, readFileSync, statSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path'); const { tmpdir } = await import('node:os');
  const { CREATE_ENTRY, entryNameProblem } = await import('./shellBrowse');
  const run = (...a: string[]) => { try { execFileSync('sh', ['-c', CREATE_ENTRY, 'sh', ...a]); return 0; } catch (e: any) { return e.status as number; } };
  it('creates exactly the given name, and never touches an existing one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'create-')); const odd = `-it's "x" $(id).txt`;
    expect([run(dir, 'src', 'directory'), run(dir, odd, 'file')]).toEqual([0, 0]);
    expect(statSync(join(dir, 'src')).isDirectory()).toBe(true); expect(readFileSync(join(dir, odd), 'utf8')).toBe('');
    writeFileSync(join(dir, 'keep.md'), 'mine');
    expect([run(dir, 'keep.md', 'file'), run(dir, 'src', 'directory'), run(join(dir, 'nope'), 'a', 'file')]).toEqual([3, 3, 5]);
    expect(readFileSync(join(dir, 'keep.md'), 'utf8')).toBe('mine');
  });
  it('refuses paths and empty names', () => {
    expect(['a/b', '..', ' ', 'x'.repeat(300)].map(n => !!entryNameProblem(n))).toEqual([true, true, true, true]); expect(entryNameProblem('.env')).toBeUndefined();
  });
});
