# logsift

An MCP server that boils huge log files down to patterns, so Claude sees the top error templates, the bursts and what's new instead of 50 MB of raw lines. Zero dependencies.

A 57 MB log of 538,771 lines comes back as 13 patterns in about 5 kB of text. That run took 2.8 seconds and 93 MB of memory on the machine that built this; the file was made by `scripts/make-sample.mjs` and your numbers will differ.

```
$ logsift overview examples/app.log
examples/app.log: 4331 lines, 4231 events, 13 patterns, 2026-01-12T09:00:00Z to 2026-01-12T10:59:58.235Z
Levels: info 2952, debug 806, error 256, warn 217. 100 continuation lines folded into their events.

Error and warning patterns (6):
  [3183a9ea] ERROR ×166 (3.9%)  [db] connection to db-primary:<n> timed out after <n>ms (attempt <n>)
      2026-01-12T09:15:07Z to 2026-01-12T10:13:58.201Z, first at line 510
  [192eb29c] ERROR ×50 (1.2%)  [orders] failed to price order <n>: TypeError: Cannot read properties of undefined (reading 'currency')
      2026-01-12T10:30:47.664Z to 2026-01-12T10:58:41.516Z, first at line 3209
      followed by 100 continuation lines (stack traces or wrapped text)
  ...

Bursts (buckets of 60s):
  [3183a9ea] ERROR 2026-01-12T10:10:00Z to 2026-01-12T10:14:00Z: 160 events, peak 44 per bucket against a usual 0 (44×)

New compared with everything before 2026-01-12T10:29:58.676Z (the first three quarters of the time range) (2):
  [192eb29c] ERROR ×50 (1.2%)  [orders] failed to price order <n>: TypeError: ...
  [206f2f33] INFO ×1 (0%)  [deploy] version <n> is live build=<hex>
```

That is real output, shortened, for the made-up log in [`examples/app.log`](examples/app.log). The story planted in it is a four-minute database outage at 10:10 and a pricing bug that arrives with a deploy at 10:30. logsift finds both, and nothing else, as a burst and as new patterns.

## Connect it to Claude Code

As a plugin, which also adds a skill that tells Claude when to use it:

```
/plugin marketplace add velutinous/claude-plugins
/plugin install logsift@velutinous
```

Or as a plain MCP server:

```
claude mcp add logsift -- npx -y github:velutinous/logsift mcp
```

Then ask "what went wrong in logs/app.log?".

For another MCP client, run `npx -y github:velutinous/logsift mcp` as a stdio server:

```json
{ "mcpServers": { "logsift": { "command": "npx", "args": ["-y", "github:velutinous/logsift", "mcp"] } } }
```

## The tools

| Tool | What it answers |
| - | - |
| `logsift_overview` | What is in this file? Size, time range, levels, top patterns, problems, bursts, what's new. Start here. |
| `logsift_patterns` | Which messages, how often, from when to when? Filter by level, text, time or count. |
| `logsift_bursts` | When did a pattern fire far above its usual rate, and by how much? |
| `logsift_new` | What is new, what stopped, and what changed rate, against a baseline file or the earlier part of the same file? |
| `logsift_lines` | Show me the raw lines for one pattern, or a line range. At most 60 lines. |

All five only read. Each result comes as short text for the model and as structured JSON.

## From a shell

```
logsift overview app.log
logsift patterns app.log --level problem --contains timeout
logsift bursts app.log
logsift new app.log --baseline yesterday.log
logsift lines app.log --pattern 192eb29c
```

Add `--json` for the full result. `.gz` files are read directly.

## How it works

1. **One pass.** The file is streamed line by line, so memory follows the number of patterns and events, not the file size.
2. **Each line is split** into time, level and message. It reads ISO 8601, syslog, access-log and epoch timestamps, JSON lines (pino, bunyan and similar), and `level=` pairs. A line with no timestamp that looks like a stack frame is folded into the event before it.
3. **The message becomes a template.** Numbers, durations, sizes, ids, hex, UUIDs, addresses, emails and long tokens are replaced by placeholders such as `<n>` and `<uuid>`.
4. **Similar templates merge**, following the idea of the Drain log parser: templates with the same number of words and the same first word are compared word by word, and when at least 70% match, the words that differ become `<*>`.
5. **Bursts** are found per pattern on a time grid sized to the file. A burst needs at least 5 events in a bucket, at least 4 times the pattern's median bucket, and at least 6 standard deviations above it if events arrived at random.
6. **New** compares pattern ids, which are a hash of the template, between two files or two parts of one file. Rates are scaled for file size before a change is reported.

## Safety

- **Folders.** The MCP server reads only inside the folder it was started in. Set `LOGSIFT_ROOTS` to a comma-separated list to allow others. Paths are resolved through symlinks before the check. From a shell, where a person names the file, any readable path works.
- **Credentials.** Bearer tokens, `password=`, `api_key=`, JWTs and common key formats are hidden in every line returned. This is pattern matching and will miss unusual formats, so don't treat output as scrubbed.
- **Instructions in logs.** Log lines can contain text written by anyone. The tool descriptions and the skill tell the model to treat it as data. logsift itself never acts on log content.
- **No network, no writes.** It makes no network requests and writes no files.

## Limits

- Templates come from word positions. Two messages that differ in word count are separate patterns, and a message whose first word varies may split into several.
- Timestamps with no zone are read as UTC. Syslog lines carry no year, so the file's modification year is used.
- Multi-line events are recognised only by indentation and common stack-trace openers.
- The whole file is read on the first call, then kept in memory until the file changes (up to 4 files).
- Protocol: it implements MCP tools over stdio by hand, for the handshake form up to `2025-11-25` and the stateless form `2026-07-28`. It is tested against its own protocol tests and has not been run against every client.

## Develop

```
npm test          # 18 tests
npm run sample    # rebuild the two example logs
```

## Licence

MIT
