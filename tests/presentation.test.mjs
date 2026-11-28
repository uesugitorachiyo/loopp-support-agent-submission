import test from 'node:test';
import assert from 'node:assert/strict';
import {presentation,initialChat,desktopSubmit} from '../src/ui/presentation.ts';
const phone={width:390,height:844,top:0},desk={width:1440,height:900,top:0},keyboard={width:390,height:400,top:0};
test('A to B to D retains the compatible text presentation and normalizes rotation',()=>{
 let s={open:false,mode:'sheet',returnMode:'sheet'};
 s=presentation(s,{type:'open',viewport:phone});assert.equal(s.mode,'sheet');
 s=presentation(s,{type:'expand',viewport:phone});assert.equal(s.mode,'fullscreen');
 s=presentation(s,{type:'voice',viewport:phone});assert.equal(s.returnMode,'fullscreen');
 s=presentation(s,{type:'viewport',viewport:desk});assert.equal(s.mode,'voice');assert.equal(s.returnMode,'panel');
 s=presentation(s,{type:'end',viewport:desk});assert.equal(s.mode,'panel');
 s=presentation(s,{type:'close',viewport:desk});assert.equal(s.open,false);
 assert.equal(initialChat(keyboard),'fullscreen');
});
test('short visual viewport promotes sheet without involuntarily ending voice',()=>{
 let s={open:true,mode:'sheet',returnMode:'sheet'};
 s=presentation(s,{type:'viewport',viewport:keyboard});assert.equal(s.mode,'fullscreen');
 s=presentation(s,{type:'voice',viewport:keyboard});assert.equal(s.mode,'voice');
 s=presentation(s,{type:'collapse',viewport:phone});assert.equal(s.mode,'voice');
 s=presentation(s,{type:'end',viewport:phone});assert.equal(s.mode,'fullscreen');
});
test('desktop Enter never submits IME composition or Shift Enter; mobile uses Send',()=>{
 const e={key:'Enter',shiftKey:false,isComposing:false,keyCode:13};
 assert.equal(desktopSubmit(e,desk),true);assert.equal(desktopSubmit({...e,isComposing:true},desk),false);
 assert.equal(desktopSubmit({...e,keyCode:229},desk),false);assert.equal(desktopSubmit({...e,shiftKey:true},desk),false);assert.equal(desktopSubmit(e,phone),false);
});

test('resizing an open panel to a tall phone leaves the calendar visible above chat',()=>{
 const panel={open:true,mode:'panel',returnMode:'panel'};
 const sheet=presentation(panel,{type:'viewport',viewport:phone});
 assert.deepEqual(sheet,{open:true,mode:'sheet',returnMode:'sheet'});
 assert.deepEqual(presentation(sheet,{type:'viewport',viewport:desk}),panel);
});
