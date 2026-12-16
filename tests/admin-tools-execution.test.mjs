import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { beforeEach } from "node:test";
import { safeValidateUIMessages } from "ai";

const lib=new URL("../lib/",import.meta.url);
const stub=code=>({url:`data:text/javascript,${encodeURIComponent(code)}`,shortCircuit:true});
const fixture=globalThis.adminExecutionFixture={events:[],staged:[],executions:0,deny:false};
registerHooks({resolve(specifier,context,next){
  if(!context.parentURL?.startsWith(lib.href))return next(specifier,context);
  if(specifier==="workflow")return stub(`export class FatalError extends Error{}; export class RetryableError extends Error{}; export const getStepMetadata=()=>({attempt:1,maxAttempts:3});`);
  if(specifier==="./admin-auth")return stub(`export class AdminAuthError extends Error{}; export async function readAdminIdentity(id,ownerHash){globalThis.adminExecutionFixture.events.push("auth");return{id,ownerHash,expiresAt:Date.now()+60000};}`);
  if(specifier==="./admin-tool-budget")return stub(`
    export class AdminToolBudgetError extends Error{};
    export async function acceptAdminToolInput(_c,name,id,input,options){globalThis.adminExecutionFixture.events.push(["input",name,id,input,options]);}
    export async function reserveAdminToolOutput(_c,id,bytes){const f=globalThis.adminExecutionFixture;f.events.push(["reserve",id,bytes]);if(f.deny)throw new AdminToolBudgetError();}
    export async function recordAdminToolOutput(_c,id,output){globalThis.adminExecutionFixture.events.push(["output",id,output]);}
  `);
  if(specifier==="./admin-sandbox")return stub(`
    export async function executeAdminBash(context,id){const f=globalThis.adminExecutionFixture;f.executions++;f.events.push("execute");return{operationId:"operation",assistantId:context.assistantId,toolCallId:id,status:"completed",exitCode:0,stdout:"3",stderr:"",truncated:false,verified:false};}
    export async function saveAdminMemory(context,id,input){const f=globalThis.adminExecutionFixture;f.executions++;f.events.push("save");return{operationId:"operation",assistantId:context.assistantId,toolCallId:id,status:"saved",revision:1,key:input.key};}
    export async function loadAdminMemory(_context,receiptId){const f=globalThis.adminExecutionFixture;f.refreshId=receiptId;return f.memoryLoad??{status:"loaded",context:"updated preferences",revision:1};}
    export async function stageAdminArtifact(_c,_id,artifact){globalThis.adminExecutionFixture.staged.push(artifact);return{artifactId:artifact.artifactId};}
    export async function getAnalysisResult(){return{status:"unavailable",message:"Not found."};}
  `);
  if(specifier==="./admin-session")return stub(`export async function updateAdminConversationMemory(_context,value){globalThis.adminExecutionFixture.privateMemory=value;return value;}`);
  if(specifier==="./api")return stub(`
    export class ApiRequestError extends Error{};
    const unavailable=async()=>{throw Error("unexpected store read")};
    export const getBackOfficeSupportTickets=unavailable,getBackOfficeReturns=unavailable,getBackOfficeStock=unavailable,getCategories=unavailable,getProductById=unavailable,getProductsPage=unavailable,getProductStock=unavailable;
    export async function getBackOfficeSales(input){
      const f=globalThis.adminExecutionFixture;f.events.push(["store",input]);if(f.fail)throw Error("Store unavailable");
      return{data:[{productId:"p",product:{id:"p",name:"Mug",slug:"mug",category:"mugs",price:100},unitsSold:3,ordersCount:2,revenue:300,currency:"USD"}],meta:{from:"2026-12-01",to:"2026-12-15",days:15,count:1,currency:"USD",totals:{unitsSold:3,ordersCount:2,revenue:300}}};
    }
  `);
  if(specifier.startsWith(".")&&!specifier.endsWith(".mjs"))return{url:new URL(specifier+".ts",context.parentURL).href,shortCircuit:true};
  return next(specifier,context);
}});
const {createAdminTools}=await import("../lib/admin-tools.ts");
const context={id:"conversation",authId:"login",ownerHash:"owner",messageId:"request",assistantId:"assistant",runId:"run"};
const owner={id:context.authId,ownerHash:context.ownerHash};
let tools;
beforeEach(()=>{Object.assign(fixture,{events:[],staged:[],executions:0,deny:false,memoryLoad:undefined,privateMemory:undefined,refreshId:undefined,fail:false});tools=createAdminTools(owner,context);});
const options={toolCallId:"call",messages:[]};
async function invoke(name,input){await tools[name].onInputAvailable({...options,input});return tools[name].execute(input,options);}

