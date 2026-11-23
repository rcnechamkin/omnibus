import fs from 'node:fs/promises';
import path from 'node:path';
import { CollectedError } from './pilots';

export function contains(root: string, target: string): boolean {
    const relative = path.relative(root, target);
    return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

// Require existing real directories, so symlinks cannot turn a stage into a library destination.
export async function stageRoot(configured: string | undefined, forbidden: string[]): Promise<string> {
    if (!configured || !path.isAbsolute(configured)) throw new CollectedError(503, 'An absolute staging root is required');
    const root = await fs.realpath(configured);
    if (!(await fs.stat(root)).isDirectory()) throw new CollectedError(503, 'Staging root must be a directory');
    for (const item of forbidden) {
        if (!path.isAbsolute(item)) throw new CollectedError(503, 'Library paths must be absolute');
        // An unavailable library must fail closed; it might be a missing mount, not an unused path.
        const other = await fs.realpath(item);
        if (contains(root, other) || contains(other, root)) throw new CollectedError(503, 'Staging overlaps a library or watched root');
    }
    return root;
}

export async function stagedPath(root: string, value: string): Promise<string> {
    if (!path.isAbsolute(value)) throw new CollectedError(409, 'Downloader returned a relative path');
    const resolved = await fs.realpath(value);
    if (resolved === root || !contains(root, resolved)) throw new CollectedError(409, 'Artifact is outside the staging root');
    return resolved;
}
