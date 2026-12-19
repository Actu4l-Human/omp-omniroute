import assert from 'node:assert/strict';
import {existsSync,readFileSync,readdirSync,statSync} from 'node:fs';
import {posix} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {applyOverridesToRow,loadOverrides,type ModelOverrides} from '../src/overrides.ts';

const root=new URL('../',import.meta.url);
const local=(path:string)=>new URL(path.split('/').map(encodeURIComponent).join('/'),root);
const files=['README.md','CHANGELOG.md',...readdirSync(local('docs'),{withFileTypes:true})
  .filter(entry=>entry.isFile()&&entry.name.endsWith('.md')).map(entry=>`docs/${entry.name}`).sort()];

type Line={number:number;text:string};
type Block={line:number;language:string;section:string;body:Line[]};
const heading=/^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;

function markdown(source:string):{prose:Line[];blocks:Block[]} {
  const prose:Line[]=[],blocks:Block[]=[];
  let open:{marker:string;block:Block}|undefined,section='';
  for(const [i,text] of source.split(/\r?\n/).entries()) {
    const line={number:i+1,text};
    const fence=/^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    if(open) {
      if(fence&&fence[1][0]===open.marker[0]&&fence[1].length>=open.marker.length&&!fence[2].trim())open=undefined;
      else open.block.body.push(line);
    } else if(fence) {
      const block={line:line.number,language:fence[2].trim().split(/\s+/,1)[0].toLowerCase(),section,body:[]};
      blocks.push(block);
      open={marker:fence[1],block};
    } else {
      const title=heading.exec(text);
      if(title&&title[1].length<=2)section=title[2];
      prose.push(line);
    }
  }
  return {prose,blocks};
}

const documents=files.map(file=>({file,...markdown(readFileSync(local(file),'utf8'))}));
// Inline destinations and reference definitions used by repository Markdown, not a renderer.
const links=/(?<!\\)!?\[((?:\\.|[^\]\\\n])*)\]\([ \t]*(?:<([^>\n]*)>|((?:\\.|[^\s()\\]|\([^()\s]*\))*))(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^()]*\)))?[ \t]*\)/g;
const definition=/^ {0,3}\[[^\]]+\]:[ \t]*(?:<([^>]+)>|(\S+))/;
const codeSpan=/(?<!`)(`+)(.*?)\1(?!`)/g;

function anchors(prose:Line[]):Set<string> {
  const result=new Set<string>();
  for(const [i,line] of prose.entries()) {
    const next=prose[i+1];
    const title=heading.exec(line.text)?.[2]??(next?.number===line.number+1&&/^ {0,3}(?:=+|-+)\s*$/.test(next.text)?line.text.trim():undefined);
    if(!title)continue;
    // GitHub keeps hyphens, underscores and Unicode letters, and suffixes colliding slugs.
    const slug=title.replace(links,'$1').replace(/<[^>]*>/g,'').replace(codeSpan,'$2')
      .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g,'$1$2').toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu,'').replace(/ /g,'-');
    let anchor=slug;
    for(let n=1;result.has(anchor);n++)anchor=`${slug}-${n}`;
    result.add(anchor);
  }
  return result;
}

function resolveLink(file:string,href:string):{target:string;fragment:string} {
  const hash=href.indexOf('#');
  const destination=(hash===-1?href:href.slice(0,hash)).split('?',1)[0];
  const path=decodeURIComponent(destination.replace(/\\([()])/g,'$1'));
  const target=path?posix.normalize(path.startsWith('/')?path.slice(1):posix.join(posix.dirname(file),path)):file;
  if(target==='..'||target.startsWith('../')||posix.isAbsolute(target)||target.includes('\\'))throw new Error('destination is not in the repository');
  return {target,fragment:hash===-1?'':decodeURIComponent(href.slice(hash+1))};
}

function checkIssues(issues:string[]):void {
  assert.ok(issues.length===0,`\n${issues.join('\n')}`);
}

test('local Markdown links lead to existing destinations and headings',()=>{
  const headings=new Map(documents.map(({file,prose})=>[file,anchors(prose)]));
  const issues:string[]=[];
  for(const {file,prose} of documents)for(const {number,text} of prose) {
    const line=text.replace(codeSpan,'');
    const reference=definition.exec(line);
    const destinations=reference?[reference[1]??reference[2]]:[...line.matchAll(links)].map(match=>match[2]??match[3]);
    for(const href of destinations) {
      if(/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href))continue;
      try {
        const {target,fragment}=resolveLink(file,href);
        if(!existsSync(local(target)))throw new Error(`missing destination ${target}`);
        if(fragment&&/\.md$/i.test(target)) {
          let targetHeadings=headings.get(target);
          if(!targetHeadings) {
            targetHeadings=anchors(markdown(readFileSync(local(target),'utf8')).prose);
            headings.set(target,targetHeadings);
          }
          if(!targetHeadings.has(fragment))throw new Error(`missing heading #${fragment} in ${target}`);
        }
      } catch(error) {
        issues.push(`${file}:${number}: ${href} — ${error instanceof Error?error.message:String(error)}`);
      }
    }
  }
  checkIssues(issues);
});

