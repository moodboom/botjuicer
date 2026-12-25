# Auto-scale: member workspaces on a pool of hosts

One workspace host carries a fixed number of running workspaces (the memory gate, `MAM_SANDBOX_MEM_BUDGET`). When it is full a start is
refused, and nothing adds room. With auto-scale the workspaces live on a POOL of hosts that grows when it is full and shrinks when it is
idle, inside two limits an admin sets. It is off unless an admin switches it on (Settings, This site;
`MAM_SANDBOX_AUTOSCALE=1` in the environment makes on the default): a single-host install (`deploy/local`, one machine) needs none of it and behaves exactly as before.
"Exactly" is tested: `test/lib/autoscale-off.test.js` runs a start, a look, a refused start, the list, the sweep, the host's idle stop and
a removed home with the setting off and compares every call the Docker host and the power driver get with the recorded calls of the
code of before placement existed.

**What is built is under "Build status" at the end.**

It builds on `docs/design/sandbox-host.md` (workspaces on a machine of their own, started on demand and stopped when idle): every host of
the pool is that machine again, with the same role that holds no secret.

## The model
- **A host** is a row of the table `hosts` (`server/lib/runtime/hosts.js`): the provider's instance id (or `local`), its state, its size
  and memory budget, its docker endpoint, its slice of the workspace address range, when it was made / started / stopped, and the
  seconds it was up this month. **Host 1** is the host every install has: the app's own Docker host, or the one workspace machine the
  settings name. Its endpoint, power and budget always come from the settings (`MAM_DOCKER_HOST`, `MAM_SANDBOX_HOST_INSTANCE`,
  `MAM_SANDBOX_MEM_BUDGET`), never from its row.
- **Each member lives on one host** (table `member_hosts`; no row = host 1). The member's home is a directory or volume on that host's
  own disk, so a start is as fast as with one host and no network file system is needed. A member does not change host by being
  placed again: moving a home is its own step ("Moving a member" below).
- **Every call that names a member acts on that member's host** (`server/lib/runtime/docker.js`): its docker endpoint, its power, its
  memory budget, its start line. A call about all workspaces (`running()`, the image audit, the sweeper, the store mirror) asks each
  host on its own; a host that is stopped runs nothing, and a host that does not answer is left out without changing what is said of
  the others' members.
- **Power is per host** (`server/lib/runtime/host.js`, `at(host)`): a look never starts a host, a start of a member's workspace starts
  THEIR host and waits for it, a host with no running workspace for `MAM_SANDBOX_HOST_IDLE_MIN` is stopped. A stopped host keeps its
  disk, and with it its members' homes.

## Placement
Placement never moves a member who has a host. A NEW member's first start (`server/lib/autoscale.js` `place`):
1. the host that is up and has the most free room under its memory budget (and fewer members than `MAM_SANDBOX_HOST_MEMBERS_MAX`, when set);
2. else a host that is not up: one that is being started already takes the member while it has room; one that is stopped is chosen
   and the member's own start wakes it (host 1 always, another host only inside the spend ceiling). Fewest members first, so the
   homes spread over the hosts;
3. else a new host, made by the host module in a free slot, inside both limits;
4. else the start is refused with the ordinary "All workspaces are in use right now" message, the admin gets one notice, and the
   member is NOT placed: their next try can land on a host that was added since.

Placements run one at a time, so two first starts never make two hosts for one need: the second is placed on the host the first one
just caused. A member placed a moment ago counts against their host's room for three minutes even before their workspace runs, so a
burst of first starts is spread over the room there is. A member whose home exists already but who has no row (an account of before
the table) is recorded on the host the home is on and is never placed away from it.

## The switch and the two limits
All three are admin settings: stored in the database (`site_kv` `sandbox_autoscale`, `sandbox_hosts_max`, `sandbox_spend_max`), shown
and changed in Settings, This site, "Workspace hosts" (or `node server/cli.js autoscale ...`, or `POST admin/autoscale`), and read at
every decision, so a change needs no restart and no ship. The env values are only the defaults.
- **The most hosts** (`MAM_SANDBOX_HOSTS_MAX`, default 1): the pool never has more hosts than this. The default of 1 means that switching
  auto-scale on changes nothing until somebody says how far it may grow.
