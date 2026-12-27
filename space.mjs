// Fixed program shared by the host and containers. No request data is included
// in the command string. Read a policy flag and individual folder names from
// stdin. Refuse an interrupted request before starting a walk.
export const program = String.raw`
export LC_ALL=C
unset CDPATH
IFS= read -r restricted || exit 11
cd -P / || exit 11
base=""
while :; do
  IFS= read -r name || exit 11
  [ -n "$name" ] || break
  case "$name" in .|..|*/*) exit 11;; esac
  base="$base/$name"
  case "$base" in /dev|/sys|/proc|/run) exit 12;; esac
  [ ! -L "./$name" ] && cd -P "./$name" || exit 11
  [ "$PWD" = "$base" ] || exit 11
done

# Only local data filesystems. Exclude nested mount points even if their
# backing device is the same as the folder (bind mounts).
case "$(/usr/bin/stat -f -c %T .)" in
  ext2/ext3|ext4|xfs|btrfs|zfs|overlayfs|f2fs|vfat|msdos|exfat|ntfs|ntfs3|tmpfs|squashfs) ;;
  *) exit 12;;
esac
[ -r /proc/self/mountinfo ] || exit 12
set --
printf "F\\0"
while IFS=" " read -r id parent device root mount extra; do
  [ "$mount" != / ] || continue
  case "$mount" in *\\*) mount=$(printf "%b" "$mount");; esac
  if [ "$restricted" = 1 ]; then
    case "$base/" in "$mount"/*) exit 12;; esac
  fi
  case "$mount" in
    "$base"/*)
      relative=${'${mount#"$base"}'}
      case "$relative" in *"*"*|*"?"*|*"["*|*"\\"*) exit 12;; esac
      [ "$#" -lt 2048 ] || exit 12
      set -- "$@" "--exclude=.$relative"
      case "${'${relative#/}'}" in */*) ;; *) printf "m%s\\0" "${'${relative#/}'}";; esac
      ;;
  esac
done < /proc/self/mountinfo

# The F header means that only non-regular entries need a manifest. Keep
# filenames on the target until du actually has an allocated size for them.
/usr/bin/find -P . -xdev -mindepth 1 -maxdepth 1 ! -type f -printf "%y%f\\0" || exit 13
printf "\\0"
set -- /usr/bin/du -P -x -a -B1 --max-depth=1 --null "$@" -- .
if [ -x /usr/bin/stdbuf ]; then exec /usr/bin/stdbuf -o0 "$@"; fi
exec "$@"
`;

const limit = 8 * 1024 * 1024;
const nameOK = (s) =>
  s && s !== '.' && s !== '..' && !/[\/\x00-\x1f\x7f\uFFFD]/u.test(s) && Buffer.byteLength(s) <= 255;
const rank = (a, b) => b.size - a.size || a.name.localeCompare(b.name);

// Parse only complete NUL-delimited records. Retain a bounded manifest and
// the largest results, never whole directory listings or raw command output.
function reader(path, check) {
  let tail = Buffer.alloc(0),
    manifest = true,
    files = false,
    partial = false,
    total = null,
    count = 0;
  const types = new Map(),
    waiting = new Set(),
    items = [];
  function row(line) {
    if (manifest) {
      if (!line) {
        manifest = false;
        return;
      }
      if (line === 'F' && !types.size) {
        files = true;
        return;
      }
      const kind = line[0],
        name = line.slice(1);
      if (!nameOK(name)) {
        partial = true;
        return;
      }
      if (types.get(name) === 'm') return;
      if (types.size >= 50000) {
        partial = true;
        return;
      }
      if (types.has(name)) {
        partial = true;
        return;
      }
      types.set(name, kind);
      if (kind === 'd') waiting.add(name);
      return;
    }
    const match = /^(\d{1,16})\t\.(?:\/(.+))?$/u.exec(line);
    const size = Number(match?.[1]);
    if (!Number.isSafeInteger(size)) {
      partial = true;
      return;
    }
    const name = match[2];
    if (name === undefined) {
      total = size;
      return;
    }
    if (!nameOK(name)) {
      partial = true;
      return;
    }
    const type = types.get(name) || (files && types.size < 50000 ? 'f' : null);
    if (!type) partial = true;
    if (type !== 'd' && type !== 'f') return;
    waiting.delete(name);
    count++;
    if (items.length >= 60 && size < items[59].size) return;
    items.push({ name, size, directory: type === 'd' });
    if (items.length === 120) {
      items.sort(rank);
      items.length = 60;
    }
    if (items.length === 60) items.sort(rank);
  }
  function feed(chunk) {
    if (tail.length) chunk = Buffer.concat([tail, chunk]);
    let from = 0;
    while (true) {
      const end = chunk.indexOf(0, from);
      if (end === -1) break;
      if (end - from <= 512) row(chunk.toString('utf8', from, end));
      else partial = true;
      from = end + 1;
    }
    tail = chunk.subarray(from);
    check(tail.length <= 512, 413, 'Invalid disk scan output. Try a smaller folder.');
  }
  function snapshot(code, running = false) {
    if (code === 11) check(false, 400, 'Choose an existing folder without symbolic links.');
    if (code === 12) check(false, 403, 'Choose a local data folder outside system and restricted mounts.');
    const timeout = code === 124 || code === 137;
    if (!running)
      check(
        total !== null || items.length || (timeout && waiting.size),
        timeout ? 504 : 502,
        timeout
          ? 'Scan time limit reached. Try a smaller folder.'
          : 'Could not measure this folder. Check that GNU find, stat and du are installed.',
      );
    const pending = [];
    if (running || timeout || (waiting.size && code !== 0)) {
      for (const name of waiting) {
        pending.push(name);
        if (pending.length >= 60) break;
      }
    }
    const top = items.slice().sort(rank).slice(0, 60);
    return {
      path,
      total,
      items: top,
      partial: partial || code !== 0 || total === null || tail.length > 0,
      ...(pending.length ? { pending } : {}),
      ...(timeout ? { timedOut: true } : {}),
      ...(running ? { running: true, measured: count } : {}),
    };
  }
  return { feed, snapshot };
}

