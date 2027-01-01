# Switchyard

Run several coding agents on one repository at once, watch them work, and merge only what you approve.

![Switchyard's overview: each task is drawn as a track that leaves the main line and joins it again when merged, with two tasks marked as clashing](docs/overview.jpg)

Each task gets its own agent, branch and working copy. When an agent finishes, Switchyard runs your check command and shows you the diff. You can comment on lines and send them back, merge, or discard. A file you mark as viewed stays marked until the agent changes it again. To run a change yourself first, copy the command on its page into a terminal in your folder. `git switch -` brings you back. A merged task has a command that undoes its merge in the same place.

- **The whole yard at a glance.** Every task is a track that leaves your branch and joins it again once merged.
- **Live progress.** See each file an agent reads and edits as it happens, and its changes so far, also when it stopped halfway.
- **Clashes are predicted.** Finished tasks that cannot both be merged are marked before you merge either one, and so is work that no longer fits your branch.
- **The merged result is checked, not just the branch.** Two changes can each pass alone and fail together, so Switchyard tests the combination before your branch moves.
- **A merge train for everything you approve.** Approve several finished tasks and send them off with one button. They are checked together, the one that breaks the combination is found and left behind with the failing output, and the rest carry on.
- **Your files are safe.** Agents never work in your folder. A merge is refused if you have uncommitted changes, and one whose check failed needs a second confirmation.
- **Restarts are survivable.** Tasks and history are stored on disk. After a crash, leftover agents and checks are stopped, and the tasks can continue the same conversation, or start a new one on the same files if Claude Code has cleared the old one away.

## Start

Needs macOS, Git 2.40 or newer and Node 24 or newer. Real agents also need [Claude Code](https://code.claude.com), signed in.

```sh
npm install
npm start
```

Open <http://localhost:4317> and choose **Try the sample project**. It uses a scripted demo agent, so it costs nothing and needs no account. Two of its five tasks clash on purpose, and a third passes its own check but fails once another task is merged. Approve all five and start the merge train to see both caught. Once you have projects of your own, the sample is in the project menu.

For your own code, choose **Open a project** and enter the folder of a Git repository. Approved work is merged into the branch checked out there, unless you name another. The same folder can be opened once per branch. **Remove this project**, in the same menu, takes one off the list again: your folder and everything merged into it stay as they are, and work that was never merged is deleted.

Real agents use your Claude Code plan or API credit. Every task has a spending limit per run.

Press <kbd>⌘K</kbd> (<kbd>Ctrl</kbd> <kbd>K</kbd> elsewhere) to search the tasks of every project, start a new one, approve and start a merge train, stop it or every agent, or switch, open and remove projects from the keyboard. <kbd>⌘ Enter</kbd> starts the task you are writing, or sends your request for changes to the agent. The bell turns on browser notifications for finished tasks, tasks that stopped early, and merges and merge trains that ended, shown only while you are in another window. The address keeps the project and task you are on, so reloading, Back and bookmarks all work.

## How it works

```
queued -> running -> checking -> review -> merging -> merged
                                   |  ^
                                   v  |
                            comments or conflicts
```

1. **Isolation.** A task gets a Git worktree on its own branch, cut from the tip of your branch.
2. **Agent.** Claude Code runs there with file tools only: no shell, no web, none of your personal settings.
3. **Check.** Your command, such as `npm test`, runs in a macOS sandbox with no access to your home folder and no network, except for hosts you list yourself. It can write only to the task's copy. Your installed `node_modules` are lent to it read-only. In a workspace that goes for every package, and those that are part of the project itself come from the change. It finds the Node that runs Switchyard, tools installed with Homebrew and the system's own, and nothing else from your `PATH`. If you stop a check, or a restart cuts it short, continuing runs only the check again: the agent is not paid a second time for work it had finished. When a check fails, **Ask the agent to fix it** sends the work back together with the output. A task can also do that by itself: under **If the check fails**, when you write the task or later on its **Check** tab, choose how many times in a row, up to five. The end of the output goes back to the agent without a click, and the task comes to you once the check passes, the tries are used up, or the agent changed nothing. Each try is a run of its own, with the same spending limit. Whatever you ask for yourself starts the count again. A failed check also has a **Run the check again** button, for the test that only fails now and then, and a command that was mistyped or left out can be corrected under **Check** on the task.
4. **Merge.** Git builds the merged commit without touching any files. The check runs on that commit in a temporary copy. Only then does your branch move, and only if it has not moved meanwhile. Merges in one project happen one at a time, and each can be stopped until your branch moves.
5. **Conflict.** Your branch is merged into the task's copy, and the agent is asked to combine both sides. Leftover conflict markers are caught.

### The merge train

Reviewing five finished tasks and merging them one at a time means five rounds of waiting. With a train you approve the ones you are happy with, on the overview or on each task, and send them all to your branch with one button. An approval is for the version you looked at. It is stored with the task, so it is still there after a reload or a restart, and it is gone once the work changes or you send it back.

1. **Order.** Tasks that clash with nothing go first, oldest first. Of two that are predicted to clash, the later one waits behind the other.
2. **Stack.** Each task is merged on top of the one before it inside Git's object store, with a merge commit of its own. A task that conflicts with the stack is set aside for now.
3. **Check once.** The check runs on the whole stack in a scratch copy. If it passes, your branch moves to it in one step.
4. **Find the breaker.** If it fails, the stack is halved until two neighbours are found: a combination that passes, and the same combination plus one task that fails. That task broke it. Finding one breaker among eight tasks takes three more checks, not eight.
5. **Carry on.** Your branch moves to the passing combination. The breaker goes back to review with the failing output and the names of the tasks it failed with, and everything behind it, including what conflicted with it, goes round again.

A task held back because of a conflict or a failed combination has one button that gives its agent the merged work and asks it to fix the change. It can board the next train afterwards.

Your branch only ever moves to a combination whose check passed. A train will not start while you have uncommitted changes in your folder. If you make some, or commit to the branch, while it runs, it stops there instead of moving your branch. **Stop the train** keeps what has merged and returns the rest to review. If Switchyard closes or crashes mid-train, the next start asks Git which tasks reached the branch, returns the others to review and says so. The train is not resumed behind your back.

### Network access for checks

A check has no network until you give it some. Under **Settings for this project**, in the project menu, list the hosts it may reach, one per line:

```
registry.npmjs.org
fixtures.example.com:8443
localhost:5432
```

Without a port, a host is open on 80 and 443. `localhost` always needs one, because every service on your computer is there, and the port of Switchyard itself is refused. Each result shows what its check could reach. A check that tries any other host counts as failed, also if its command ends well, and its output names the host.

The sandbox can only tell your computer from the rest of the world, so Switchyard runs a small proxy for each check that passes on what is listed, and the sandbox opens nothing but that proxy and the local ports you named. Programs find it through `HTTP_PROXY` and `HTTPS_PROXY`, which Node, curl, Git, npm, pip and Cargo follow. Encrypted traffic is passed through unread.

Code an agent wrote can send what it sees to any host on the list, so list only what the tests need.

State and events are written to SQLite in one transaction. The browser loads a snapshot, then follows the event stream from exactly that point, so a dropped connection loses nothing. All pages open in one browser share a single connection, held by a shared worker, because browsers allow only six to one address.

## Security

An agent's output is treated as untrusted.

- Git is always told where its metadata lives, because an agent could edit the `.git` file in its copy to point elsewhere. Hooks and filesystem monitors are turned off, and a repository that an agent makes inside its copy is never looked into.
- The server listens only on your own machine. It rejects other hostnames, other origins and non-JSON requests, so a website you visit cannot control it.
- A check reaches only the hosts you list for its project. A listed name that leads back to your own computer is refused, and each check has a key of its own to the proxy it goes through.
- After a restart, a process is stopped only if its command line still contains the task's session ID, since process numbers are reused.

`test/engine.test.ts` and `test/units.test.ts` cover each of these, and `test/train.test.ts` covers the merge train. `test/web.test.ts` drives the interface in a headless Chrome or Chromium that is already installed, and is skipped where there is none. `CHROME_PATH` names one kept somewhere unusual.

## Limits

- Checks are only sandboxed on macOS. Elsewhere they run with your permissions, and the app says so. Linux is untested.
- Agents cannot run commands, so they learn about a failing check only when the work is sent back to them, by you or by the task itself if you let it. A check that fails on the merged result always waits for you.
- The check cannot read your home folder, so it does not find tools installed there, as rustup and pyenv do.
- A check reaches hosts elsewhere over HTTP and HTTPS only, and only with programs that follow the proxy settings. Services on your own computer can speak anything.
- A check cannot start a server, not even on `localhost`. Tests that start one fail.
- A check is stopped after five minutes and counted as failed. Each project can have a limit of its own, under **Settings for this project** in the project menu, and `SWITCHYARD_CHECK_MINUTES` changes the usual one.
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
| `server/train.ts` | the merge train: stacking, checking and finding the breaker |
| `server/git.ts` | every Git command |
| `server/store.ts` | SQLite state and event log |
| `server/process.ts` | sandboxed checks |
| `server/gate.ts` | the way out for checks, to the hosts a project lists |
| `server/packages.ts` | lending installed packages to a check |
| `server/agents/` | one adapter per kind of agent |
| `server/http.ts` | API, event stream and request checks |
| `shared/types.ts` | types and allowed status changes, used by both sides |
| `web/src/` | the interface |
| `web/src/feed.ts` | the live updates that all open pages share |

`SWITCHYARD_HOME` changes where data is kept (default `~/.switchyard`), `PORT` changes the port, and `SWITCHYARD_CHECK_MINUTES` changes how long a check may run before it is stopped (default 5).

MIT licence.
