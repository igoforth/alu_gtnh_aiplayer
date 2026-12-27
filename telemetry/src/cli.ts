// The collector's own commands, run next to it with the same DATABASE_URL:
//   node src/cli.ts migrate                       apply the migrations that have not run
//   node src/cli.ts register <label> [endpoint]   a new install: prints the telemetry.json its brains need (the only copy of the token)
//   node src/cli.ts installs                      who is registered, and when each last sent
//   node src/cli.ts disable <install> [--erase]   stop taking an install's records; --erase also removes what it sent
//   node src/cli.ts counts                        how many records of each kind are kept

import { PostgresStore } from './postgres-store.ts'

const url = process.env.DATABASE_URL
if (!url) {
  console.error('DATABASE_URL is not set')
  process.exit(2)
}
const [command, ...args] = process.argv.slice(2)
const store = new PostgresStore(url)
try {
  if (command === 'migrate') await store.migrate((m) => console.log(m))
  else if (command === 'register' && args[0]) {
    const made = await store.register(args[0])
    console.error(`registered install ${made.install} (${args[0]})`)
    console.log(JSON.stringify({ endpoint: args[1] ?? 'http://127.0.0.1:28780', token: made.token }, null, 2))
  } else if (command === 'installs') console.table(await store.installs())
  else if (command === 'disable' && args[0]) {
    const erased = await store.disable(args[0], args.includes('--erase'))
    console.log(args.includes('--erase') ? `disabled, ${erased} records removed` : 'disabled')
  } else if (command === 'counts') console.table(await store.counts())
  else {
    console.error('usage: cli.ts migrate | register <label> [endpoint] | installs | disable <install> [--erase] | counts')
    process.exitCode = 2
  }
} finally {
  await store.close()
}