- **The most spend a month**, in dollars (`MAM_SANDBOX_SPEND_MAX`, default 0 = NO CEILING IS SET). **With no ceiling set the pool adds
  nothing:** no host is made and no stopped host is woken for a new member. The code holds no number of its own: a pool only grows
  inside a number somebody wrote down. With a ceiling, the app estimates the month from its own book: the time each host was up this
  month times a price per hour, plus a price per month for each host's disks. A host is added or started only if, with every host
  that is up now staying up until the end of the month, the month would still end under the ceiling (compared to the cent).
  The prices are settings (`MAM_SANDBOX_HOST_PRICE_HOUR`, `MAM_SANDBOX_HOST_PRICE_DISK_MONTH`) or come from the host module (the
  `hostPrices` hook); none is built in. With a ceiling set and no price known the estimate cannot be made, and no host is added.

What the ceiling does to members who already live on a host:
- **Host 1 is outside the ceiling's decisions** (its cost is in the estimate). It is the host of every install and is started as ever,
  so a low ceiling stops the pool from growing but never takes a site's one host away.
- **A further host that is stopped** is started for a member who lives on it only while its hours fit under the ceiling; past it their
  start is refused with the ordinary message and the admin gets the notice. Where the estimate cannot be made (no ceiling set, or no
  price known) the host is started: it exists and their home is on it.

The estimate is the app's own and counts only the workspace hosts. It is not the bill: keep the provider's own budget alarm as well.

At a limit the admin gets ONE notice (written once per reason and month, not once per refused start): a line in the app's log, a line on
the admin page, and the field `notice` of the pool's status for whatever watches the site.

## Removing a host
A host the pool made, on which no member has lived for `MAM_SANDBOX_HOST_EMPTY_DAYS` (7), is a candidate for removal: it is reported on
the admin page and in the log. It is removed (its machine and its disks end) only with `MAM_SANDBOX_HOST_REMOVE=1`. Host 1 is never
removed, and a host with a member is never a candidate: their homes are on its disk.

## What a member sees
Nothing new. A start on a host that is stopped or just made shows the existing "Your workspace is starting" message until the host
answers (a stopped host takes well under a minute; a new one takes as long as the machine needs to boot). At a limit they see the
existing "All workspaces are in use right now" message.

## The host module
Core knows no cloud. A module answers these hooks (`docs/modules.md`; `server/modules/host-aws` is the EC2 one):
- `hostPower(action, env, host)`: start or stop the host's machine (`host` = `{id, instance, slot}`; host 1's instance is the setting).
- `hostSlots(env)`: the prepared places a further host can be made in: `[{slot, dockerHost, net, size?}]`.
- `hostCreate(slot, env, token)`: make a host there, `{instance, dockerHost, net, size}`; `hostRemove(host, env)`: end it.
- `hostPrices(env)`: `{hour, diskMonth}` where the settings name no price (optional).

`host-aws` makes a host from ONE launch template on a slot's network interface. A slot is prepared ahead (`deploy/aws/sandbox_pool.tf`):
a network interface with a fixed private address, a public address for the workspaces' own traffic, and a route that sends the slot's
slice of the workspace address range to it. So the app and the edge keep dialling `workspace-address:port` whatever host the workspace
is on, and nothing in the terminal or chat chain knows about hosts.

### A host made by hand
A host does not have to be made by the app. An operator makes one in a slot (`deploy/aws/sandbox_pool.tf`: `host = true` on the slot),
puts the proxy stack on it (`dev/sandbox-pool-deploy.sh`, which runs `dev/sandbox-host-deploy.sh` for that host) and tells the app once:
`node server/cli.js hosts add instance=<id> docker=https://<address>:2376 net=<a.b> [size=<name>] [budget=<6g>]`. From then on it is a
host like any other: new members are placed on it, the app starts it for them and stops it when idle. Leave `slot=` out for such a
host: a slot in the row marks a host the app made itself, and only those are candidates for removal.

