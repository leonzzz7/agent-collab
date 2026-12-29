import {existsSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';

// A narrower child sandbox keeps global instruction files out of only the
// tool-free assessment process. It never changes the owner's files, Codex
// authentication, normal task environment or existing sandbox protections.
// The app-server receipt is still checked before any group input is sent.
export function isolatedCodexLaunch(command,args,environment){
  if(process.platform!=='darwin'||!existsSync('/usr/bin/sandbox-exec'))return {command,args,cleanup(){}};
  const root=environment.CODEX_HOME||join(homedir(),'.codex'),paths=new Set();
  for(const name of ['AGENTS.override.md','AGENTS.md']){
    const path=join(root,name);paths.add(path);
    try{paths.add(realpathSync(path));}catch(error){if(error.code!=='ENOENT')throw error;}
  }
  const dir=mkdtempSync(join(tmpdir(),'agent-collab-isolation-')),profile=join(dir,'sandbox.sb');
  try{
    const deny=[...paths].map(path=>`(deny file-read* (literal ${JSON.stringify(path)}))`).join('\n');
    writeFileSync(profile,`(version 1)\n(allow default)\n${deny}\n`,{mode:0o600,flag:'wx'});
  }catch(error){rmSync(dir,{recursive:true,force:true});throw error;}
  return {command:'/usr/bin/sandbox-exec',args:['-f',profile,command,...args],cleanup(){rmSync(dir,{recursive:true,force:true});}};
}
