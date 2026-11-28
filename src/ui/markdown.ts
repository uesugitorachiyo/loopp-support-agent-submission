export type MarkdownBlock={kind:"paragraph"|"heading"|"code";text:string}|{kind:"list";ordered:boolean;items:string[]};
export function responseBlocks(text:string,compact=false){return markdownBlocks(compact?text.replace(/^According to the current fictional policy:\s*/,""):text);}
export function markdownBlocks(text:string):MarkdownBlock[]{
 const lines=text.replace(/\r\n/g,"\n").split("\n"),out:MarkdownBlock[]=[];
 for(let i=0;i<lines.length;){
  if(!lines[i].trim()){i++;continue;}
  if(/^\s*```/.test(lines[i])){const content:string[]=[];i++;while(i<lines.length&&!/^\s*```\s*$/.test(lines[i]))content.push(lines[i++]);if(i<lines.length)i++;out.push({kind:"code",text:content.join("\n")});continue;}
  if(/^#{1,6}\s/.test(lines[i])){out.push({kind:"heading",text:lines[i++].replace(/^#{1,6}\s+/,"")});continue;}
  const marker=/^\s*(?:([-*])|\d+[.)])\s+(.+)/.exec(lines[i]);
  if(marker){const ordered=!marker[1],items:string[]=[];while(i<lines.length){const m=/^\s*(?:([-*])|\d+[.)])\s+(.+)/.exec(lines[i]);if(!m||!m[1]!==ordered)break;items.push(m[2]);i++;}out.push({kind:"list",ordered,items});continue;}
  const content=[lines[i++]];while(i<lines.length&&lines[i].trim()&&!/^\s*(?:```|#{1,6}\s|[-*]\s|\d+[.)]\s)/.test(lines[i]))content.push(lines[i++]);out.push({kind:"paragraph",text:content.join("\n")});
 }
 return out;
}
export type InlinePart={kind:"text"|"strong"|"code";text:string}|{kind:"source";text:string;href:string};
export function markdownInline(text:string):InlinePart[]{
 const out:InlinePart[]=[];const regex=/\[([^\]\n]+)\]\((\/api\/policy-sources\/[A-Za-z0-9-]+\/[a-z0-9.-]+#L\d+-L\d+)\)|\*\*([^*\n]+)\*\*|`([^`\n]+)`/g;let end=0;
 for(const m of text.matchAll(regex)){if(m.index!>end)out.push({kind:"text",text:text.slice(end,m.index)});out.push(m[2]?{kind:"source",text:m[1],href:m[2]}:m[3]?{kind:"strong",text:m[3]}:{kind:"code",text:m[4]});end=m.index!+m[0].length;}
 if(end<text.length)out.push({kind:"text",text:text.slice(end)});return out;
}
