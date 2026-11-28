import test from 'node:test';
import assert from 'node:assert/strict';
import {readAICapacity,capacityLevel,capacityControls,capacityMessage} from '../src/ui/ai-capacity.ts';
const make=(used=0)=>({day:'2026-11-25',resetAt:'2026-11-26T00:00:00.000Z',limitNeurons:20000,reservedNeurons:used,baselineNeurons:0,remainingReservationNeurons:20000-used,providerReportedUsage:false});
test('operator capacity accepts the configured recording allowance',()=>{
 const data={...make(19943),limitNeurons:400000,remainingReservationNeurons:380057};
 assert.equal(capacityControls(readAICapacity(data),Date.parse(data.day)).voice,true);
 assert.throws(()=>readAICapacity({...data,limitNeurons:400001,remainingReservationNeurons:380058}));
});
test('public availability does not invent numeric usage or reveal operator overrides',()=>{
 const data=readAICapacity({publicOnly:true,day:'2026-11-25',resetAt:'2026-11-26T00:00:00Z',level:'blocked',reservedNeurons:12345,bypassExpiresAt:'private'});
 assert.equal(capacityLevel(data,Date.parse('2026-11-25T12:00:00Z')),'blocked');assert.equal('reservedNeurons' in data,false);assert.equal('bypassExpiresAt' in data,false);
 assert.throws(()=>readAICapacity({...data,level:'bypassed'}));
});
test('temporary bypass permits development above the reference cap and expires without a stale browser allowance',()=>{
 const value=readAICapacity({...make(20000),reservedNeurons:21000,enforcementEnabled:false,bypassExpiresAt:'2026-11-25T13:00:00Z'});
 assert.equal(capacityLevel(value,Date.parse('2026-11-25T12:59:59Z')),'bypassed');
 assert.equal(capacityLevel(value,Date.parse('2026-11-25T13:00:00Z')),'blocked');
 assert.throws(()=>readAICapacity({...value,bypassExpiresAt:undefined}));
 assert.throws(()=>readAICapacity({...value,enforcementEnabled:'off'}));
});
test('warning starts at 95 percent; voice and chat stop separately before 100 percent',()=>{
 const now=Date.parse('2026-11-25T12:00:00Z');
 assert.equal(capacityLevel(readAICapacity(make(18999)),now),'available');
 const warning=capacityControls(readAICapacity(make(19000)),now);
 assert.equal(warning.level,'warning');assert.equal(warning.usedPercent,95);
 assert.equal(warning.chat,true);assert.equal(warning.voice,false);
 const nearlyFull=capacityControls(readAICapacity(make(19869)),now);
 assert.equal(nearlyFull.usedPercent,99);assert.equal(nearlyFull.chat,false);assert.equal(nearlyFull.voice,false);
 assert.equal(capacityLevel(readAICapacity(make(20000)),now),'blocked');
 assert.equal(capacityControls(readAICapacity(make(20000)),now).usedPercent,100);
 assert.equal(capacityLevel(readAICapacity(make()),Date.parse('2026-11-26T00:00:00Z')),'unknown');
 assert.equal(capacityLevel(undefined,now),'unknown');
});
test('new public data exposes the gauge and mode flags without exposing exact balances',()=>{
 const value=readAICapacity({publicOnly:true,day:'2026-11-25',resetAt:'2026-11-26T00:00:00Z',
     level:'warning',usedPercent:95,chat:true,voice:false,remainingReservationNeurons:1000});
 assert.equal(value.usedPercent,95);assert.equal(value.chat,true);assert.equal(value.voice,false);
 assert.equal('remainingReservationNeurons' in value,false);
 assert.throws(()=>readAICapacity({...value,usedPercent:101}));
 assert.throws(()=>readAICapacity({...value,usedPercent:94}));
 assert.throws(()=>readAICapacity({...value,chat:false,voice:true}));
});
test('unverified or inconsistent status cannot open AI controls; messages preserve access to saved work',()=>{
 for(const data of [null,{}, {...make(),providerReportedUsage:true},{...make(),remainingReservationNeurons:19999},{...make(),resetAt:'2026-11-25T01:00:00Z'},{...make(),limitNeurons:20001},{...make(),baselineNeurons:-1}]) assert.throws(()=>readAICapacity(data));
 assert.match(capacityMessage(),/saved conversation and reviewed actions/);
});
