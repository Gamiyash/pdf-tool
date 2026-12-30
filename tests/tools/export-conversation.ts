/**
 * Read-only backup of one conversation (and its current document structure) to disk.
 * Prints ONE summary line only; the JSON itself never goes to stdout.
 *
 * Usage (from Backend/):
 *   npx ts-node --transpile-only tests/tools/export-conversation.ts <conversationId>
 */
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';

async function main(): Promise<void> {
    const id = process.argv[2];
    if (!id || !mongoose.isValidObjectId(id)) throw new Error('Usage: export-conversation.ts <24-hex conversationId>');

    const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017/pdf-tools';
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
    try {
        const col = mongoose.connection.db!.collection('conversations');
        const conv: any = await col.findOne({ _id: new mongoose.Types.ObjectId(id) });
        if (!conv) throw new Error(`Conversation ${id} not found`);

        const outDir = path.join(__dirname, '..', 'fixtures', 'conversations');
        fs.mkdirSync(outDir, { recursive: true });
        const short = id.slice(0, 8);

        const fullPath = path.join(outDir, `${short}.full.json`);
        fs.writeFileSync(fullPath, JSON.stringify(conv));

        const versions: any[] = conv.document?.versions ?? [];
        const cur = versions.find(v => v.version === conv.document?.currentVersion) ?? versions[versions.length - 1];
        let structSections = 0;
        if (cur?.structure) {
            fs.writeFileSync(path.join(outDir, `${short}.structure.json`), JSON.stringify(cur.structure, null, 2));
            structSections = cur.structure.sections?.length ?? 0;
        }
        console.log(JSON.stringify({
            id, db: mongoose.connection.name, versions: versions.length,
            currentVersion: conv.document?.currentVersion, topLevelSections: structSections,
            fullBytes: fs.statSync(fullPath).size, outDir,
        }));
    } finally {
        await mongoose.disconnect();
    }
}

main().catch(e => { console.error('EXPORT FAILED:', e.message); process.exit(1); });
