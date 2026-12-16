import test from "node:test";
import assert from "node:assert/strict";
import {runScheduledCatalogReview} from "../scheduled-catalog-review.mjs";
const at=Date.parse("2026-12-16T23:00:00Z");
function fixture(){
 const scope={version:1, reviewId:"11111111-1111-4111-8111-111111111111", dispatchId:"22222222-2222-4222-8222-222222222222",
 operationId:"gha-123-1-capture",runId:"123",jobId:"456",workflowId:"789",repository:"example/backup",projectRef:"p".repeat(20),
 failedHead:"a".repeat(40),fixedHead:"b".repeat(40),evidenceCommit:"c".repeat(40),reason:"source_catalog_changed",fromUTC:new Date(at-1000).toISOString(),untilUTC:new Date(at+60000).toISOString(),
 catalogReview:{format:"source-catalog-diagnostic-retry-v1",observedKey:"monitor:xfinder-health",sourceChangeUTC:new Date(at-60000).toISOString(),observedAtUTC:new Date(at-2000).toISOString(),maxAutomaticRetries:1}};
 const env={AUTOMATIC_CATALOG_REVIEW_SCHEDULED_ENABLED:"true",AUTOMATIC_FAILURE_REVIEW_ENABLED:"true",AUTOMATIC_FAILURE_REVIEW_JSON:JSON.stringify(scope),
 CAPTURE_ENABLED:"false",AUTOMATIC_DISPATCH_ENABLED:"false",AUTOMATIC_CAPACITY_RENEWAL_ENABLED:"false",CAPACITY_VALIDATION_ENABLED:"false",BACKUP_REPOSITORY:scope.repository,PROJECT_REF:scope.projectRef};
 let calls=0;const logs=[];const result={status:"automatic_failure_reviewed_retry_not_dispatched",reviewId:scope.reviewId,operationId:scope.operationId,
 catalogDiagnosticRetryReviewed:true,captureTriggered:false,budgetReservationsPreserved:true,monthlyCounterUnchanged:true,successHealthUnchanged:true};
 const stub={reviewAutomaticFailure:async input=>{calls++;assert.deepEqual(input,{reviewId:scope.reviewId,action:"reconcile"});return result;}};
 return {env,scope,stub,result,logs, calls:()=>calls,run:()=>runScheduledCatalogReview(env,stub,{now:()=>at,log:r=>logs.push(r)})};
}
test("scheduled catalog review has no dispatch or capture port and emits only bounded receipt",async()=>{const f=fixture();assert.equal((await f.run()).ready,true);assert.equal(f.calls(),1);assert.equal(f.logs[0].captureTriggered,false)});
for(const [name,change] of [
 ["default",f=>delete f.env.AUTOMATIC_CATALOG_REVIEW_SCHEDULED_ENABLED],
 ["expired",f=>{f.scope.untilUTC=new Date(at-1).toISOString();f.env.AUTOMATIC_FAILURE_REVIEW_JSON=JSON.stringify(f.scope)}],
 ["capture open",f=>f.env.CAPTURE_ENABLED="true"],
 ["dispatch open",f=>f.env.AUTOMATIC_DISPATCH_ENABLED="true"],
 ["renewal open",f=>f.env.AUTOMATIC_CAPACITY_RENEWAL_ENABLED="true"],
])test(`scheduled catalog review is inert with ${name}`,async()=>{const f=fixture();change(f);assert.equal(await f.run(),undefined);assert.equal(f.calls(),0)});
test("malformed receipt cannot confirm review or expose provider fields",async()=>{const f=fixture();f.result.captureTriggered=true;f.result.privateValue="not emitted";const r=await f.run();assert.equal(r.ready,false);assert.equal(JSON.stringify(r).includes("not emitted"),false)});
