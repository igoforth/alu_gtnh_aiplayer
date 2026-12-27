// The collector process. Settings come from the environment:
//   DATABASE_URL        postgres://user:password@host:port/database   (required)
//   TELEMETRY_HOST      the address to listen on (127.0.0.1)
//   TELEMETRY_PORT      the port to listen on (28780)
// Migrations run before it listens.

import { PostgresStore } from './postgres-store.ts'
import { createCollector } from './server.ts'

const log = (message: string): void => console.log(`${new Date().toISOString()} [collector] ${message}`)

const url = process.env.DATABASE_URL
if (!url) {
  console.error('DATABASE_URL is not set')
  process.exit(2)
}
const host = process.env.TELEMETRY_HOST ?? '127.0.0.1'
const port = Number(process.env.TELEMETRY_PORT ?? 28780)

const store = new PostgresStore(url)
await store.migrate(log)
const server = createCollector({ store, log })
server.listen(port, host, () => log(`listening on ${host}:${port}`))

const stop = (signal: string): void => {
  log(`received ${signal}, stopping`)
  server.close(() => void store.close().then(() => process.exit(0)))
  setTimeout(() => process.exit(1), 8000).unref()
}
process.on('SIGINT', () => stop('SIGINT'))
process.on('SIGTERM', () => stop('SIGTERM'))
