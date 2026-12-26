// Fixed program shared by the host and containers. No request data is included
// in the command string. Read a policy flag and individual folder names from
// stdin. Refuse an interrupted request before starting a walk.
const program = String.raw`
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
      ;;
  esac
done < /proc/self/mountinfo

/usr/bin/find -P . -xdev -mindepth 1 -maxdepth 1 -printf "%y%f\\0" || exit 13
printf "\\0"
exec /usr/bin/du -P -x -a -B1 --max-depth=1 --null "$@" -- .
`;

const limit = 2 * 1024 * 1024;
const nameOK = (s) =>
  s && s !== '.' && s !== '..' && !/[\/\x00-\x1f\x7f\uFFFD]/u.test(s) && Buffer.byteLength(s) <= 255;

function result(path, bytes, code, check) {
  if (code === 11) check(false, 400, 'Choose an existing folder without symbolic links.');
  if (code === 12) check(false, 403, 'Choose a local data folder outside system and restricted mounts.');
  const timedOut = code === 124 || code === 137;
  const message = timedOut
    ? 'Disk scan timed out. Choose a smaller folder.'
    : 'Could not measure this folder. Check that GNU find, stat and du are installed.';
  const output = bytes.toString('utf8').split('\0');
  // A timeout can split the final record, which must never be parsed as complete.
  output.pop();
  const split = output.indexOf('');
  check(split >= 0 && split <= 50000, timedOut ? 504 : 502, message);
  const types = new Map();
  let partial = code !== 0;
  for (let i = 0; i < split; i++) {
    const name = output[i].slice(1);
    if (!nameOK(name) || types.has(name)) partial = true;
    else types.set(name, output[i][0]);
  }
  const items = [];
  let total = null;
  for (let i = split + 1; i < output.length; i++) {
    const row = /^(\d{1,16})\t\.(?:\/(.+))?$/u.exec(output[i]);
    const size = Number(row?.[1]);
    if (!Number.isSafeInteger(size)) {
      partial = true;
      continue;
    }
    const name = row[2];
    if (name === undefined) {
      total = size;
      continue;
    }
    const type = types.get(name);
    types.delete(name);
    if (!type) partial = true;
    if (type === 'd' || type === 'f') items.push({ name, size, directory: type === 'd' });
  }
  check(total !== null || items.length, timedOut ? 504 : 502, message);
  items.sort((a, b) => b.size - a.size || a.name.localeCompare(b.name));
  return { path, total, items: items.slice(0, 60), partial: partial || total === null };
}

export async function scanFolder(client, target, path, { check, Problem }) {
  const id = target.container;
  if (id !== undefined) check(Number.isSafeInteger(id) && /^[1-9]\d{2,8}$/.test(String(id)));
  const command =
    '/usr/bin/timeout -k 1s 16s /usr/bin/nice -n 15 /usr/bin/ionice -t -c 3 ' +
    (id ? '/usr/sbin/pct exec ' + id + ' -- /usr/bin/timeout -k 1s 13s ' : '') +
    "/bin/sh -c '" +
    program +
    "'";
  const input =
    (target.readOnly ? '1\n' : '0\n') +
    (path === '/' ? '' : path.slice(1).replaceAll('/', '\n') + '\n') +
    '\n';
  const { bytes, code } = await new Promise((resolve, reject) => {
    let stream,
      finished = false,
      length = 0;
    const parts = [];
    const timer = setTimeout(() => fail(504, 'Disk scan timed out. Choose a smaller folder.'), 19000);
    timer.unref();
    function fail(status = 502, message = 'The host could not complete this disk scan.') {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      stream?.close();
      reject(new Problem(status, message));
    }
    try {
      client.exec(command, (err, s) => {
        if (err || finished) {
          s?.close();
          return fail();
        }
        stream = s;
        s.on('error', () => fail());
        s.stderr.resume();
        s.on('data', (chunk) => {
          if (finished) return;
          length += chunk.length;
          if (length > limit) return fail(413, 'Too many entries. Choose a smaller folder.');
          parts.push(chunk);
        });
        s.once('close', (code) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          resolve({ bytes: Buffer.concat(parts), code });
        });
        s.end(input);
      });
    } catch {
      fail();
    }
  });
  return result(path, bytes, code, check);
}
