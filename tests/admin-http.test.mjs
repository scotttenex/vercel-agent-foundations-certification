import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
const lib = new URL("../lib/", import.meta.url).href;
registerHooks({resolve(specifier,context,next){
  if(context.parentURL?.startsWith(lib) && specifier.startsWith(".") && !/\.[a-z]+$/.test(specifier)) return next(`${specifier}.ts`,context);
  return next(specifier,context);
}});
const {createAdminReplayStream} = await import("../lib/admin-http.ts");
const secret = "customer@example.invalid";
const input = {key:"customer",kind:"context",text:secret};
const parts = [
  {type:"model-call-start"},
  {type:"tool-input-start",id:"save",toolName:"saveMemory"},
  {type:"tool-input-delta",id:"save",delta:JSON.stringify(input)},
  {type:"tool-input-end",id:"save"},
  {type:"tool-call",toolName:"saveMemory",toolCallId:"save",input},
  {type:"tool-result",toolName:"saveMemory",toolCallId:"save",input,output:{status:"failed",message:"Sensitive content was not saved."},writeId:"rejected"},
  {type:"model-call-end"},{type:"finish"},
];
async function read(startIndex=0,frames=parts){
  const readable=new ReadableStream({start(c){for(const part of frames)c.enqueue(part);c.close();}});
  readable.getTailIndex=async()=>frames.length-1;
  const chunks=[];
  for await(const chunk of createAdminReplayStream({readable,returnValue:Promise.resolve()},"assistant",startIndex))chunks.push(chunk);
  return chunks;
}

for (const missingStart of [false,true]) test(`initial and every reconnect cursor redact memory arguments${missingStart ? " without a start frame" : ""}`,async()=>{
  const frames=missingStart ? parts.filter(part=>part.type!=="tool-input-start") : parts;
  const initial=await read(0,frames);
  assert.ok(!JSON.stringify(initial).includes(secret));
  assert.ok(initial.some(chunk=>chunk.type==="tool-input-delta" && chunk.inputTextDelta===""));
  const available=initial.find(chunk=>chunk.type==="tool-input-available");
  assert.deepEqual(available.input,{key:"shared-context",kind:"context",text:"Memory update requested."});
  for(let cursor=0;cursor<=initial.length;cursor++){
    const replay=await read(cursor,frames);
    assert.deepEqual(replay,initial.slice(cursor));
    assert.ok(!JSON.stringify(replay).includes(secret));
  }
});

test("a known non-memory tool retains its streamed input",async()=>{
  const frames=parts.map(part=>part.toolName ? {...part,toolName:"searchProducts"} : part);
  const chunks=await read(0,frames);
  assert.ok(chunks.some(chunk=>chunk.type==="tool-input-delta" && chunk.inputTextDelta===JSON.stringify(input)));
});