**Trying a new host with one test member, before auto-scale is switched on:** `node server/cli.js hosts place <email> <host id>` puts
ONE member who has no home yet on that host; their workspace and home are made there at their first start. A member placed this way
is honoured whether auto-scale is on or off (every call follows the member's row), so the new host can be proven with a test account
while every other new member still goes to host 1. The command refuses a member who has a home: a home moves only with
`hosts move` (below).

**This is the way that works today.** A machine the app makes from the launch template boots with Docker and an empty homes disk but
without the proxy stack and its certificate, which the deploy script brings: until a host can set itself up at its first boot, the
recipe keeps `sandbox_pool_app_creates` off (the app then has neither the template's id nor the right to launch from it), hosts are
made by hand ahead of need, and the app's part is to place members on them and to start and stop them by demand.

### The address plan
Every host gives its workspaces addresses of its own slice (`MAM_SANDBOX_NET` on that host: two octets, of which the two workspace
networks use a /19). A slice must not be an address range the app host or a workspace host already uses (the VPC's own range, Docker's
default pools). The route table needs one route per host.

### The certificate
The app talks to every host's docker proxy over mutual TLS with ONE client certificate: the app is the single client of all of them, and
each proxy checks it against the same CA. The proxies share one server certificate that names every slot's private address, so a new
host needs no certificate of its own and the CA's key is never on a machine.

## Moving a member
`server/lib/move.js`. A member's home goes from the host they live on to another one, **only while their workspace is stopped**:
`node server/cli.js hosts move <email> <host id>` (it prints the progress and the numbers both homes agreed on), or the rebalance
rule below. Homes mode only (`MAM_SANDBOX_HOMES`: a directory per member with a project quota); on named volumes a home is not moved (the proxy cannot remove a named volume), and a member who has none only changes place.

The order, and what a failure at each point leaves:
1. **The lock.** A row of the table `member_moves` in state `copying`, with a heartbeat. It is in the database, so the app and a
   `cli.js` in another process see the same lock, and it is looked for and inserted in **one transaction that holds the
   database's write lock** (`db.txNow`, `BEGIN IMMEDIATE`): two movers in two processes cannot both take it. From here a start of
   this member **waits** (`runtime/docker.js` `gate`) and **the move gives way to it** (next section): the start goes on as soon
   as the lock is gone, on the host the member then lives on; a caller that waits longer than a page does (45 s; 5 minutes for
   the scheduler and the page-open wake) gets the ordinary "Your workspace is starting" answer. A move is refused while a start of
   that member is in flight in the same process. A mover that dies stops beating: its lock ends after 90 s, and the sweeper removes
   what it had written. **A lock that went stale never becomes fresh again**: the heartbeat writes only onto a row whose last
   beat is younger than the stale time, so a mover that stood still too long (a suspended process) finds its beat write nothing,
   gives the move up as failed and cannot switch: by then a start may have gone through on the old host. "Stale" is judged the
   same way, on one clock, by the gate, the heartbeat, the switch and the sweeper.
2. **Stopped?** A fresh look at the member's host: a container that runs or is being made = refused, nothing was made.
3. **The target home.** The quota helper of the target host makes a NEW, empty home with the member's storage allowance as its
   project quota, owned by the workspace user (on a host that shifts ids: the shifted id). Anything at that path already = refused
   and not touched: a move only writes into, and only removes, a home it made itself. The row's `dirty` says whose the target is: **1** = this move made it (the helper returned, or failed after it found the path
   free): what is in it is this move's copy and is removed whole; **2** = the helper was asked for and its end is not known
   (written before the helper is asked for, so a mover that dies there leaves the mark): at most an EMPTY directory there is
   this move's, and it is removed with `rmdir` only, never emptied; **0** = nothing of this move's (also after the helper said
   that something was there already).
4. **The copy** ("The copy channel" below). A reader that ends on entries their owner may not read (a mode-000 file or
   directory) fails the move with `mam_move_unreadable` and the names of the first of them: the helper is the member's own user
   and is given nothing more to read with, so that home is not moved until the member changes it.
5. **The verification.** The same listing is taken on both hosts by a read-only helper: the number of entries and of files, the
   bytes, a digest of the sorted tree (kind, mode, owner, group, and for a file its size and time of change, for a link its target)
   and a digest of every file's content. The lines must be equal.
6. **Stopped?** The look of 2 again.
7. **The switch**, in one database transaction that holds the write lock from its first look to its last update: the row must
   still be this mover's lock (state `copying`, a fresh heartbeat, no start waiting on it), then the member's host
   (`hosts.assign`), the provisioned marker (it names the host the home is on) and the move's row (`done`, the source kept until
   a time; the update is conditional on `state = 'copying'` and the transaction is undone when it changed no row).

A failure in 3 to 6 leaves the member where they were, startable: **the source is only ever read by a move.** The lock is ended
first (the row then names what lies on the target as a copy to remove), and then that copy is removed, at once when its host
answers and by the sweeper otherwise. The end of a move that did not happen is written only onto a row that is still the lock:
whatever is thrown after the switch, the row stays `done` and keeps naming the home it kept. When the row cannot be written
(another writer held the database) it is tried once more after half a second; failing that the heartbeat has stopped, the lock
goes stale and the sweeper settles the row. Every statement after the lock is inside the move's `try`.

