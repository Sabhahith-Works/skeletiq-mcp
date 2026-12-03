import { lstat } from 'node:fs/promises'
import path from 'node:path'

import { inside, resolveRepoRoot } from '../lib/evidence.js'
import { GIT_FILE_MAX_BYTES } from './limits.js'
import type { RepoRef } from './types.js'
import { readFileNoFollow } from './walk.js'

const SHA = /^[0-9a-f]{40,64}$/i
const KEY_MAX = 255

async function readText(file: string): Promise<string | null> {
    const buffer = await readFileNoFollow(file, GIT_FILE_MAX_BYTES)
    return buffer === null ? null : buffer.toString('utf8')
}

/** The git directory: `.git` itself, or the target of a `gitdir:` pointer file. */
async function findGitDir(root: string): Promise<string | null> {
    const dotGit = path.join(root, '.git')
    try {
        const info = await lstat(dotGit)
        if (info.isSymbolicLink()) return null
        if (info.isDirectory()) return dotGit
        const text = await readText(dotGit)
        const match = text === null ? null : /^gitdir:\s*(.+?)\s*$/m.exec(text)
        if (!match?.[1]) return null
        return path.resolve(root, match[1])
    } catch {
        return null
    }
}

/** Where shared files (refs, packed-refs, config) live: the common dir of a linked worktree, else the git dir. */
async function commonDir(gitDir: string): Promise<string> {
    const text = await readText(path.join(gitDir, 'commondir'))
    return text === null || text.trim() === '' ? gitDir : path.resolve(gitDir, text.trim())
}

/** Whether any path segment from `dir` (exclusive) down to `target` is a symbolic link. */
async function hasLinkBelow(dir: string, target: string): Promise<boolean> {
    let current = dir
    for (const segment of path.relative(dir, target).split(path.sep)) {
        current = path.join(current, segment)
        try {
            if ((await lstat(current)).isSymbolicLink()) return true
        } catch {
            return false
        }
    }
    return false
}

async function resolveRef(dirs: string[], ref: string): Promise<string | null> {
    for (const dir of dirs) {
        const target = path.resolve(dir, ref)
        if (!inside(dir, target)) continue
        if (await hasLinkBelow(dir, target)) return null
        const text = await readText(target)
        if (text !== null && SHA.test(text.trim())) return text.trim()
    }
    for (const dir of dirs) {
        const packed = await readText(path.join(dir, 'packed-refs'))
        if (packed === null) continue
        for (const line of packed.split(/\r?\n/)) {
            if (line.startsWith('#') || line.startsWith('^')) continue
            const [sha, name] = line.trim().split(/\s+/)
            if (name === ref && sha && SHA.test(sha)) return sha
        }
    }
    return null
}

export async function readHead(root: string): Promise<{ commit: string | null; branch: string | null }> {
    const none = { commit: null, branch: null }
    const gitDir = await findGitDir(root)
    if (gitDir === null) return none
    const head = (await readText(path.join(gitDir, 'HEAD')))?.trim()
    if (!head) return none
    if (SHA.test(head)) return { commit: head, branch: null }
    const match = /^ref:\s*(\S+)$/.exec(head)
    if (!match?.[1]) return none
    const ref = match[1]
    const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null
    const shared = await commonDir(gitDir)
    const commit = await resolveRef(shared === gitDir ? [gitDir] : [gitDir, shared], ref)
    return { commit, branch }
}

async function originUrl(root: string): Promise<string | null> {
    const gitDir = await findGitDir(root)
    if (gitDir === null) return null
    const config = await readText(path.join(await commonDir(gitDir), 'config'))
    if (config === null) return null
    let inOrigin = false
    for (const raw of config.split(/\r?\n/)) {
        const line = raw.trim()
        const section = /^\[(.+)\]$/.exec(line)
        if (section) {
            inOrigin = /^remote\s+"origin"$/i.test(section[1]!.trim())
            continue
        }
        if (!inOrigin) continue
        const value = /^url\s*=\s*(.+)$/i.exec(line)
        if (value?.[1]) return value[1].trim()
    }
    return null
}

/** Host and path of a remote URL, user-info and port removed; null when it cannot be read. */
function parseRemote(url: string): { host: string; repoPath: string } | null {
    let host: string
    let repoPath: string
    const scp = /^(?:[^@/:]+@)?([^/:@]+):(?!\/\/)(.+)$/.exec(url)
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
        try {
            const parsed = new URL(url)
            host = parsed.hostname
            repoPath = decodeURIComponent(parsed.pathname)
        } catch {
            return null
        }
    } else if (scp) {
        host = scp[1]!
        repoPath = scp[2]!
    } else {
        return null
    }
    repoPath = repoPath.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')
    if (!host || !repoPath) return null
    return { host, repoPath }
}

function sanitizeKey(text: string): string {
    return text.replace(/[^A-Za-z0-9._/-]/g, '-').slice(0, KEY_MAX)
}

export async function readRepoRef(root: string, scopePath?: string): Promise<RepoRef> {
    const realRoot = (await resolveRepoRoot(root)) ?? path.resolve(root)
    const { commit, branch } = await readHead(realRoot)
    const scope = scopePath === undefined || scopePath === '' ? null : scopePath

    const url = await originUrl(realRoot)
    const remote = url === null ? null : parseRemote(url)
    if (remote !== null) {
        const key = sanitizeKey(`${remote.host}/${remote.repoPath}`.toLowerCase())
        const name = remote.repoPath.split('/').pop() || remote.repoPath
        return { key, key_source: 'remote', name: name.slice(0, 255), commit, branch, scope_path: scope }
    }
    const folder = path.basename(realRoot) || 'repo'
    return {
        key: sanitizeKey(folder),
        key_source: 'folder',
        name: folder.slice(0, 255),
        commit,
        branch,
        scope_path: scope,
    }
}
