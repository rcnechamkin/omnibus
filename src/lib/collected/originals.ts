import fs from 'node:fs/promises';
import path from 'node:path';
import yauzl from 'yauzl';
import { XMLParser } from 'fast-xml-parser';
import { contains } from './paths';
import { CollectedError } from './pilots';

export async function verifyOriginal(file: string, seriesFolder: string, itemId: string, number: string) {
    const folder = await fs.realpath(seriesFolder), actual = await fs.realpath(file);
    if (!contains(folder, actual) || actual === folder || path.extname(actual).toLowerCase() !== '.cbz') throw new CollectedError(409, 'Original file boundary or format needs review');
    const before = await fs.stat(actual);
    if (!before.isFile()) throw new CollectedError(409, 'Original issue is unavailable');
    const zip = await new Promise<yauzl.ZipFile>((resolve, reject) => yauzl.open(actual, { lazyEntries: true, strictFileNames: true }, (error, result) => error ? reject(error) : resolve(result!)));
    try {
        let visited = 0, metadataCount = 0;
        const deadline = Date.now() + 10000;
        await new Promise<void>((resolve, reject) => {
            zip.on('error', reject); zip.on('end', () => metadataCount === 1 ? resolve() : reject(new Error('Missing ComicInfo')));
            zip.on('entry', entry => {
                if (++visited > 4096 || Date.now() > deadline) { reject(new Error('Metadata inspection limit')); return; }
                if (path.posix.basename(entry.fileName).toLowerCase() !== 'comicinfo.xml') { zip.readEntry(); return; }
                if (++metadataCount !== 1 || entry.uncompressedSize > 1024 ** 2 || entry.generalPurposeBitFlag & 1) { reject(new Error('Invalid metadata entry')); return; }
                zip.openReadStream(entry, (error, stream) => {
                    if (error || !stream) { reject(error || new Error('No metadata stream')); return; }
                    void (async () => {
                        const buffers: Buffer[] = []; let size = 0;
                        for await (const chunk of stream) {
                            size += chunk.length;
                            if (size > 1024 ** 2 || Date.now() > deadline) { stream.destroy(); throw new Error('Metadata limit'); }
                            buffers.push(chunk);
                        }
                        const text = Buffer.concat(buffers).toString('utf8');
                        if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error('Unsafe metadata');
                        const xml = new XMLParser({ processEntities: false, parseTagValue: false }).parse(text).ComicInfo;
                        const link = typeof xml?.Web === 'string' ? xml.Web.match(/^https:\/\/comicvine\.gamespot\.com\/[^/?#]+\/4000-(\d+)\/?$/) : null;
                        if (link?.[1] !== itemId || String(xml?.Number).replace(/^0+(?=\d)/, '') !== number) throw new Error('Original identity conflict');
                        zip.readEntry();
                    })().catch(reject);
                });
            });
            zip.readEntry();
        });
    } catch { throw new CollectedError(409, 'Original issue identity could not be verified from ComicInfo'); }
    finally { zip.close(); }
    const after = await fs.stat(actual);
    if (before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new CollectedError(409, 'Original issue changed during metadata verification');
}
