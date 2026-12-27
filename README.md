# Switchyard

Run several coding agents on one repository at once, watch them work, and merge only what you approve.

![Switchyard's overview: each task is drawn as a track that leaves the main line and joins it again when merged, with two tasks marked as clashing](docs/overview.jpg)

Each task gets its own agent, branch and working copy. When an agent finishes, Switchyard runs your check command and shows you the diff. You can comment on lines and send them back, merge, or discard.

- **The whole yard at a glance.** Every task is a track that leaves your branch and joins it again once merged.
- **Live progress.** See each file an agent reads and edits as it happens.
- **Clashes are predicted.** Finished tasks that cannot both be merged are marked before you merge either one.
- **The merged result is checked, not just the branch.** Two changes can each pass alone and fail together, so Switchyard tests the combination before your branch moves.
- **Your files are safe.** Agents never work in your folder. A merge is refused if you have uncommitted changes, and one whose check failed needs a second confirmation.
- **Restarts are survivable.** Tasks and history are stored on disk. After a crash, leftover agents are stopped and their tasks can continue the same conversation.

## Start

Needs macOS, Git 2.40 or newer and Node 24 or newer. Real agents also need [Claude Code](https://code.claude.com), signed in.

```sh
npm install
npm start
```

Open <http://localhost:4317> and choose **Try the sample project**. It uses a scripted demo agent, so it costs nothing and needs no account. Two of its four tasks clash on purpose.

Real agents use your Claude Code plan or API credit. Every task has a spending limit per run.

Press <kbd>⌘K</kbd> (<kbd>Ctrl</kbd> <kbd>K</kbd> elsewhere) to search tasks, start a new one or switch project from the keyboard.

## How it works

```
queued -> running -> checking -> review -> merging -> merged
                                   |  ^
                                   v  |
                            comments or conflicts
```

1. **Isolation.** A task gets a Git worktree on its own branch, cut from the tip of your branch.
2. **Agent.** Claude Code runs there with file tools only: no shell, no web, none of your personal settings.
3. **Check.** Your command, such as `npm test`, runs in a macOS sandbox with no network and no access to your home folder. It can write only to the task's copy. Your installed `node_modules` are lent to it read-only.
4. **Merge.** Git builds the merged commit without touching any files. The check runs on that commit in a temporary copy. Only then does your branch move, and only if it has not moved meanwhile. Merges in one project happen one at a time.
5. **Conflict.** Your branch is merged into the task's copy, and the agent is asked to combine both sides. Leftover conflict markers are caught.

State and events are written to SQLite in one transaction. The browser loads a snapshot, then follows the event stream from exactly that point, so a dropped connection loses nothing.

## Security

An agent's output is treated as untrusted.

- Git is always told where its metadata lives, because an agent could edit the `.git` file in its copy to point elsewhere. Hooks and filesystem monitors are turned off.
- The server listens only on your own machine. It rejects other hostnames, other origins and non-JSON requests, so a website you visit cannot control it.
- After a restart, a process is stopped only if its command line still contains the task's session ID, since process numbers are reused.

`test/engine.test.ts` and `test/units.test.ts` cover each of these.

## Limits

- Checks are only sandboxed on macOS. Elsewhere they run with your permissions, and the app says so. Linux is untested.
- Agents cannot run commands, so they learn about a failing check only when you send it back to them.
- The check cannot use the network, so tests that need it will fail.
- An agent is confined by Claude Code's own restricted mode, not by the sandbox used for checks.
- The cost of a run you stop is not reported by Claude Code, so it is missing from the total until the task continues.
- There is no sign-in. It is built for one person on one computer.

## Development

```sh
npm run check                    # types, tests and build
node --test test/units.test.ts   # one test file
```

| File | Job |
|---|---|
| `server/engine.ts` | queue, reviews, merging and recovery |
| `server/git.ts` | every Git command |
| `server/store.ts` | SQLite state and event log |
| `server/process.ts` | sandboxed checks |
| `server/agents/` | one adapter per kind of agent |
| `server/http.ts` | API, event stream and request checks |
| `shared/types.ts` | types and allowed status changes, used by both sides |
| `web/src/` | the interface |

`SWITCHYARD_HOME` changes where data is kept (default `~/.switchyard`) and `PORT` changes the port.

MIT licence.