**One remover at a time.** A copy is removed without the move's lock, and several may want the same one (the mover that ended,
the sweeper, `hosts move-clean`, an account removal, in any process). A removal first **claims the row**: `keep_until` = minus
the time of the claim, written only while the row still names that host and no claim younger than ten minutes stands. Who does
not get the claim leaves the copy alone. Only the claimer clears the row, so the row keeps naming the copy, and no move to that
host begins, while a removal is still on its way. A removal that fails gives the claim back (due at once); a claimer that died
is taken over after ten minutes. An account removal waits a short while for a claim another remover holds.

### A member who returns during a move
The member comes first, whoever began the move (the rule, `cli.js hosts move`, an undo). A start, a provision or a removal of the
home that has to wait on the lock **marks the move's row** (`member_moves.wanted`, migration 036; `hosts.want`, written only onto
a row in state `copying`). The mover looks for the mark every 300 ms and at every point of the move, in whichever process it runs:
- **before anything was made** on the target (the lock, the wait for a stopped host, the look at the workspace): the move ends,
  nothing was made. A wait for a host that is starting is left at once;
- **during the copy or a listing**: the helpers are stopped and removed at once (`copyHome` and `sumHome` take a signal);
- **between the verification and the switch**: the switch's own transaction reads the mark before its first write and switches
  nothing;
- **after the switch**: the mark is not written (the row no longer locks), the move stands and the start goes to the new host.
A move that gives way ends as `refused` (`why = 'wanted'`), not as a failed move, also when something else failed in the same
moment (the mover looks for the mark once more before it records its end). **The lock goes first**: the row then names
what was written on the target as a copy to remove (`keep_host`), never as anybody's home, and only then is it removed, at once
when its host answers and by the sweeper otherwise. The waiting start goes on at the gate's next look (250 ms), on the host the
member lives on, with the home that was only ever read. A step that has begun is never left running behind a move that ended: it
is awaited, and the next check ends it. The rule does not pick that member again for a day (a try counts), and after two moves
of theirs that gave way in a week it leaves them alone for that week.

**The old home is kept** for `MAM_SANDBOX_MOVE_KEEP_H` (24) hours and then removed by the sweeper, only while the member does not
live on that host and only when that host is up (the app never starts a host to remove a kept home). Until then
`cli.js hosts move-back <email>` undoes the move without a copy: the member lives on the old host again with the home as it was at
the move, and the home on the other host (with whatever they did since) is kept in its turn. The undo does not believe the kept
home, it looks at it: it is refused once the kept time is over or while the sweeper (or `move-clean`) is removing that home (the
remover claims the row in the same instant as its last look, and a row whose `keep_until` is not in the future is never returned to), and it lists the kept home on its host and switches only when the
listing is the one the move recorded (an undo records the home it leaves, for an undo of the undo). `hosts move-clean <email>`
removes kept copies at once. A move to a host on which a kept copy of that member still lies is refused. Removing an account
(`delete-user`, the member's own removal) removes the kept copies **first**, starting their host for it, and settles a mover that
died before it asks; when a copy cannot be removed the removal **stops there with nothing of the member's gone** (no billing
step was asked, the home and the record are there) and says so in a sentence of its own (`mam_home_copy_left`): an account id is
never free while a directory of that id holds somebody's files.

A member with no home yet only changes place; in homes mode that is after the host they are on has said that there is no home (a home whose record was
lost is never left behind: that move is refused). A refusal (the workspace runs, such a home) is recorded as `refused`, not as a
failed move. The counters (`capacity_days`: `moves`, `moves_failed`, `rebalanced`), the member
counts per host and `GET admin/autoscale` (`moves`: the settings, the kept copies, the last ten moves) follow.

### The copy channel
The two hosts must not get each other's credentials or a way to reach each other, so **the app is the only party that talks to
both**, over the channel it already has to each: the docker proxy of that host, with the app's client certificate.
- On the source the app makes a helper container, the **reader**: it runs `tar` over the home and writes the archive to its output.
- On the target it makes the **unpacker**: `tar` reading the archive from its input into the new home.
- The app attaches to both through the Docker API and pipes one into the other: never more in its memory than the sockets'
  buffers, never a file on the app host. It counts the bytes and stops at twice the member's allowance plus 1 GiB (an archive of a
  home within its quota is never that large; an account with no allowance has no cap), after 5 minutes without a byte, or after 2
  hours in all.
- A third helper, the **lister**, makes the verification line on each host.

