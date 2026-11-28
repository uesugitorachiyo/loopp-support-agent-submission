import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
test('SDK patch installer is reproducible, idempotent and refuses version or byte drift',async()=>{
 const base=path.resolve('private');await fs.mkdir(base,{recursive:true});const directory=await fs.mkdtemp(path.join(base,'patch-installer-'));
 const digest=s=>createHash('sha256').update(s).digest('hex');
 try{
  const patch=JSON.parse(await fs.readFile('patches/agents-0.34.0-voice-startup.json','utf8'));
  const installed=await fs.readFile('node_modules/agents/dist/voice/client.js','utf8');assert.equal(digest(installed),patch.patchedSha256);
  let original=installed;for(const edit of [...patch.edits].reverse()){assert.equal(original.split(edit.after).length,2);original=original.replace(edit.after,edit.before);}assert.equal(digest(original),patch.originalSha256);
  for(const folder of ['scripts','patches','node_modules/agents/dist/voice'])await fs.mkdir(path.join(directory,folder),{recursive:true});
  await fs.copyFile('scripts/patch-voice-client.mjs',path.join(directory,'scripts/patch-voice-client.mjs'));
  await fs.copyFile('patches/agents-0.34.0-voice-startup.json',path.join(directory,'patches/agents-0.34.0-voice-startup.json'));
  const metadata=path.join(directory,'node_modules/agents/package.json'),target=path.join(directory,'node_modules/agents/dist/voice/client.js');
  await fs.writeFile(metadata,JSON.stringify({version:'0.34.0'}));await fs.writeFile(target,original);
  const run=()=>execFileSync(process.execPath,[path.join(directory,'scripts/patch-voice-client.mjs')],{stdio:'pipe'});
  run();assert.equal(digest(await fs.readFile(target,'utf8')),patch.patchedSha256);run();assert.equal(digest(await fs.readFile(target,'utf8')),patch.patchedSha256);
  await fs.appendFile(target,'\n// unexpected bytes');assert.throws(run);await fs.writeFile(target,installed);await fs.writeFile(metadata,JSON.stringify({version:'0.35.0'}));assert.throws(run);
 }finally{
  // Verify the exact resolved target remains inside this test's private root.
  const absolute=await fs.realpath(directory),relative=path.relative(await fs.realpath(base),absolute);assert.ok(relative&&!relative.startsWith('..')&&!path.isAbsolute(relative));await fs.rm(absolute,{recursive:true,force:true});
 }
});
