import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { beforeEach } from "node:test";

const lib = new URL("../lib/", import.meta.url);
const source = code => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
globalThis.artifactFixture = { staged: [], stageError: false, authorized: true };
registerHooks({ resolve(specifier, context, next) {
  if (!context.parentURL?.startsWith(lib.href)) return next(specifier, context);
  if (specifier === "workflow") return source("export class FatalError extends Error {}");
  if (specifier === "./admin-auth") return source(`export async function readAdminIdentity() {
    if (!globalThis.artifactFixture.authorized) throw Error("Sign in again.");
  }`);
  if (specifier === "./admin-sandbox") return source(`export async function stageAdminArtifact(context,toolCallId,artifact) {
    const f=globalThis.artifactFixture; f.staged.push({context,toolCallId,artifact});
    return f.stageError ? {error:"Calculation workspace unavailable."} : {artifactId:artifact.artifactId};
  }`);
  if (specifier.startsWith(".") && !specifier.endsWith(".mjs")) {
    return { url: new URL(specifier + ".ts", context.parentURL).href, shortCircuit: true };
  }
  return next(specifier, context);
} });
const { prepareReturnsAnalysis, prepareSalesAnalysis, prepareInventoryAnalysis } = await import("../lib/admin-artifacts.ts");
const { adminAnalysisPreviewSchema } = await import("../lib/admin-contract.ts");
const context = { id:"conversation",authId:"login",ownerHash:"owner",messageId:"message",assistantId:"assistant",runId:"run" };
const from="2026-12-01", to="2026-12-15", analysisFetchedAt="2026-12-16T10:00:00Z";
const product={id:"mug",name:"Mug",slug:"mug",category:"mugs"};
const stock=(id,n=2)=>({productId:id,product:{...product,id,name:`Product ${id}`},stock:n,inStock:n>0,lowStock:n>0&&n<=5,updatedAt:analysisFetchedAt});
const page=(number,data,hasNextPage,totalPages=2)=>({data,analysisFetchedAt,meta:{pagination:{page:number,limit:1,total:totalPages,totalPages,hasNextPage,hasPreviousPage:number>1}}});
beforeEach(()=>Object.assign(globalThis.artifactFixture,{staged:[],stageError:false,authorized:true}));

test("analysis stages sanitized fetched records, not previews, and preserves observation time",async()=>{
  const row={id:"r",orderId:"o",callback:"private",items:[{productId:"mug",quantity:2}],reason:"private reason",status:"completed",scheduledFireAt:analysisFetchedAt,decision:"approved",refundAmount:100,notes:"private note",createdAt:from,updatedAt:to,processedAt:to};
  const result=await prepareReturnsAnalysis(context,"returns",{from,to,analysis:true,limit:1},{data:[row],meta:{from,to,count:1},analysisFetchedAt});
  assert.ok(adminAnalysisPreviewSchema.safeParse(result).success);
  const {artifact}=globalThis.artifactFixture.staged[0];
  assert.equal(artifact.fetchedAt,analysisFetchedAt);
  assert.equal(artifact.conversationId,context.id);
  assert.equal(artifact.runId,context.runId);
  assert.equal(artifact.toolCallId,"returns");
  assert.equal(artifact.requestedFilters.analysis,undefined);
  assert.doesNotMatch(JSON.stringify(artifact),/private|orderId|callback|notes/);
  assert.deepEqual(artifact.rows[0].items,[{productId:"mug",quantity:2}]);
  assert.equal(result.analysis.coverage.state,"partial");
  assert.ok(result.analysis.coverage.reasons.includes("returns_limit_reached"));
});

test("the full preview stays within 1.5 KiB and omits whole large rows",async()=>{
  const rows=Array.from({length:12},(_,i)=>({productId:`p${i}`,product:{...product,id:`p${i}`,name:"Long product ".repeat(40),price:100},unitsSold:10,ordersCount:5,revenue:1000,currency:"USD"}));
  const result=await prepareSalesAnalysis(context,"sales",{from,to,analysis:true},{data:rows,meta:{from,to,count:12,days:15,currency:"USD",totals:{unitsSold:120,ordersCount:60,revenue:12000}},analysisFetchedAt});
  assert.ok(Buffer.byteLength(JSON.stringify(result))<=1536);
  assert.ok(result.data.length<=3);
  assert.equal(result.analysis.omittedCount,12-result.data.length);
  assert.equal(globalThis.artifactFixture.staged[0].artifact.rows.length,12);
  for(const row of result.data) assert.equal(row.productName,rows[0].product.name);
});

