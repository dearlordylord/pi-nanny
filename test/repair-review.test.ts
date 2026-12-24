import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Effect } from 'effect'
import { makeService } from '../src/service.js'
import { rexFixture } from './rex-fixture.js'
void test('review: simultaneous duplicate terminal commits deliver once', async () => {
 const fixture = rexFixture()
 const service = await Effect.runPromise(Effect.provide(makeService, fixture.layer))
 const source = {id:'s',kind:'codex' as const,address:{server:'local',sessionId:'s',blockId:'b'},identity:{_tag:'Native' as const,pid:1,start:'start',executable:'/codex',tty:'tty1'}}
 await service.register(source)
 await service.register({...source,id:'t',kind:'claude',address:{...source.address,blockId:'t'}})
 fixture.statuses.set('t',[{state:'idle',updated_at:'0',app:'claude-code',owner:{pid:1}}])
 service.controller.attach('s','t')
 await service.event('s',{type:'start'})
 const record={state:'idle',updated_at:'2',app:'codex',owner:{pid:1}}
 fixture.statuses.set('b',[record])
 const event={payload:{event:{type:'block_event',payload:{block_id:'b',name:'program_status_changed',payload:{id:'',record}}}}}
 fixture.watchers[0]!.receive(event)
 fixture.watchers[0]!.receive(event)
 await new Promise<void>(r=>setImmediate(r))
 assert.equal(fixture.requests.filter(r=>r.operation.type==='paste').length,1)
 assert.equal(fixture.requests.filter(r=>r.operation.type==='enter').length,1)
 assert.equal(service.controller.status('s').result._tag,'HandedOff')
 service.close()
})
import { Service } from '../src/service.js'
void test('review: delayed duplicate confirmation cannot overwrite completed handoff', async () => {
 let receive: (event:any)=>void = ()=>{}
 let checks=0, pastes=0
 let release=()=>{}
 const wait=new Promise<void>(r=>{release=r})
 const record={state:'idle',updated_at:'2',app:'codex',owner:{pid:1}}
 const service=new Service({owner:async i=>i,attest:async()=>{},verify:async()=>{if(++checks===2)await wait},statuses:async()=>[record],capture:async()=>'',subscribe:async(i,r)=>{if(i.id==='s')receive=r;return()=>{}},delivery:{verify:async()=>{},ready:async()=>{},paste:async()=>{pastes++},enter:async()=>{}}})
 const source={id:'s',kind:'codex' as const,address:{server:'local',sessionId:'s',blockId:'b'},identity:{_tag:'Native' as const,pid:1,start:'start',executable:'/codex',tty:'tty1'}}
 await service.register(source)
 await service.register({...source,id:'t',kind:'claude',address:{...source.address,blockId:'t'}})
 service.controller.attach('s','t')
 await service.event('s',{type:'start'})
 receive({type:'status',record}); receive({type:'status',record})
 await new Promise<void>(r=>setImmediate(r))
 assert.equal(pastes,1)
 release()
 await new Promise<void>(r=>setImmediate(r))
 assert.equal(pastes,1)
 assert.equal(service.controller.status('s').result._tag,'HandedOff')
 service.close()
})