export async function scanFolder(client, target, path, { check, Problem, watch }) {
  const id = target.container;
  if (id !== undefined) check(Number.isSafeInteger(id) && /^[1-9]\d{2,8}$/.test(String(id)));
  // lxc-attach bypasses pct's Perl startup. Use the same verified container
  // ID and a fixed command, retaining pct on hosts without lxc-attach.
  const attach =
    id && watch
      ? 'if [ -x /usr/bin/lxc-attach ]; then set -- /usr/bin/lxc-attach -n ' +
        id +
        ' --clear-env --; else set -- /usr/sbin/pct exec ' +
        id +
        ' --; fi; '
      : '';
  const command =
    attach +
    'exec /usr/bin/timeout -k 1s ' +
    (watch ? '30s' : '16s') +
    // Lowest best-effort I/O priority keeps busy hosts making some progress
    // where an idle-class walk could otherwise be starved until timeout.
    ' /usr/bin/nice -n 15 /usr/bin/ionice -t -c 2 -n 7 ' +
    (id
      ? (watch ? '"$@" ' : '/usr/sbin/pct exec ' + id + ' -- ') +
        '/usr/bin/timeout -k 1s ' +
        (watch ? '27s ' : '13s ')
      : '') +
    "/bin/sh -c '" +
    program +
    "'";
  const input =
    (target.readOnly ? '1\n' : '0\n') + (path === '/' ? '' : path.slice(1).replaceAll('/', '\n') + '\n') + '\n';
  const report = reader(path, check);
  if (watch) watch(() => report.snapshot(null, true));
  return new Promise((resolve, reject) => {
    let stream,
      finished = false,
      length = 0;
    const timer = setTimeout(() => finish(124), watch ? 33000 : 19000);
    timer.unref();
    function finish(code, error) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (error || code === 124) stream?.close();
      if (error) return reject(error);
      try {
        resolve(report.snapshot(code));
      } catch (err) {
        reject(err);
      }
    }
    const fail = () => finish(null, new Problem(502, 'The host could not complete this disk scan.'));
    try {
      client.exec(target.scanCommand ?? command, (err, s) => {
        if (err || finished) {
          s?.close();
          return fail();
        }
        stream = s;
        s.on('error', fail);
        s.stderr.resume();
        s.on('data', (chunk) => {
          if (finished) return;
          length += chunk.length;
          try {
            if (length > limit) return finish(124);
            report.feed(chunk);
          } catch (error) {
            finish(null, error);
          }
        });
        s.once('close', (code) => finish(code));
        s.end(input);
      });
    } catch {
      fail();
    }
  });
}

// Requests can leave the drawer while the remote process finishes. A short
// cache per authenticated SSH connection lets Back and reopen reuse one walk.
// Every request must still pass the live machine and ACL checks in sftp.mjs.
export function createFolderReader(options) {
  const sessions = new WeakMap();
  let active = 0;
  return async function readFolder(record, target, { node, vmid, path, watch, refresh }) {
    if (!watch) {
      options.check(active < 2, 409, 'Two folder scans are already running.');
      active++;
      try {
        return await scanFolder(record.client, target, path, options);
      } finally {
        active--;
      }
    }
    if (!sessions.has(record)) sessions.set(record, new Map());
    const jobs = sessions.get(record);
    const key = JSON.stringify([node, vmid, path, !!target.readOnly]);
    for (const [k, job] of jobs) if (job.until <= Date.now()) jobs.delete(k);
    let job = jobs.get(key);
    if (!job || (refresh && job.finished)) {
      if (active >= 2) return { path, total: null, items: [], running: true, waiting: true };
      while (jobs.size >= 16) jobs.delete([...jobs].find(([, j]) => j.finished)[0]);
      job = { started: Date.now() };
      jobs.set(key, job);
      active++;
      job.promise = scanFolder(record.client, target, path, {
        ...options,
        watch: (preview) => (job.preview = preview),
      })
        .then(
          (data) => {
            job.data = data;
          },
          (err) => {
            job.error = err;
          },
        )
        .finally(() => {
          active--;
          job.finished = Date.now();
          job.until = job.finished + (job.error ? 5000 : job.data.partial ? 15000 : 60000);
          delete job.preview;
        });
    }
    if (!job.finished) {
      let timer;
      await Promise.race([
        job.promise,
        new Promise((resolve) => {
          timer = setTimeout(resolve, 170);
        }),
      ]);
      clearTimeout(timer);
    }
    if (job.error) throw job.error;
    if (!job.finished) return { ...job.preview(), elapsed: Date.now() - job.started };
    return { ...job.data, measuredAt: job.finished };
  };
}