test("inventory traversal preserves false filters and source pagination across authorized reads",async()=>{
  const requested=[];
  const input={analysis:true,lowStock:false,inStock:false,limit:1};
  const result=await prepareInventoryAnalysis(context,"inventory",input,page(1,[stock("a",0)],true),async filters=>{
    requested.push(filters); return page(2,[stock("b",0)],false);
  });
  assert.deepEqual(requested,[{lowStock:false,inStock:false,limit:1,page:2,analysis:true}]);
  const artifact=globalThis.artifactFixture.staged[0].artifact;
  assert.equal(artifact.rows.length,2);
  assert.equal(artifact.requestedFilters.analysis,undefined);
  assert.equal(artifact.sourceMetadata.pages.length,2);
  assert.equal(artifact.sourceMetadata.validatedPrefix,true);
  assert.equal(result.analysis.fetchedCount,2);
  assert.doesNotMatch(result.notice,/omitted rows remain/);
});

test("a repeated inventory page stops traversal and retains partial coverage",async()=>{
  let calls=0;
  const result=await prepareInventoryAnalysis(context,"inventory",{analysis:true,limit:1},page(1,[stock("a")],true),async()=>{
    calls++; return page(1,[stock("bad-page-only")],true);
  });
  assert.equal(calls,1);
  assert.equal(result.analysis.coverage.state,"partial");
  assert.ok(result.analysis.coverage.reasons.includes("inventory_pagination_inconsistent"));
  assert.deepEqual(globalThis.artifactFixture.staged[0].artifact.rows.map(row=>row.productId),["a"]);
  assert.deepEqual(result.data.map(row=>row.productId),["a"]);
});

test("invalid first inventory page cannot stage rows or trigger traversal",async()=>{
  const first=page(1,[stock("a")],true,1);
  const result=await prepareInventoryAnalysis(context,"inventory",{analysis:true,limit:1},first,async()=>assert.fail("invalid pagination"));
  assert.equal(globalThis.artifactFixture.staged.length,0);
  assert.ok(result.analysis.artifactUnavailable);
  assert.deepEqual(result.data,[]);
});

test("ordinary pagination inconsistencies stop before fetching the next page",async()=>{
  const result=await prepareInventoryAnalysis(context,"inventory",{analysis:true,limit:1},page(1,[stock("a")],true,3),async filters=>{
    assert.equal(filters.page,2);
    return page(2,[stock("bad-page-only")],true,4);
  });
  assert.ok(result.analysis.coverage.reasons.includes("inventory_pagination_inconsistent"));
  assert.deepEqual(result.data.map(row=>row.productId),["a"]);
});

test("staging failure preserves source preview but cannot supply a usable handle",async()=>{
  globalThis.artifactFixture.stageError=true;
  const rows=["a","b","c","d"].map(id=>stock(id));
  const first={...page(1,rows,false,1),meta:{pagination:{page:1,limit:50,total:4,totalPages:1,hasNextPage:false,hasPreviousPage:false}}};
  const result=await prepareInventoryAnalysis(context,"inventory",{analysis:true},first,async()=>assert.fail());
  assert.equal(result.analysis.artifactId,undefined);
  assert.match(result.analysis.artifactUnavailable,/unavailable/);
  assert.equal(result.data[0].productId,"a");
  assert.equal(result.analysis.omittedCount,1);
  assert.doesNotMatch(result.notice,/omitted rows remain/);

  globalThis.artifactFixture.stageError=false;
  const staged=await prepareInventoryAnalysis(context,"inventory",{analysis:true},first,async()=>assert.fail());
  assert.ok(staged.analysis.artifactId);
  assert.equal(staged.analysis.omittedCount,1);
  assert.match(staged.notice,/omitted rows remain/);
});

test("revoked authorization and missing observation stop before staging",async()=>{
  const result=page(1,[stock("a")],false,1);
  globalThis.artifactFixture.authorized=false;
  await assert.rejects(prepareInventoryAnalysis(context,"inventory",{analysis:true},result,async()=>assert.fail()));
  globalThis.artifactFixture.authorized=true;
  delete result.analysisFetchedAt;
  await assert.rejects(prepareInventoryAnalysis(context,"inventory",{analysis:true},result,async()=>assert.fail()));
  assert.equal(globalThis.artifactFixture.staged.length,0);
});
