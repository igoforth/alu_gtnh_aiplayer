// Game commands run as the bot (without the /). Kept together here so they are easy to change to match the command
// mods a server actually has.
// Note: these commands also have to be on the body's allow list (mod config), otherwise bot.command returns denied.
//
// The syntax follows ServerUtilities, which GTNH ships with; the echoes were measured on a real server (all returned
// synchronously at the moment of execution):
//   sethome name   →  Home 'name' set!
//   home list      →  Alu: 2 / 99: name, name
//   team join a team that doesn't exist →  Team 'name' not found!
// GTNH Teams (GTNHLib's /gtnhteam: a shared vending wallet and shared ore finds) is a second team system beside it;
// the bot may answer an invitation (gtnhteam accept / deny) and read its team (gtnhteam info). Its replies were
// read from the mod's language file, not measured: "You joined <team>.", "You have no pending team invites."
//   tell someone online   →  You whisper to name: text
//   tell someone offline  →  That player cannot be found
// The teleport of /home <name> is done by the body's home task, not here; when the home doesn't exist that task fails
// with invalid, and the message is Unknown Home: 'name'!

export const COMMANDS = {
  /** Whispers to a player. */
  whisper: (player: string, message: string): string => `tell ${player} ${message}`,
  /** Makes the current position a home. */
  setHome: (name: string): string => `sethome ${name}`,
  /** Lists the existing homes. */
  listHomes: (): string => 'home list',
  /**
   * Joins a team it has already been invited to (the owner first runs /team status <bot> invited). The allow list
   * only lets team join through.
   */
  joinTeam: (team: string): string => `team join ${team}`,
} as const

/**
 * Default content of the body's command allow list (mod config allowedCommands), copied from docs/PROTOCOL.md. An
 * entry can be several words (team join).
 * The protocol has no way to read the list in force: this one is only given to the model for reference when a command
 * is denied, with a note that the owner may have changed it.
 */
export const DEFAULT_ALLOWED_COMMANDS: readonly string[] = ['home', 'sethome', 'delhome', 'homes', 'spawn', 'back', 'tell', 'msg', 'w', 'tpa', 'tpaccept', 'team join', 'gtnhteam accept', 'gtnhteam deny', 'gtnhteam info', 'chunks claim', 'chunks unclaim', 'chunks load', 'chunks unload', 'chunks info']

/** The longest a command can be (the body's limit is 100 characters including the slash). */
export const COMMAND_MAX_CHARS = 99

/** Team id: ServerUtilities team ids are lowercase letters, digits and underscores. */
export const TEAM_ID_RE = /^[A-Za-z0-9_-]{1,35}$/

/** What the server answers the sender when /tell succeeds (the server's language is English). */
export const WHISPER_ECHO_RE = /^You whisper to /

/**
 * The ways of writing a whisper command (all on the body's default allow list, for the talk line's whisper tool).
 * run_command refuses them on the work line and points to report / turn-end text.
 */
export const WHISPER_COMMAND_RE = /^(?:tell|msg|w)(?:\s|$)/i

/** The echo when a /tell wasn't delivered. */
export const WHISPER_FAILED_RE = /cannot be found|not found|not online/i

/** When a command has no echo at once, how much longer to wait for a system message that arrives late. */
export const COMMAND_REPLY_WAIT_MS = 600

/**
 * The longest a whisper can be. What doesn't fit into one tell command is split into several;
 * the body refuses more than about 8 chat lines plus commands within a short time (any more and the server would kick
 * it for spamming), so the total length has to be kept down.
 */
export const WHISPER_MAX_CHARS = 220

/**
 * How many characters can be said in public chat at a time: the body's limit (it splits into lines of 100 characters
 * and sends about one line a second; it cuts what is beyond the limit and says in its answer how much was cut).
 */
export const SAY_MAX_CHARS = 1000
/**
 * How many characters a line of public chat has at most (the number the body splits by; written into say's
 * description and result).
 */
export const SAY_LINE_CHARS = 100

/** A home name may only have these characters, so that it can't change the meaning of the command it is put into. */
export const HOME_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/

/**
 * A player name. On servers without online-mode authentication names can be in any script, Chinese included, so only
 * the characters that would change the meaning of the resulting command are blocked:
 * whitespace, slashes, backslashes and the color sign. The same requirements as the body's for the bot's name.
 */
export const PLAYER_NAME_RE = /^[^\s/\\§]{1,16}$/u
