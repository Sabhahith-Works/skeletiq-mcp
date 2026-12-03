/**
 * The binary. Reads the environment, then serves MCP over stdio until the host closes it.
 * `install-skill` is the exception: it copies the import skill, prints to stdout and exits without
 * opening the transport.
 *
 * When the binary runs as a server, nothing may be written to stdout that is not a protocol
 * message — stdout *is* the transport, and a stray console.log corrupts the stream. Diagnostics go to stderr, which hosts surface as the
 * server's log.
 */

import { serveStdio } from '@modelcontextprotocol/server/stdio'

import { ConfigError, readConfig } from './config.js'
import { installSkill } from './install-skill.js'
import { createServerFactory } from './server.js'

function main(): void {
    const command = process.argv[2]
    if (command === 'install-skill') {
        void installSkill(process.cwd(), {
            force: process.argv.includes('--force'),
            out: console.log,
        }).then((code) => process.exit(code))
        return
    }
    if (command !== undefined && /^[A-Za-z]/.test(command)) {
        process.stderr.write(
            'Unknown command. Known commands:\n  skeletiq-mcp              start the MCP server over stdio\n  skeletiq-mcp install-skill [--force]   write .claude/skills/skeletiq-import/SKILL.md here\n',
        )
        process.exitCode = 2
        return
    }
    let config
    try {
        config = readConfig()
    } catch (error) {
        // Before the transport opens, so this lands in the host's startup log rather than
        // disappearing into a tool result the user never sees.
        process.stderr.write(
            `${error instanceof ConfigError ? error.message : String(error)}\n`,
        )
        process.exitCode = 1
        return
    }

    serveStdio(createServerFactory(config), {
        onerror: (error) => process.stderr.write(`skeletiq-mcp: ${error.message}\n`),
    })
}

main()
