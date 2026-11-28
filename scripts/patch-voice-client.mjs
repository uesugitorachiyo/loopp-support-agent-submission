// Narrow, hash-pinned compatibility repair; keeps the official voice pipeline.
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const patch=JSON.parse(await fs.readFile(path.join(root,'patches/agents-0.34.0-voice-startup.json'),'utf8'));
const directory=path.join(root,'node_modules',patch.package);
const metadata=JSON.parse(await fs.readFile(path.join(directory,'package.json'),'utf8'));
if(metadata.version!==patch.version)throw Error('Voice compatibility patch requires the reviewed pinned SDK version.');
const target=path.join(directory,patch.target),hash=s=>createHash('sha256').update(s).digest('hex');
const original=await fs.readFile(target,'utf8');
if(hash(original)===patch.patchedSha256){console.log('Pinned voice startup patch already verified.');process.exit(0);}
if(hash(original)!==patch.originalSha256)throw Error('Unexpected SDK bytes; refusing to apply voice patch.');
let result=original;
for(const edit of patch.edits){if(result.split(edit.before).length!==2)throw Error('SDK patch context does not match exactly once.');result=result.replace(edit.before,edit.after);}
if(hash(result)!==patch.patchedSha256)throw Error('SDK patch result digest mismatch.');
await fs.writeFile(target,result);
console.log('Pinned voice startup patch applied and verified.');
