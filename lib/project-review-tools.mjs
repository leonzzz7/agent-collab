import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {promisify} from 'node:util';
import {realpathSync,statSync,lstatSync,readdirSync,openSync,closeSync,fstatSync,readFileSync,constants} from 'node:fs';
import {isAbsolute,join} from 'node:path';

const executeFile=promisify(execFile);
const sha=value=>typeof value==='string'&&/^[0-9a-f]{40}$/.test(value);
const sensitive=/(?:^|\/)(?:\.git|\.ssh|\.aws|\.codex|\.agents|\.config|\.docker|\.env(?:\..*)?|\.envrc|\.npmrc|\.netrc|node_modules|secrets?(?:\.[^/]*)?|credentials?(?:\.[^/]*)?|id_(?:rsa|ed25519)(?:\.[^/]*)?)(?:\/|$)|\.(?:pem|key|p12|pfx|keystore)$/i;
// Best-effort screening, not a guarantee that all secrets are detected.
const credential=/(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|PuTTY-User-Key-File-[0-9]+:|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16})\b|\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|sqlserver|amqps?):\/\/[^\s/@:]+:[^\s/@]+@|\b(?:Basic|Bearer)\s+[A-Za-z0-9+/_=.~-]{4,}|["']?(?:api[_-]?key|(?:access[_-]?)?token|password|secret)["']?\s*[:=]\s*["'][^"'\n]{8,}["'])/i;
const pathOK=path=>typeof path==='string'&&path.length>0&&path.length<=500&&!sensitive.test(path)
  &&!/(?:^|\/)(?:\.ikigen-dev|\.worktrees|\.references)(?:\/|$)/i.test(path)
  &&path.split('/').every(part=>part!=='.'&&part!=='..'&&/^[\p{L}\p{N} ._@+-]{1,200}$/u.test(part));
const properties={commit:{type:'string',pattern:'^[0-9a-f]{40}$'},path:{type:'string',minLength:1,maxLength:500}};
const schema=(name,description,fields,required)=>({type:'function',name,description,inputSchema:{type:'object',properties:fields,required,additionalProperties:false}});

export const projectReviewToolDefinitions=[
  schema('local_project_tree','List a directory in the current local project. Sensitive paths and symlinks are omitted.',{path:{type:'string',maxLength:500},offset:{type:'integer',minimum:0,maximum:100000},limit:{type:'integer',minimum:1,maximum:100}},['path']),
  schema('local_project_file','Read one non-sensitive regular UTF-8 file in the current local project.',{path:properties.path},['path']),
  schema('project_pr','Resolve a pull request number in the configured repository to immutable base and head commit IDs; cross-repository pull requests are unavailable.',{number:{type:'integer',minimum:1,maximum:1000000000}},['number']),
  schema('project_compare','Compare two full commit IDs in the configured project repository. Page through safe changed files and patches; respect incomplete and patchTruncated.',{base:properties.commit,head:properties.commit,offset:{type:'integer',minimum:0,maximum:299},limit:{type:'integer',minimum:1,maximum:10}},['base','head']),
  schema('project_tree','List one directory in a fixed commit, using offset for additional entries. Sensitive paths and symlinks are omitted.',{commit:properties.commit,path:{type:'string',maxLength:500},offset:{type:'integer',minimum:0,maximum:100000},limit:{type:'integer',minimum:1,maximum:100}},['commit','path']),
  schema('project_file','Read one non-sensitive regular UTF-8 file at a fixed commit.',properties,['commit','path'])
];

// Local reads are handled by the bridge, not by an executor with shell access.
// Never traverse a symlink or expose files outside the configured project.
export function createUnifiedProjectReviewTools({project,execute}={}){
  if(typeof project!=='string'||!isAbsolute(project))throw Error('Invalid project');
  const root=realpathSync(project);if(!statSync(root).isDirectory())throw Error('Invalid project');
  let remote,calls=0;
  function localPath(path){
    if(path&&!pathOK(path))throw Error('Invalid path');
    let current=root;
    for(const component of path?path.split('/'):[]){
      current=join(current,component);
      if(lstatSync(current).isSymbolicLink())throw Error('Symlinks are not available');
    }
    return current;
  }
  async function call(name,args){
    if(++calls>200)throw Error('Project review tool call limit reached');
    if(!args||typeof args!=='object'||Array.isArray(args))throw Error('Invalid arguments');
    if(name==='local_project_tree'){
      const offset=args.offset??0,limit=args.limit??50;
      if(Object.keys(args).some(key=>!['path','offset','limit'].includes(key))||typeof args.path!=='string'
        ||!Number.isSafeInteger(offset)||offset<0||offset>100000||!Number.isSafeInteger(limit)||limit<1||limit>100)throw Error('Invalid tree arguments');
      const path=localPath(args.path);if(!statSync(path).isDirectory())throw Error('Path is not a directory');
      const prefix=args.path?args.path+'/':'';
      const entries=readdirSync(path,{withFileTypes:true}).filter(item=>pathOK(prefix+item.name)&&(item.isDirectory()||item.isFile()))
        .sort((a,b)=>a.name.localeCompare(b.name));
      return {path:args.path,entries:entries.slice(offset,offset+limit).map(item=>({path:prefix+item.name,type:item.isDirectory()?'tree':'blob'})),
        nextOffset:offset+limit<entries.length?offset+limit:null};
    }
    if(name==='local_project_file'){
      if(Object.keys(args).join(',')!=='path'||!pathOK(args.path))throw Error('Invalid file arguments');
      const path=localPath(args.path),fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
      try{
        const info=fstatSync(fd);if(!info.isFile()||info.size>65536)throw Error('File is not an eligible regular file');
        const bytes=readFileSync(fd);if(bytes.length>65536)throw Error('File exceeds limit');
        const content=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
        if(content.includes('\0')||credential.test(content))throw Error('File contains binary or sensitive content');
        return {path:args.path,content};
      }finally{closeSync(fd);}
    }
    remote??=createProjectReviewTools({project:root,...(execute?{execute}:{})});
    return (await remote).call(name,args);
  }
  return {tools:projectReviewToolDefinitions,call};
}

async function defaultExecute(command,args){
  const {stdout}=await executeFile(command,args,{encoding:'utf8',timeout:10000,maxBuffer:4*1024*1024,
    env:{...process.env,GH_HOST:'github.com',GH_PROMPT_DISABLED:'1',GIT_TERMINAL_PROMPT:'0',NO_COLOR:'1'}});
  return stdout;
}

export async function createProjectReviewTools({project,execute=defaultExecute}={}){
  if(typeof project!=='string'||!isAbsolute(project))throw Error('Invalid project');
  const directory=realpathSync(project);if(!statSync(directory).isDirectory())throw Error('Invalid project');
  let remote;
  try{remote=(await execute('git',['-C',directory,'config','--get','remote.origin.url'])).trim();}catch{throw Error('Cannot verify project origin');}
  const match=/^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]{1,100}?)(?:\.git)?$/.exec(remote);
  if(!match||match[2]==='.'||match[2]==='..')throw Error('Project origin is not a supported GitHub repository');
  const repo=`${match[1]}/${match[2]}`;
  let calls=0,requests=0;
  async function get(endpoint){
    if(++requests>1200)throw Error('Project review request limit reached');
    let raw;try{raw=await execute('gh',['api','--hostname','github.com','--method','GET',`repos/${repo}/${endpoint}`]);}catch{throw Error('GitHub read failed');}
    if(typeof raw!=='string'||Buffer.byteLength(raw)>4*1024*1024)throw Error('GitHub response exceeds limit');
    try{return JSON.parse(raw);}catch{throw Error('Invalid GitHub response');}
  }
  async function commitTree(commit){
    const result=await get(`commits/${commit}`);
    if(result.sha!==commit||!sha(result.commit?.tree?.sha))throw Error('Commit identity could not be verified');
    return result.commit.tree.sha;
  }
  async function entries(tree){
    const result=await get(`git/trees/${tree}`);
    if(result.sha!==tree||!Array.isArray(result.tree)||typeof result.truncated!=='boolean')throw Error('Invalid tree response');
    return result;
  }
  async function walk(commit,path){
    let tree=await commitTree(commit);
    const parts=path?path.split('/'):[];
    for(let i=0;i<parts.length;i++){
      const listing=await entries(tree);if(listing.truncated)throw Error('Tree truncated; path cannot be verified');
      const entry=listing.tree.find(item=>item.path===parts[i]);
      if(!entry||!sha(entry.sha))throw Error('Path not found');
      const last=i===parts.length-1;
      if(last)return entry;
      if(entry.type!=='tree'||entry.mode!=='040000')throw Error('Path is not a directory');
      tree=entry.sha;
    }
    return {type:'tree',mode:'040000',sha:tree};
  }
  async function call(name,args){
    if(++calls>200)throw Error('Project review tool call limit reached');
    if(!args||typeof args!=='object'||Array.isArray(args))throw Error('Invalid arguments');
    if(name==='project_pr'){
      if(Object.keys(args).join(',')!=='number'||!Number.isSafeInteger(args.number)||args.number<1||args.number>1000000000)throw Error('Invalid pull request number');
      const data=await get(`pulls/${args.number}`);
      if(data.number!==args.number||!['open','closed'].includes(data.state)||typeof data.draft!=='boolean'
        ||!sha(data.base?.sha)||!sha(data.head?.sha)||typeof data.title!=='string')throw Error('Invalid pull request response');
      if(typeof data.base?.repo?.full_name!=='string'||typeof data.head?.repo?.full_name!=='string'
        ||data.base.repo.full_name.toLowerCase()!==repo.toLowerCase()||data.head.repo.full_name.toLowerCase()!==repo.toLowerCase())
        throw Error('Pull request spans an unapproved repository; cross-repository review is unavailable');
      const title=credential.test(data.title)?'[sensitive title omitted]':data.title.replace(/[\x00-\x1f\x7f]/g,' ').slice(0,256);
      return {number:args.number,base:data.base.sha,head:data.head.sha,state:data.state,draft:data.draft,title,
        titleTruncated:data.title.length>256||title==='[sensitive title omitted]'};
    }
    if(name==='project_compare'){
      const offset=args.offset??0,limit=args.limit??5;
      if(Object.keys(args).some(key=>!['base','head','offset','limit'].includes(key))||!sha(args.base)||!sha(args.head)
        ||!Number.isSafeInteger(offset)||offset<0||offset>299||!Number.isSafeInteger(limit)||limit<1||limit>10)throw Error('Invalid comparison arguments');
      const [base,head]=[args.base,args.head];
      await commitTree(base);await commitTree(head);
      const data=await get(`compare/${base}...${head}?per_page=100&page=1`);
      if(data.base_commit?.sha!==base||!Array.isArray(data.files)||!Number.isSafeInteger(data.total_commits)||data.total_commits<0
        ||!['ahead','behind','diverged','identical'].includes(data.status))throw Error('Invalid comparison response');
      const pages=Math.min(3,Math.ceil(data.total_commits/100));
      for(let page=2;page<=pages;page++){
        const next=await get(`compare/${base}...${head}?per_page=100&page=${page}`);
        if(next.base_commit?.sha!==base||next.total_commits!==data.total_commits||next.status!==data.status)throw Error('Comparison changed during pagination');
      }
      const allowed=data.files.filter(f=>pathOK(f.filename)&&(!f.previous_filename||pathOK(f.previous_filename))
        &&['added','removed','modified','renamed','copied','changed','unchanged'].includes(f.status)
        &&Number.isSafeInteger(f.additions)&&f.additions>=0&&Number.isSafeInteger(f.deletions)&&f.deletions>=0);
      const files=[];
      for(const f of allowed.slice(offset,offset+limit)){
        let patch=null;
        if(typeof f.patch==='string'&&!credential.test(f.patch)){
          const target=await walk(f.status==='removed'?base:head,f.filename);
          if(target.type==='blob'&&['100644','100755'].includes(target.mode)&&Number.isSafeInteger(target.size)&&target.size>=0&&target.size<=65536)patch=f.patch;
        }
        files.push({path:f.filename,status:f.status,additions:f.additions,deletions:f.deletions,previous:f.previous_filename||null,
          patch:patch?.slice(0,12000)??null,patchTruncated:patch===null||patch.length>12000});
      }
      return {base,head,status:data.status,totalCommits:data.total_commits,files,nextOffset:offset+limit<allowed.length?offset+limit:null,
        incomplete:data.files.length>=300||data.total_commits>300,omitted:data.files.length-allowed.length};
    }
    if(name==='project_tree'){
      const offset=args.offset??0,limit=args.limit??50;
      if(Object.keys(args).some(key=>!['commit','path','offset','limit'].includes(key))||!sha(args.commit)||typeof args.path!=='string'||args.path&&!pathOK(args.path)
        ||!Number.isSafeInteger(offset)||offset<0||offset>100000||!Number.isSafeInteger(limit)||limit<1||limit>100)throw Error('Invalid tree arguments');
      const directory=await walk(args.commit,args.path);if(directory.type!=='tree'||directory.mode!=='040000')throw Error('Path is not a directory');
      const result=await entries(directory.sha),prefix=args.path?args.path+'/':'';
      const visible=result.tree.filter(item=>typeof item.path==='string'&&!item.path.includes('/')&&pathOK(prefix+item.path)
        &&sha(item.sha)&&(item.type==='tree'&&item.mode==='040000'||item.type==='blob'&&['100644','100755'].includes(item.mode)));
      return {commit:args.commit,path:args.path,entries:visible.slice(offset,offset+limit).map(item=>({path:prefix+item.path,type:item.type,size:Number.isSafeInteger(item.size)?item.size:null})),
        nextOffset:offset+limit<visible.length?offset+limit:null,incomplete:result.truncated,omitted:result.tree.length-visible.length};
    }
    if(name==='project_file'){
      if(Object.keys(args).sort().join(',')!=='commit,path'||!sha(args.commit)||!pathOK(args.path))throw Error('Invalid file arguments');
      const entry=await walk(args.commit,args.path);
      if(entry.type!=='blob'||!['100644','100755'].includes(entry.mode)||!Number.isSafeInteger(entry.size)||entry.size<0||entry.size>65536)throw Error('File is not an eligible regular file');
      const blob=await get(`git/blobs/${entry.sha}`);
      if(blob.sha!==entry.sha||blob.encoding!=='base64'||blob.size!==entry.size||typeof blob.content!=='string')throw Error('Invalid blob response');
      const encoded=blob.content.replace(/\n/g,'');
      if(!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded))throw Error('Invalid blob encoding');
      const bytes=Buffer.from(encoded,'base64');
      if(bytes.length!==entry.size||createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')!==entry.sha)throw Error('Blob identity mismatch');
      const content=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
      if(content.includes('\0')||credential.test(content))throw Error('File contains binary or sensitive content');
      return {commit:args.commit,path:args.path,content};
    }
    throw Error('Unknown project review tool');
  }
  return {tools:projectReviewToolDefinitions,call,repo:repo.toLowerCase()};
}