Each helper is the base workspace image, run as the image's own user (uid 1000: the owner of every file in a home; on a host that
shifts ids the helper is in the same user namespace as a workspace, so it is the same shifted owner), with **no capability, no
network, a read-only root file system, a memory and a process limit, and one mount: that member's own home directory**, read-only
for the reader and the lister. The commands are fixed text in `server/lib/runtime/copy.js`. A helper is a member's workspace with
everything taken away: it can read or write nothing the member could not, cannot make a device file, and cannot give a file to
another owner. The reader's and the unpacker's logging is off: the archive never reaches the host's container log.

The archive is GNU tar's POSIX format with numeric ids, the member's own extended attributes (`user.*`), and holes kept as holes
(`--sparse`: a 3 GiB file with 4 bytes of data was a 30 KiB archive when the commands were tried). Ownership needs no privilege:
both helpers are the owner. Modes are restored exactly (`--preserve-permissions`). Not carried: POSIX ACLs, sockets (tar skips
them; the listing leaves them out too), access and change times.

**What the proxy allows for it, exactly** (`server/dockerproxy.js`):
- `POST /containers/create?name=<prefix>-(moveout|movein|movesum)-u<uid>`: the proxy **builds the body itself** from its own
  settings (the image, the homes directory) and the member id in the name, with the same function the app uses, and admits a body
  only when it is equal to that one. Nothing in it is the caller's to choose. Refused without homes mode.
- `POST /containers/<prefix>-moveout-u<uid>/attach?stream=1&stdout=1&stderr=1` and
  `POST /containers/<prefix>-movein-u<uid>/attach?stream=1&stdin=1&stdout=1&stderr=1`: these two strings to the last byte. No
  attach to a workspace, the quota helper, the store helper or the lister. The unpacker's attach is the one call whose body is
  streamed instead of read as JSON: it is judged on its path before a byte of the body is read, the proxy asks the engine for a
  hijacked connection and feeds the body into it, and the end of the body is the end of the unpacker's input.
- start, wait, stop, logs and delete of those three names: the rule that exists for every container of the stack.
- Nothing else is new: no `exec`, no archive (`docker cp`) call, no volume delete.
- **For every create it admits** (a workspace, the quota helper, the store helper, these three): the engine is sent the body that
  was judged, written out again by the proxy with its own length, never the caller's bytes. A key written twice is one value to
  the proxy's parser and a merge of both to the engine's, so the caller's bytes could carry fields the check never saw.
- The member id in a name is admitted in one form only (no leading zero), for every kind.
- A request that cannot be judged (a path that reads as a host, a bad escape) is refused; it never ends the proxy.
To carry a long body the proxy's server no longer ends a request after 5 minutes (node's default, which cannot be lifted for one
request). Instead every other request is bounded by the proxy itself: an ordinary one must send its body (at most 1 MiB) within
30 seconds, and the reader's attach is refused when it announces a body. Only the unpacker's attach may take its time.

**The channel that was rejected:** the engine's own archive calls (`GET` / `PUT /containers/<id>/archive`, what `docker cp` uses).
They need no helper command, but the archive is then packed and unpacked by the Docker daemon itself, as root on the host: device
files and foreign owners in an archive would be created as written, the handling of ids on a host that shifts them is the
daemon's and differs by direction and version, only one extended attribute is carried, and a file with a hole travels as all its
zeros. With a helper the unpacking is done by an unprivileged process and the kernel enforces what it may not do.

## The rebalance rule
`move.rebalance()`, called by the sweeper at every tick. **Off by default**, behind its own admin setting (`site_kv`
`sandbox_rebalance`; `node server/cli.js autoscale rebalance on|off|default`, or `POST admin/autoscale {rebalance}`), and with
auto-scale off it never runs whatever the setting says. One move at a time. It moves:
- **from** a host that refused a start for room in the last hour (`hosts.refused_at`, written by the memory gate) and is up;
- **to** another host that is up and answers (**never** a host started for it), with room for the member's workspace under its
  memory budget and under `MAM_SANDBOX_HOST_MEMBERS_MAX`, and that after the move is **not the fuller of the two**: not by the
  members living on it, not by the share of its budget in use. Members living on a host = its rows of `member_hosts` and, on
  host 1, every member who has a home and no row yet (`hosts.livingCounts`: a member from before the table gets a row at their
  next start and lives on host 1 until then);