test("every admin tool charges inputs; commands reserve before dispatch and persist output before returning",async()=>{
  assert.ok(Object.values(tools).every(tool=>typeof tool.onInputAvailable==="function"));
  const result=await invoke("bash",{mode:"script",description:"Small fixture",artifactIds:[],script:"printf 3"});
  const events=fixture.events.filter(event=>event!=="auth");
  assert.deepEqual(events.map(event=>typeof event==="string"?event:event[0]),["input","reserve","execute","output"]);
  assert.equal(events[1][2],3072);
  assert.equal(events.at(-1)[2],result);
});

test("denied reservations never dispatch a command or save",async()=>{
  fixture.deny=true;
  const result=await invoke("bash",{mode:"script",description:"Fixture",artifactIds:[],script:"printf 3"});
  assert.equal(result.status,"failed");
  assert.equal(fixture.executions,0);
});

test("memory rejects credentials and customer details without echoing them",async()=>{
  process.env.ADMIN_PASSWORD="private-fixture-value";
  for(const text of ["admin password private-fixture-value","Write to customer@example.invalid","private-fixture-value"]){
    const result=await invoke("saveMemory",{key:"preference",kind:"context",text});
    assert.equal(result.status,"failed");
    assert.ok(!JSON.stringify(result).includes(text));
  }
  assert.equal(fixture.executions,0);
  const result=await invoke("saveMemory",{key:"reporting",kind:"preference",text:"Use calendar weeks."});
  assert.equal(result.status,"saved");
  assert.equal(fixture.executions,1);
  assert.equal(fixture.refreshId,"$memory-refresh:call");
  assert.deepEqual(fixture.privateMemory,{status:"loaded",context:"updated preferences",revision:1});
});

test("analysis preparation is removed from API filters and only source records are staged",async()=>{
  const result=await invoke("getSalesAnalytics",{analysis:true,from:"2026-12-01",to:"2026-12-15"});
  assert.deepEqual(fixture.events.find(event=>Array.isArray(event)&&event[0]==="store")[1],{from:"2026-12-01",to:"2026-12-15"});
  assert.equal(fixture.staged.length,1);
  assert.equal(fixture.staged[0].rows[0].unitsSold,3);
  assert.equal(fixture.staged[0].runId,"run");
  assert.equal(result.analysis.artifactId,fixture.staged[0].artifactId);
  assert.ok(Buffer.byteLength(JSON.stringify(result))<=1536);
});

test("ordinary reads preserve the original full metadata and do not stage artifacts",async()=>{
  const result=await invoke("getSalesAnalytics",{from:"2026-12-01",to:"2026-12-15"});
  assert.equal(result.meta.totals.revenue,300);
  assert.equal(result.analysis,undefined);
  assert.equal(result.analysisFetchedAt,undefined);
  assert.equal(fixture.staged.length,0);
});

test("schema-only tool registries cannot execute Sandbox operations without canonical turn context",async()=>{
  const schemaOnly=createAdminTools(owner);
  await assert.rejects(async()=>schemaOnly.bash.execute({mode:"script",description:"Fixture",artifactIds:[],script:"printf 3"},options),/authenticated admin conversation/);
  assert.equal(fixture.executions,0);
});


test("a committed correction cannot leave stale context when its refresh is unavailable",async()=>{
  fixture.memoryLoad={status:"unavailable",context:"",notice:"The workspace is busy."};
  const result=await invoke("saveMemory",{key:"reporting",kind:"correction",text:"Use ISO weeks."});
  assert.equal(result.status,"saved");
  assert.equal(fixture.privateMemory.status,"unavailable");
  assert.equal(fixture.privateMemory.context,"");
  assert.equal(fixture.privateMemory.revision,1);
});


test("failed analysis reads remain valid history for the next conversation turn",async()=>{
  fixture.fail=true;
  for(const name of ["getReturnsHistory","getInventoryStock","getSalesAnalytics"]){
    const input={analysis:true};
    const output=await invoke(name,input);
    assert.ok(output.error);
    assert.equal(output.analysisFetchedAt,undefined);
    const messages=[{id:"assistant",role:"assistant",parts:[{type:`tool-${name}`,state:"output-available",toolCallId:"call",input,output}]},
      {id:"next",role:"user",parts:[{type:"text",text:"Try again."}]}];
    const validated=await safeValidateUIMessages({messages,tools:createAdminTools(owner)});
    assert.equal(validated.success,true);
  }
});

test("sensitive memory is redacted before the budget retains operation input",async()=>{
  await invoke("saveMemory",{key:"customer",kind:"context",text:"customer@example.invalid"});
  const accepted=fixture.events.find(event=>Array.isArray(event)&&event[0]==="input");
  assert.deepEqual(accepted[4],{retainedInput:{key:"rejected-memory",kind:"context",text:"Sensitive content was not saved."}});
});
