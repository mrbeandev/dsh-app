import { describe, expect, it, vi } from 'vitest';
import { asFolder, locate, matchEntries, parsePath, splitPath, type DirListing } from './dirBrowse';
vi.mock('./diagnostics', () => ({ diagnostic: vi.fn() }));
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'id' }));
vi.mock('expo/fetch', () => ({ fetch: vi.fn() }));
vi.mock('../../modules/dsh-installer', () => ({ cookieFor: vi.fn() }));

const entry = (dir: string, name: string) => ({ name, path: asFolder(dir) + name, hidden: name.startsWith('.') });
const tree: Record<string, string[]> = { '/': ['home', 'lib', 'lib64', 'root'], '/home': ['me'], '/home/me': ['.ssh', 'my-lib', 'work'], '/lib': [], '/home/me/work': [] };
const load = async (p: string): Promise<DirListing | null> => (tree[p] ? { path: p, home: '/home/me', crumbs: [], entries: tree[p].map(n => entry(p, n)) } : null);

describe('typed folder paths', () => {
  it('reads full paths, home, and text relative to the open folder', () => {
    const p = (t: string) => Object.values(parsePath(t, '/home/me', '/home/me'));
    expect(p('/home/wo')).toEqual(['/home', 'wo', '/home/wo']); expect(p('/home/')).toEqual(['/home', '', '/home']); expect(p('/')).toEqual(['/', '', '/']);
    expect(p('//home///me/')).toEqual(['/home/me', '', '/home/me']); expect(p('~')).toEqual(['/home/me', '', '/home/me']); expect(p('~/wo')).toEqual(['/home/me', 'wo', '/home/me/wo']);
    expect(p('wo')).toEqual(['/home/me', 'wo', '/home/me/wo']); expect(p('')).toEqual(['/home/me', '', '/home/me']); expect(p('/lib ')).toEqual(['/', 'lib', '/lib']);
  });
  it('handles Windows paths', () => {
    expect(parsePath('C:\\Users\\me', 'C:\\', 'C:\\Users\\me')).toEqual({ dir: 'C:\\Users', name: 'me', target: 'C:\\Users\\me' });
    expect(splitPath('C:\\Users')).toEqual({ dir: 'C:\\', name: 'Users' }); expect(splitPath('C:\\')).toBeNull(); expect(asFolder('C:\\Users')).toBe('C:\\Users\\');
  });
  it('tells existing, missing and forbidden folders apart', async () => {
    expect(await locate(load, '/home/me')).toMatchObject({ kind: 'here' });
    expect(await locate(load, '/home/me/new')).toEqual({ kind: 'missing', base: '/home/me', missing: ['new'] });
    expect(await locate(load, '/home/me/a/b')).toEqual({ kind: 'missing', base: '/home/me', missing: ['a', 'b'] });
    expect(await locate(load, '/root/x')).toEqual({ kind: 'blocked', path: '/root' });
    await expect(locate(async () => { throw new Error('offline'); }, '/x')).rejects.toThrow('offline');
  });
  it('ranks names that start with the text first, and shows hidden ones when a dot is typed', () => {
    const e = tree['/home/me'].concat('library').map(n => entry('/home/me', n)); const names = (q: string, h = false) => matchEntries(e, q, h).map(x => x.name);
    expect(names('LIB')).toEqual(['library', 'my-lib']); expect(names('')).toEqual(['my-lib', 'work', 'library']); expect(names('.s')).toEqual(['.ssh']); expect(names('', true)).toContain('.ssh');
  });
});