- **the member** of the full host whose workspace is not running and has been unused the longest, **never** one placed or moved in
  the last day, nor one whose move failed in the last week, nor one whose last move ended on an entry of their home that its
  owner may not read (`member_moves.why = 'unreadable'`: the same home fails the same way, so the rule leaves that member alone
  until a move by hand has been tried again), nor one for whom two moves gave way in the last week (a workspace that starts
  more often than its home takes to copy). Only members with a row are candidates;
- **never more than** `sandbox_moves_day` (default `MAM_SANDBOX_MOVES_DAY`, 4) in 24 hours; a try that fails counts.
Every move it makes or fails is one line in the app's log with its reasons, a "nothing moves" is logged when its reason changes,
and the day's row counts them (`rebalanced`, `moves`, `moves_failed`).

## Moving a member: what the proxy admits and what a move does
Read as an adversary would. "Cannot" below means: by what the proxy admits and the kernel
enforces on a host, not by the app behaving well.

**A compromised app host** holds the client certificate of every proxy. Before the move existed it could already start any
member's workspace and run the quota helper, whose command it chooses, as root with two capabilities over all homes of a host. The
move adds to that: nothing it can read or write that it could not, and one thing it can hold, an unpacker's attach that never
ends. It still cannot get the Docker socket, run another image, mount anything but the homes, or give a container a capability
the shapes do not name: the three new bodies are compared whole, and what is compared is what the engine is sent.

**A compromised workspace host as the source** decides every byte of the archive and of its own listing.
- It cannot reach the target host: nothing is opened between hosts, and it does not choose the target, the path or the command.
- What it sends is unpacked by a process with no capability and no network, as the home's owner, whose only writable place is that
  one member's new home. A path with `..` is refused by tar and an absolute one made relative; a link that points out of the home
  is put in place only after everything else, so nothing is written through one (tried: a link followed by a file under its name
  ends the unpacking with an error and the place it pointed to stays empty); a device file cannot be made (no `CAP_MKNOD`: the
  unpacking fails); a file cannot be given to another owner; a setuid bit lands on a file owned by the member, which gives nobody
  anything. The size is bounded by the byte cap and, on disk, by the project quota the kernel enforces. For an account with no
  storage allowance neither bound exists: such a source can fill the target's homes disk.
- A listing that lies only makes that member's move pass or fail, and that member's home was the source's already.
- What does get through is hostile CONTENT in that one member's home, which then runs inside that member's workspace on the
  target, with what any member's own code has there. Moving members off a host that is believed compromised spreads its reach no
  further than a workspace, but the rule should be switched off for that host all the same.
- Against the app: the framed stream is passed on in pieces and never held; error text from a helper is cut to 300 printable
  characters before it is logged or stored; an answer to an ordinary call larger than 32 MiB is dropped instead of read
  (`engine.js`).

**A compromised workspace host as the target** gets the homes that are moved to it: that is what a move is. It cannot ask for
one. With the rule on, a host that looks up and roomy receives up to `sandbox_moves_day` members a day from a full host, so the
number of homes a compromised host has seen grows over time where before it was fixed at its own members. The rule is off by
default for that reason among others; the kept copy on the source lets a move to a bad host be undone for a day.

**A hostile member's home** (the hosts are sound):
- *Links out of the home, hard links:* tar stores a link as a link and never follows one; the listing does not follow links and
  hashes regular files only; the removal script never follows one. A hard link to a file outside the home cannot exist (the home
  is the only part of that file system a workspace sees).
- *Device files:* a workspace cannot make one. If one is there, the unpacker cannot make it either and the move fails.
- *Setuid files:* carried as they are; owned by the member; no helper executes anything from a home.
- *Names:* a newline, a leading dash, a backslash in a name do not break the listing (entries are separated by a zero byte, every
  path starts with `./`). Tried with a name holding a newline.
- *A 200 GB file that is a hole:* travels as its data only and is recreated as a hole; the quota counts blocks. The verification
  does read it (as zeros), on both hosts: slow, bounded by an hour per listing. A member can make their own home too slow to
  verify, or unreadable to its own owner (a file of mode 000): the move then fails and they stay where they are; the rule leaves
  them alone for a week, and after an unreadable entry until a move by hand has been tried again.
- *Very many files:* the listing sorts with 64 MiB and a 512 MiB temporary file system; a home with more files than that sorts
  (millions) fails the verification and is not moved.
- *A file that changes during the copy:* the workspace is stopped, and a start ends the move before it runs ("A member who returns during a move"), so nothing of the member's runs during the copy. If a file
  changed all the same, tar says so (its exit code fails the move) or the two listings differ.
- *What is not verified:* extended attributes are carried but are not part of the listing; ACLs are not carried at all.

