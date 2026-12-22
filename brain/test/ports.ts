// Which ports mock services can use.
// The real game server and the test server with the mod run on this machine, and mock services must never take their
// ports:
//   25590 bridge of production's mod    25591 bridge of the test server's mod
//   10086 / 10186 game ports            25575 / 25576 RCON
// Automatic tests always have the system assign temporary ports (listen 0); mock services started by hand use
// 25600–25699.

export const RESERVED_PORTS: readonly number[] = [25590, 25591, 10086, 10186, 25575, 25576]

export const MOCK_BRIDGE_DEFAULT_PORT = 25600
export const MOCK_LLM_DEFAULT_PORT = 25601

/**
 * Checks the port when a mock service runs on its own; with a port that isn't allowed it exits at once without
 * listening.
 */
export function checkMockPort(port: number, what: string): void {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`${what}: port ${port} is not valid.`)
    process.exit(2)
  }
  if (RESERVED_PORTS.includes(port)) {
    console.error(`${what}: port ${port} is reserved for the game server or the real mod, and mock services must not take it. Use a port between 25600 and 25699.`)
    process.exit(2)
  }
}
