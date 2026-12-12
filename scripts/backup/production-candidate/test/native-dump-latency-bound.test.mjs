import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fixture } from "../fixture.mjs";
import { createNativeDatabase } from "../native.mjs";
import { createProductionRuntime } from "../operational.mjs";

const root=path.resolve("scratch/native-latency-bound-tests");
await mkdir(root,{recursive:true});
const caFile=path.join(root,"synthetic-ca.pem");
await writeFile(caFile,"-----BEGIN CERTIFICATE-----\nSYNTHETIC ONLY\n-----END CERTIFICATE-----\n");

for (const mode of ["complete_after_old_deadline","finite_deadline","abort","size_limit"]) {
  test("15 minute native bound preserves original adapter safeguards: " + mode, async t => {
    t.mock.timers.enable({apis:["setTimeout","setInterval","Date"],now:Date.parse("2026-12-12T19:38:50.612Z")});
    const config=fixture(), events=[]; let child,killed=false,command;
    const native=await createNativeDatabase(config,{
      connection:{host:"db."+config.anchors.production.projectRef+".supabase.co",port:5432,
        user:config.observed.credentials.database.issuerId,database:"postgres",password:Buffer.from("synthetic-local-only-password")},
      caFile,binary:path.join(root,"pg_dump"),timeoutMs:900000,
      onDumpTelemetry:e=>events.push(e),
      sqlFactory:()=>({unsafe:()=>{throw Error("SQL forbidden");},end:async()=>{}}),
      spawnProcess:(_binary,args,options)=>{
        const c=new EventEmitter();c.stdout=new PassThrough();c.stderr=new PassThrough();
        c.kill=()=>{killed=true;queueMicrotask(()=>c.emit("close",137));};
        if(args[0]==="--version")queueMicrotask(()=>{c.stdout.write("pg_dump (PostgreSQL) 17.6\n");c.emit("close",0);});
        else {child=c;command={args,options};}
        return c;
      },
    });
    const abort=new AbortController();
    const pending=native.dump("00000003-0000001A-1",{signal:abort.signal,maxBytes:64,
      transactionReadOnly:true,excludeSchemas:["vault","net","cron","pgsodium"]});
    const outcome=pending.then(bytes=>({bytes}),error=>({error}));
    try {
      t.mock.timers.tick(597300);child.stdout.write(Buffer.from("PGDMPsynthetic"));
      t.mock.timers.tick(3000);
      assert.equal(events.some(e=>e.event==="finish"),false);
      if(mode==="complete_after_old_deadline") {t.mock.timers.tick(60000);child.emit("close",0);}
      if(mode==="finite_deadline")t.mock.timers.tick(900000-600300);
      if(mode==="abort")abort.abort();
      if(mode==="size_limit")child.stdout.write(Buffer.alloc(65));
      const result=await outcome;
      if(mode==="complete_after_old_deadline") {
        assert.equal(result.error,undefined);assert.equal(killed,false);result.bytes.fill(0);
      } else {
        assert.equal(result.error.safeCode,{finite_deadline:"native_dump_deadline",abort:"native_dump_aborted",size_limit:"native_dump_size_limit"}[mode]);
        assert.equal(killed,true);
      }
      assert.equal(events.filter(e=>e.event==="finish").length,1);
      assert.equal(events.at(-1).deadlineMs,900000);
      assert(command.args.includes("--format=custom"));assert(command.args.includes("--compress=6"));
      assert(command.args.includes("--snapshot=00000003-0000001A-1"));
      assert.equal(command.options.env.PGSSLMODE,"verify-full");
      assert.equal(command.options.env.PGOPTIONS,"-c default_transaction_read_only=on -c statement_timeout=900000");
    } finally {await native.close();t.mock.timers.reset();}
  });
}

test("runtime lease expiry aborts earlier independently of the 15 minute dump bound",async t=>{
  t.mock.timers.enable({apis:["setTimeout","setInterval","Date"],now:Date.parse("2026-12-12T20:00:00Z")});
  let closed=0,options;
  const runtime=await createProductionRuntime(fixture(),{
    command:"probe",expiresAt:Date.now()+1000,recurringLease:{assertLive:async()=>{}},
    env:{PRODUCTION_STORAGE_HMAC_HEX:"11".repeat(32),PRODUCTION_SITES_HMAC_HEX:"22".repeat(32),
      PRODUCTION_B2_READER:"synthetic-only-reader",PRODUCTION_DB_PASSWORD:"synthetic-only-password"},
    limits:{maxDestinationRequests:10,maxDestinationBytes:100000,maxUploadBytes:100000,
      sourceLimits:{maxRequests:10,maxBytes:100000}},
    nativeFactory:async(_c,input)=>{options=input;return{close:async()=>{closed++;}};},
  });
  try {assert.equal(options.timeoutMs,900000);t.mock.timers.tick(1000);assert.equal(closed,1);}
  finally {await runtime.close();t.mock.timers.reset();}
  assert(options.connection.password.every(b=>b===0));
});