test('fenced JSON examples parse and model override examples meet the production schema',async()=>{
  const issues:string[]=[];
  for(const {file,blocks} of documents)for(const block of blocks) {
    if(block.language!=='json')continue;
    try {
      const example:unknown=JSON.parse(block.body.map(line=>line.text).join('\n'));
      if(file==='docs/configuration.md'&&block.section==='Exact-ID overrides') {
        assert.ok(example&&typeof example==='object'&&!Array.isArray(example),'expected an object keyed by exact model ID');
        // Application validates each exact-ID entry using the same schema as loadOverrides.
        for(const id of Object.keys(example))applyOverridesToRow({id},example as ModelOverrides);
      }
    } catch(error) {
      issues.push(`${file}:${block.line}: ${error instanceof Error?error.message:String(error)}`);
    }
  }
  try {
    await loadOverrides(fileURLToPath(local('overrides.example.json')));
  } catch(error) {
    issues.push(`overrides.example.json: ${error instanceof Error?error.message:String(error)}`);
  }
  checkIssues(issues);
});

const sourcePath=/(?<![\w./\\:@%-])((?:\.\.?[/\\])?(?:src|test)[/\\](?:[\w.-]+[/\\])*[\w.-]+\.(?:tsx?|[cm]ts))(?![\w/\\-]|\.[\w-])/g;

test('current docs and command examples reference existing repository TypeScript files',()=>{
  const issues:string[]=[];
  for(const {file,prose,blocks} of documents) {
    if(file==='CHANGELOG.md')continue;
    // The compatibility ledger below this heading cites old and upstream files as bare paths.
    // Explicit links in that ledger still have to work.
    const historical=file==='docs/compatibility.md'?prose.find(({text})=>text==='## Historical scope and baseline')?.number:undefined;
    for(const {number,text} of [...prose,...blocks.flatMap(block=>block.body)]) {
      if(historical!==undefined&&number>=historical)continue;
      const line=text.replace(/(?:[a-z][a-z\d+.-]*:\/\/|\/\/)[^\s<>"'`)]+/gi,'');
      for(const [,reference] of line.matchAll(sourcePath)) {
        const path=reference.replaceAll('\\','/');
        // A bare path or ./ in a command is relative to the checkout, not docs/.
        const target=path.startsWith('../')?posix.join(posix.dirname(file),path):posix.normalize(path);
        if(target.startsWith('../')||!statSync(local(target),{throwIfNoEntry:false})?.isFile())issues.push(`${file}:${number}: missing TypeScript file ${reference}`);
      }
    }
  }
  checkIssues(issues);
});
