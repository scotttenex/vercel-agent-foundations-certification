import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach } from "node:test";
import { safeValidateUIMessages } from "ai";

const lib=new URL("../lib/",import.meta.url);
const stub=code=>({url:`data:text/javascript,${encodeURIComponent(code)}`,shortCircuit:true});
const fixture=globalThis.adminExecutionFixture={events:[],staged:[],executions:0,deny:false};
registerHooks({resolve(specifier,context,next){
  if(!context.parentURL?.startsWith(lib.href))return next(specifier,context);
  if(specifier==="server-only")return stub("");
  if(specifier==="@vercel/oidc")return stub(`export const getContext=()=>({headers:{"x-vercel-oidc-token":globalThis.adminExecutionFixture.oidcHeader}});`);
  if(specifier==="workflow")return stub(`export class FatalError extends Error{}; export class RetryableError extends Error{}; export const getStepMetadata=()=>({attempt:1,maxAttempts:3});`);
  if(specifier==="./admin-auth")return stub(`export class AdminAuthError extends Error{}; export async function readAdminIdentity(id,ownerHash){globalThis.adminExecutionFixture.events.push("auth");return{id,ownerHash,expiresAt:Date.now()+60000};}`);
  if(specifier==="./admin-tool-budget")return stub(`
    export class AdminToolBudgetError extends Error{};
    export const adminRejectedMemoryInput={key:"rejected-memory",kind:"context",text:"Sensitive content was not saved."};
    export const adminRejectedMemoryMessage="Save a business preference or context without credentials or customer details.";
    export async function acceptAdminToolInput(_c,name,id,input,options){globalThis.adminExecutionFixture.events.push(["input",name,id,input,options]);}
    export async function reserveAdminToolOutput(_c,id,bytes,memory){const f=globalThis.adminExecutionFixture;f.events.push(["reserve",id,bytes]);if(f.deny)throw new AdminToolBudgetError();return !memory?.sensitive;}
    export async function recordAdminToolOutput(_c,id,output){globalThis.adminExecutionFixture.events.push(["output",id,output]);return output;}
  `);
  if(specifier==="./admin-sandbox")return stub(`
    export async function executeAdminBash(context,id,input){const f=globalThis.adminExecutionFixture;f.executions++;f.events.push("execute");const stdout=f.runScript?f.runScript(input):"3";return{operationId:"operation",assistantId:context.assistantId,toolCallId:id,status:"completed",exitCode:0,stdout,stderr:"",truncated:false,verified:false};}
    export async function saveAdminMemory(context,id,input){const f=globalThis.adminExecutionFixture;f.executions++;f.events.push("save");return{operationId:"operation",assistantId:context.assistantId,toolCallId:id,status:"saved",revision:1,key:input.key};}
    export async function loadAdminMemory(_context,receiptId){const f=globalThis.adminExecutionFixture;f.refreshId=receiptId;return f.memoryLoad??{status:"loaded",context:"updated preferences",revision:1};}
    export async function stageAdminArtifact(_c,_id,artifact){globalThis.adminExecutionFixture.staged.push(artifact);return{artifactId:artifact.artifactId};}
    export async function getAnalysisResult(){return{status:"unavailable",message:"Not found."};}
  `);
  if(specifier==="./admin-session")return stub(`export async function recordAdminMemorySave(context,id,receipt,loaded){globalThis.adminExecutionFixture.savedMemory={context,id,receipt,loaded};}`);
  if(specifier==="./api")return stub(`
    export class ApiRequestError extends Error{};
    const unavailable=async()=>{throw Error("unexpected store read")};
    export async function getBackOfficeSupportTickets(input){ const f=globalThis.adminExecutionFixture;f.events.push(["store",input]);return f.tickets; }
    export const getBackOfficeReturns=unavailable,getBackOfficeStock=unavailable,getCategories=unavailable,getProductById=unavailable,getProductsPage=unavailable,getProductStock=unavailable;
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
beforeEach(()=>{Object.assign(fixture,{events:[],staged:[],executions:0,deny:false,runScript:undefined,tickets:undefined,memoryLoad:undefined,savedMemory:undefined,refreshId:undefined,fail:false});tools=createAdminTools(owner,context);});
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
  assert.deepEqual(fixture.savedMemory,{context,id:"call",receipt:result,loaded:{status:"loaded",context:"updated preferences",revision:1}});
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


test("an unavailable refresh is recorded alongside the confirmed save",async()=>{
  fixture.memoryLoad={status:"unavailable",context:"",notice:"The workspace is busy."};
  const result=await invoke("saveMemory",{key:"reporting",kind:"correction",text:"Use ISO weeks."});
  assert.equal(result.status,"saved");
  assert.deepEqual(fixture.savedMemory.receipt, result);
  assert.equal(fixture.savedMemory.receipt.revision, 1);
  assert.deepEqual(fixture.savedMemory.loaded, fixture.memoryLoad);
});


test("failed analysis reads remain valid history for the next conversation turn",async()=>{
  fixture.fail=true;
  for(const name of ["getSupportTickets","getReturnsHistory","getInventoryStock","getSalesAnalytics"]){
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

test("configured Sandbox and request OIDC credentials never reach retained input or a save", async t => {
  const directory = await mkdtemp(join(tmpdir(), "admin-memory-credential-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tokenFile = join(directory, "oidc");
  const fileValue = "fixture-oidc-file-value";
  await writeFile(tokenFile, `${fileValue}\n`);
  const configured = {
    VERCEL_TOKEN: "fixture-sandbox-token-value",
    VERCEL_OIDC_TOKEN: "fixture-oidc-environment-value",
    VERCEL_OIDC_TOKEN_FILE: tokenFile,
  };
  for (const [name, value] of Object.entries(configured)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  fixture.oidcHeader = "fixture-oidc-request-value";
  t.after(() => { delete fixture.oidcHeader; });
  for (const value of [configured.VERCEL_TOKEN, configured.VERCEL_OIDC_TOKEN, fixture.oidcHeader, fileValue]) {
    for (const field of ["key", "text"]) {
      const result = await invoke("saveMemory", { key: "period", kind: "context", text: "Use calendar weeks.", [field]: value });
      const accepted = fixture.events.findLast(event => Array.isArray(event) && event[0] === "input");
      assert.deepEqual(accepted[4]?.retainedInput, { key: "rejected-memory", kind: "context", text: "Sensitive content was not saved." });
      assert.equal(result.status, "failed");
      assert.ok(!JSON.stringify(result).includes(value));
    }
  }
  assert.equal(fixture.executions, 0);
});

const ticketFilters = { from: "2026-12-01", to: "2026-12-15", status: "open", category: "shipping", priority: "urgent", assignee: "alex" };
const ticket = {
  ...ticketFilters, id: "t1", subject: "private", messagePreview: "private", customerEmail: "private@example.invalid",
  relatedOrderId: "private", relatedReturnId: "private", customerId: "private",
  createdAt: "2026-12-03T12:00:00Z", updatedAt: "2026-12-04T12:00:00Z", lastMessageAt: "2026-12-04T12:00:00Z",
};
function readTickets(data, filters = {}, meta = {}) {
  fixture.tickets = { data, meta: { from: ticketFilters.from, to: ticketFilters.to, count: data.length, ...meta } };
  return invoke("getSupportTickets", { ...ticketFilters, ...filters, analysis: true });
}

test("support analysis strips the flag, stages only ticket facts and makes all rows available to a script", async () => {
  const result = await readTickets(Array.from({length: 8}, (_, i) => ({...ticket, id: "t" + i})), {limit: 8});
  assert.deepEqual(fixture.events.find(event => event[0] === "store")?.[1], {...ticketFilters, limit: 8});
  const [artifact] = fixture.staged;
  assert.equal(artifact.sourceKind, "support");
  assert.equal(artifact.artifactId, result.analysis.artifactId);
  assert.equal(artifact.runId, context.runId);
  assert.ok(Number.isFinite(Date.parse(artifact.fetchedAt)));
  assert.deepEqual(artifact.requestedFilters, {...ticketFilters, limit: 8});
  assert.deepEqual(artifact.responseWindow, {from: ticketFilters.from, to: ticketFilters.to});
  assert.deepEqual(Object.keys(artifact.rows[0]).sort(), ["assignee","category","createdAt","id","lastMessageAt","priority","status","updatedAt"]);
  assert.doesNotMatch(JSON.stringify([result,artifact]), /private|relatedOrder|relatedReturn|customer|subject|messagePreview/);
  assert.equal(result.analysis.coverage.state, "partial");
  assert.equal(tools.getSupportTickets.outputSchema.safeParse(result).success, true);
  assert.equal(tools.getSupportTickets.outputSchema.safeParse({...result, data:[ticket]}).success, false);
  assert.ok(result.analysis.coverage.reasons.includes("support_limit_reached"));
  assert.ok(result.data.length <= 3 && Buffer.byteLength(JSON.stringify(result)) <= 1536);
  assert.equal(result.analysis.omittedCount, 8 - result.data.length);
  const dir = await mkdtemp(join(tmpdir(), "support-analysis-"));
  try {
    const path = join(dir, artifact.artifactId + ".json");
    await writeFile(path, JSON.stringify(artifact));
    const {execFileSync} = await import("node:child_process");
    const script = 'console.log(require(process.argv[1]).rows.filter(row => row.priority === "urgent").length)';
    fixture.runScript = input => {
      assert.deepEqual(input.artifactIds, [artifact.artifactId]);
      assert.equal(input.mode, "script");
      assert.equal(input.script, `node -e '${script}' /inputs/${artifact.artifactId}.json`);
      return execFileSync(process.execPath, ["-e",script,path], {encoding:"utf8"});
    };
    const command = await invoke("bash", {
      mode: "script", description: "Count urgent tickets", artifactIds: [result.analysis.artifactId],
      script: `node -e '${script}' /inputs/${result.analysis.artifactId}.json`,
    });
    assert.equal(command.stdout.trim(), "8");
    assert.equal(command.verified, false);
  } finally { await rm(dir, {recursive:true, force:true}); }
  const {computeAdminAnalysisReport} = await import("../lib/admin-analysis.ts");
  for (const kind of ["return-rate", "low-stock-top-sellers"]) {
    assert.throws(() => computeAdminAnalysisReport({kind}, [artifact,artifact]), /required source kind/);
  }
});

test("support analysis distinguishes empty, inconsistent, uncertain and failed reads", async () => {
  const empty = await readTickets([]);
  assert.equal(empty.analysis.fetchedCount, 0);
  assert.ok(empty.analysis.artifactId);
  const inconsistent = await readTickets([{...ticket, priority:"normal", createdAt:"2026-11-01T00:00:00Z"}], {}, {count:2, to:"2026-12-14"});
  assert.equal(inconsistent.analysis.coverage.state, "partial");
  for (const reason of ["support_count_mismatch","support_filter_mismatch","support_timestamp_outside_window","requested_window_differs"]) {
    assert.ok(inconsistent.analysis.coverage.reasons.includes(reason));
  }
  const uncertain = await readTickets([{...ticket, createdAt:"invalid"}]);
  assert.notEqual(uncertain.analysis.coverage.state, "complete");
  assert.ok(uncertain.analysis.coverage.reasons.includes("support_timestamp_invalid"));
  const repeated = await readTickets([ticket,ticket]);
  assert.ok(repeated.analysis.coverage.reasons.includes("support_duplicate_tickets"));
  const failed = await readTickets([{...ticket, priority:"bad"}]);
  assert.equal(failed.meta, null);
  assert.equal(fixture.staged.length, 4);
});