**The lock.** A start in the same process is excluded by the gate and the in-flight check. A start in ANOTHER process (the app,
while `cli.js hosts move` runs) that had passed its last check a moment before the lock was written is caught three ways: the
mover waits 1.5 s before its first look, the runtime asks for the lock again with nothing awaited before it sends the container's
create, and the mover looks at the source once more after the verification and switches only if nothing runs. What remains is a
start whose create reaches the engine in the instant between that last look and the switch: its session would be on the kept
home, and what it wrote there would not be in the member's home. Not closed; it needs a start and a hand-run move of the same
member within milliseconds.

Each rule above has a test that fails without it (`test/dockerproxy-move.test.js`, `test/lib/move.test.js`). What is open is under
"Build status".

**Left open:** the instant described under "The lock"; an account with no storage allowance has no byte cap; the unpacker's
attach has no limit on its time at the proxy (the app ends it); after a database restored from a backup older than a move, a member's row names
the host their home has left (their start then fails on the missing directory instead of making an empty home; no command repairs
that yet: the member's row and marker have to be set by hand to the host the home is on).

## Measurement
`server/lib/capacity.js` keeps one row per day (table `capacity_days`): workspaces running (peak and mean), memory counted against the
budget, starts that waited in line and for how long, starts refused for room, host starts and stops, the time the hosts were up, and
the homes moved (done, failed, and how many of them the rebalance rule made).
`GET admin/capacity` returns the days. Use it to choose the host size and the limits from numbers.

## Settings
| Setting | Default | |
|---|---|---|
| `MAM_SANDBOX_AUTOSCALE` | off | default of the admin setting "auto-scale"; `1` = the pool |
| `MAM_SANDBOX_HOSTS_MAX` | `1` | default of the admin setting "most hosts" |
| `MAM_SANDBOX_SPEND_MAX` | `0` | default of the admin setting "most spend a month", dollars; 0 = no ceiling set = the pool adds nothing |
| `MAM_SANDBOX_HOST_PRICE_HOUR` | none | dollars per host hour: a number, or `size=price,...` |
| `MAM_SANDBOX_HOST_PRICE_DISK_MONTH` | none | dollars a month for one host's disks |
| `MAM_SANDBOX_HOST_MEMBERS_MAX` | `0` | most members placed on one host; 0 = no limit |
| `MAM_SANDBOX_HOST_EMPTY_DAYS` | `7` | days without a member before a host is reported for removal |
| `MAM_SANDBOX_HOST_REMOVE` | off | `1` = such a host is removed |
| `MAM_SANDBOX_MOVE_KEEP_H` | `24` | hours the old home is kept after a move |
| `MAM_SANDBOX_REBALANCE` | off | default of the admin setting "rebalance"; `1` = on (and still nothing with auto-scale off) |
| `MAM_SANDBOX_MOVES_DAY` | `4` | default of the admin setting "most moves in 24 hours" |
| `MAM_SANDBOX_HOST_TEMPLATE`, `MAM_SANDBOX_HOST_SLOTS`, `MAM_SANDBOX_HOST_PROXY_PORT` | | module `host-aws`: the launch template and the slots |

## Not built
- **A button for a move, and the rule's two settings, in the admin page.** They are `cli.js` and `POST admin/autoscale` only; the
  "Workspace hosts" card does not show them (`GET admin/autoscale` carries `moves`).
- **A move of a home on a named volume.** Homes mode only.
- **A second host size.** The table has a size and a memory budget per host and the prices can be per size; the launch template and
  the placement would need a rule for which size to make. Add it only when measurement shows many build-heavy members.
- **Waiting in line at a limit.** A start at a limit is refused with the ordinary message; it does not wait for room.
- **More than one app host.** The app itself does not scale out here.
- **A host that sets itself up.** See "A host made by hand": the launch template's first boot does not bring the proxy stack.
- **A mail at a limit.** The notice is in the log, on the admin page and in `status()`; core sends no mail of its own. A site's watch
  job reads `status().notice` and mails it.

## Build status
| Step | What is built | Where |
|---|---|---|
| 1 Measurement | One row per day: workspaces running (peak, mean), memory against the budget (of all hosts together), starts, starts that waited in line, starts refused for room (the memory gate and placement), host starts and stops, host up-time. `GET admin/capacity`. | `server/lib/capacity.js`, migration 033, `server/lib/sweep.js` `measure` |
| 2 The hosts table | `hosts` and `member_hosts`; host 1 is the host of every install and every existing member is on it; a per-host up-time book for the month. | `server/lib/runtime/hosts.js`, migration 034 |
| 3 Every call on the member's host | Endpoint, power, memory budget and start line per host; the list, the image audit, the sweeper and the store mirror ask every host; a stopped or unreachable host never changes what is said of another's members. | `server/lib/runtime/{docker,host,engine}.js`, `server/lib/storeMirror.js`, `test/lib/two-hosts.test.js` |
| 4 Placement and the spend ceiling | `place`, `mayStart`, the three admin settings, the estimate, the one notice, the sweeper's part (removal candidates), `GET`/`POST admin/autoscale`, the "Workspace hosts" card, `cli.js autoscale` and `hosts [add]`. Off by default. | `server/lib/autoscale.js`, `server/routes/admin.js`, `server/cli.js`, `journal-app/dashboard/app/settings.js`, `test/lib/autoscale.test.js`, `test/lib/autoscale-off.test.js` |
| 5 The recipe for further hosts on AWS | Slots (interface, public address, route), one launch template, a host by hand per slot, the power key's rights, the outputs the deploy scripts read; one server certificate for all hosts; `dev/sandbox-pool-deploy.sh`, called by `dev/app-deploy.sh`. **Written, formatted and validated; never applied, so no part of it has met the cloud.** | `deploy/aws/sandbox_pool.tf`, `deploy/aws/network.tf`, `dev/sandbox-host-deploy.sh` |

| 6 Moving a member | `moveMember`, `moveBack`, `dropKept`, the kept home and its sweep, the lock that makes a start wait (taken in one immediate transaction) and the mark by which a waiting start ends the move, `cli.js hosts move / move-back / move-clean`. The copy channel: three fixed helpers, a streamed attach, the proxy's rule. Migration 035 (`member_moves`, `hosts.refused_at`, three counters), migration 036 (`member_moves.wanted`, `why`). | `server/lib/move.js`, `server/lib/runtime/{copy,docker,engine,hosts}.js`, `server/dockerproxy.js`, `test/lib/move.test.js`, `test/dockerproxy-move.test.js` |
| 7 The rebalance rule | `rebalance` / `decide`, its two admin settings, `cli.js autoscale rebalance / moves-day`, one log line per decision, the counters. Off by default. | `server/lib/move.js`, `server/lib/sweep.js`, `server/routes/admin.js` |

Proven only with fakes (two fake Docker engines, a fake power driver, a fake host module): everything of step 4, and of steps 6 and
7 the whole order of a move, each failure point, the lock, the undo, the sweep and every "never" of the rule; the fake engine plays
the helpers (a home is a buffer), so what the fakes prove is the app's and the proxy's part, through a real proxy in both
directions. The helper commands themselves were tried as an unprivileged user in the workspace image (modes, links, a hard link,
a name with a newline, a 3 GiB hole, a hostile archive), not in a container made by the proxy. **Not proven anywhere:** a move
between two real hosts (the engine's attach through the proxy with mutual TLS, a hijacked connection's half-close on a real
engine, the helper under user-namespace remapping, the project quota on the target, a home of real size and its time); the
rebalance rule on a live site. Also not proven anywhere: two real hosts with terminals and chat on both, a real host made from the
launch template, the power key's policy for the pool, a start of a stopped further host by the app.

**Open (known, not built):**
- **A move that gives way was only ever played against the fake engines.** That the helpers of a real engine end at once when
  their attach is closed and they are stopped, and how long the removal of a half-written home takes there, is to be seen on real
  hosts before the rule is switched on at a site with members: a move by hand, and a second one during which that member's
  workspace is opened. `cli.js autoscale rebalance on` prints this.
- **The `rmdir`-only removal** (a target whose making was never heard of) is the quota helper with another command: played
  against the fake engines only, like the rest. Where the directory there is not empty it stays, and a later move of that
  member to that host is refused ("a home of this member is on host N already") until an operator has looked at it.
- **A remover that hangs longer than ten minutes** and then goes on removes whatever is at that path by then (its claim was
  taken over and the row cleared): it needs a process that stood still that long in the middle of a removal.
- **A home with an entry its own owner may not read is not moved**, by design (the helper is given nothing more to read with):
  the move names the entries, the rule leaves the member alone, and it is tried again by hand once the member has changed them.
  Nothing tells the member; an operator reads it in the move's row and the log.
- **Members without a row are counted, not moved**: the rule picks its candidates from `member_hosts`, so a member from before
  the table is not a candidate until their next start has given them a row.
