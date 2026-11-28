import test from 'node:test';
import assert from 'node:assert/strict';
import {parseRecordingIntent} from '../src/dental/agent-intent.ts';
import {recordingSpeech} from '../src/dental/recording-tts.ts';

test('membership plus availability keeps its scope unless another service is grounded',()=>{
    const mixed={intent:'search',dateFrom:'2026-12-16',includePolicy:true,mixedBoundary:true,boundaryReason:'other_service'};
    const clean={intent:'search',dateFrom:'2026-12-16',includePolicy:true};
    assert.deepEqual(parseRecordingIntent(JSON.stringify(mixed),'Explain membership then check openings.'),clean);
    const evidenced=JSON.stringify({...mixed,otherServiceQuote:'whitening'});
    assert.deepEqual(parseRecordingIntent(evidenced,'Also check whitening and cleaning.'),mixed);
    assert.deepEqual(parseRecordingIntent(evidenced,'Explain my plan and check openings.'),clean);
});

test('recording speech recovers transient failures for the same sentence and records status',async()=>{
    const statuses=[];
    const replies=[new Response(null,{status:503,headers:{'retry-after':'0'}}),new Response('audio')];
    const bytes=await recordingSpeech(async()=>replies.shift(),undefined,(attempt,status)=>statuses.push([attempt,status]));
    assert.equal(new TextDecoder().decode(bytes),'audio');
    assert.deepEqual(statuses,[[1,503],[2,200]]);
    for(const status of [400,403,429]) {
        let calls=0;
        assert.equal(await recordingSpeech(async()=>{calls++;return new Response(null,{status,headers:{'retry-after':'60'}})},undefined,()=>{}),null);
        assert.equal(calls,1);
    }
});
