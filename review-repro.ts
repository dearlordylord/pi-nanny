import { PiConnection } from './src/extension.js'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
let release!: () => void
let entered!: () => void
const started = new Promise<void>(r => { entered = r })
const gate = new Promise<void>(r => { release = r })
let detached = 0
const connection = new PiConnection()
const pending = connection.start(async () => {
  entered(); await gate
  return { attach: async () => {}, detach: async () => { detached++ }, event: async () => {}, status: async () => '' }
})
await started
await connection.clear()
release()
console.log(JSON.stringify({ started: await pending, detached, current: connection.current ?? null }))
const source = readFileSync('./src/identity.ts','utf8')
const body = source.slice(source.indexOf('function qualifyAgent('),source.indexOf('export async function withPaneOwner')).replace('kind: string, executable: string, args: string','kind, executable, args').replace('): void {',') {')
const qualify = vm.runInNewContext('(' + body.trim() + ')')
for (const args of ['/opt/codex "fix app-server bug"', '/opt/codex "explain --remote flag"', '/opt/claude "fix app-server bug"']) {
 try { qualify(args.includes('claude')?'claude':'codex',args.includes('claude')?'/opt/claude':'/opt/codex',args); console.log('accepted', args) }
 catch(e) { console.log('rejected',args,String(e)) }
}
