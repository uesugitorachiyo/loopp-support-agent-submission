import test from 'node:test';import assert from 'node:assert/strict';
import {markdownBlocks,markdownInline,responseBlocks} from '../src/ui/markdown.ts';
import {formatDentalReply} from '../src/ui/dental-reply.ts';
test('compact source rendering retains heading-only eligibility and every condition',()=>{
 const blocks=responseBlocks('According to the current fictional policy:\n\n## Premium annual plans\n\nRefund within30days. Only verified duplicate charges qualify.',true);
 assert.deepEqual(blocks,[{kind:'heading',text:'Premium annual plans'},{kind:'paragraph',text:'Refund within30days. Only verified duplicate charges qualify.'}]);
});
test('safe markdown subset preserves headings, ordered/unordered lists and fenced code content',()=>{
 const parts=markdownBlocks('## Policy\n\n- condition one\n- condition two\n\n1. Check\n2. Confirm\n\n```js\n# not a heading\n<script>unsafe()</script>\n```');
 assert.deepEqual(parts.map(p=>p.kind),['heading','list','list','code']);assert.equal(parts[1].ordered,false);assert.equal(parts[2].ordered,true);assert.match(parts[3].text,/# not a heading/);assert.match(parts[3].text,/<script>/);
});
test('only the local verified citation syntax becomes a link, HTML and other URLs stay escaped text',()=>{
 const parts=markdownInline('**exact conditions** and `code` [source](/api/policy-sources/demo/2.0#L9-L11) <img src=x> [bad](javascript:alert(1))');
 assert.equal(parts.filter(p=>p.kind==='source').length,1);assert.equal(parts.find(p=>p.kind==='source').href,'/api/policy-sources/demo/2.0#L9-L11');assert.equal(parts.some(p=>p.kind==='strong'),true);assert.equal(parts.some(p=>p.kind==='code'),true);assert.match(parts.at(-1).text,/<img.*javascript:/);
});

test('openings preceded by membership rules keep those rules first on screen',()=>{
 const policy='Your care member plan allows booking from 2026-11-27 through 2026-12-26, inclusive. [Care-member scheduling plan](/api/policy-sources/POL-MEMBERSHIP-CARE-001/1.0.0#L17-L21)';
 const first='Monday, November 30, 2026, 9:00 AM to 10:00 AM PST with Demo Hygienist A (Demo Chair A)';
 const second='Tuesday, December 1, 2026, 10:00 AM to 11:00 AM PST with Demo Hygienist C (Demo Chair C)';
 const reply=formatDentalReply(policy+' Available cleanings: 1. '+first+'. 2. '+second+'. Which option would you like? Nothing has been held.');
 const blocks=markdownBlocks(reply);
 assert.equal(blocks[0].text,policy);
 assert.equal(blocks[2].ordered,true);
 assert.equal(blocks[2].items.length,2);
 assert.match(blocks[2].items[1],/\*\*Tuesday, December 1, 2026, 10:00 AM to 11:00 AM PST\*\*/);
 assert.match(blocks[3].text,/Pick an option or ask me to check another time\..*Nothing has been held/s);
 assert.equal(formatDentalReply('Nothing has been held.'),undefined);
});

test('a dental confirmation keeps the full booking reference distinct from the appointment details',()=>{
 const slot='Tuesday, December 1, 2026, 10:00 AM to 11:00 AM PST with Demo Hygienist C (Demo Chair C)';
 const reference='appointment_1234-abcd';
 const reply=formatDentalReply('Your routine cleaning is booked for '+slot+'. Your saved appointment reference is '+reference+'.');
 const blocks=markdownBlocks(reply);
 assert.equal(blocks[0].text,'**Your routine cleaning is booked.**');
 assert.equal(markdownInline(blocks[2].text).find(part=>part.kind==='code').text,reference);
});
