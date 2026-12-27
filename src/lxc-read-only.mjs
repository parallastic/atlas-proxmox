// Opt-in read-only transport for protected Debian LXCs without an SFTP server.
// The SSH command is constant except for the configured numeric guest ID.
// Requested actions and paths travel exclusively in one JSON line over stdin.
import { createHash } from 'node:crypto';
import { fileAttributes } from './file-attributes.mjs';

export const readerProgram = String.raw`
import sys
sys.dont_write_bytecode = True
import os, stat, json, base64, re

def fail(code):
    print(json.dumps({"error":code}))
    raise SystemExit

def component(name):
    return name not in ("",".","..") and "/" not in name and not re.search(r"[\x00-\x1f\x7f\ud800-\udfff\ufffd]",name)

def run():
    req=json.loads(sys.stdin.buffer.readline(32768))
    action,path=req["action"],req["path"]
    if action not in ("connect","list","read") or not isinstance(path,str) or not path.startswith("/"):
        fail(403)
    parts=path.split("/")[1:] if path!="/" else []
    if not all(map(component,parts)) or (parts and parts[0] in ("proc","dev","sys")):
        fail(403)
    # This fixed kernel metadata file is never returned. Reject all nested
    # mounts (including same-device bind mounts) before entering them.
    blocked={"/proc","/dev","/sys"}
    root_type=None
    with open("/proc/self/mountinfo","rb") as mountinfo:
        for line in mountinfo:
            left,right=line.split(b" - ",1)
            name=os.fsdecode(re.sub(rb"\\([0-7]{3})",lambda m:bytes([int(m[1],8)]),left.split()[4]))
            if name=="/":
                root_type=right.split()[0]
            else:
                blocked.add(name)
    if root_type not in (b"ext4",b"xfs",b"zfs",b"btrfs",b"overlay",b"tmpfs"):
        fail(403)
    flags=os.O_NOFOLLOW|os.O_RDONLY|os.O_NONBLOCK|os.O_NOCTTY
    folder=os.open("/",flags|os.O_DIRECTORY)
    device=os.fstat(folder).st_dev
    if action=="connect":
        return {"cwd":"/"}
    prefix=""
    for index,name in enumerate(parts):
        prefix+="/"+name
        if prefix in blocked:
            fail(403)
        info=os.stat(name,dir_fd=folder,follow_symlinks=False)
        reading=action=="read" and index==len(parts)-1
        valid=stat.S_ISREG(info.st_mode) if reading else stat.S_ISDIR(info.st_mode)
        if info.st_dev!=device or not valid:
            fail(403)
        if reading and info.st_size>32768:
            fail(413)
        fd=os.open(name,flags if reading else flags|os.O_DIRECTORY,dir_fd=folder)
        current=os.fstat(fd)
        if current.st_dev!=device or current.st_ino!=info.st_ino or current.st_mode!=info.st_mode:
            fail(403)
        if reading:
            with os.fdopen(fd,"rb") as stream:
                data=stream.read(32769)
            if len(data)>32768:
                fail(413)
            return {"data":base64.b64encode(data).decode("ascii")}
        os.close(folder)
        folder=fd
    if action!="list":
        fail(403)
    entries=[]
    incomplete=False
    with os.scandir(folder) as listing:
        for index,item in enumerate(listing):
            if index>=4096:
                fail(413)
            name=item.name
            if not component(name) or prefix+"/"+name in blocked:
                incomplete=True
                continue
            try:
                info=item.stat(follow_symlinks=False)
            except OSError:
                incomplete=True
                continue
            if info.st_dev!=device or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
                incomplete=True
                continue
            entries.append({"name":name,"type":"dir" if stat.S_ISDIR(info.st_mode) else "file",
                            "size":info.st_size,"mtime":int(info.st_mtime),
                            "mode":info.st_mode,"uid":info.st_uid,"gid":info.st_gid})
    return {"entries":entries,"incomplete":incomplete}

try:
    print(json.dumps(run(),separators=(",",":")))
except FileNotFoundError:
    fail(404)
except Exception:
    fail(403)
`;

function request(client, container, action, path, override) {
  if (!Number.isSafeInteger(container) || !/^[1-9]\d{2,8}$/.test(String(container)) || readerProgram.includes("'"))
    throw Error('Invalid reader setup.');
  const command = '/usr/sbin/pct exec ' + container + " -- /usr/bin/python3 -I -S -c '" + readerProgram + "'";
  return new Promise((resolve, reject) => {
    const fail = () => reject(Error('Reader unavailable.'));
    client.exec(override ?? command, (err, stream) => {
      if (err) return fail();
      stream.stderr.resume();
      const chunks = [];
      let total = 0;
      const cap = action === 'list' ? 4 * 1024 * 1024 : 45000;
      stream.on('error', fail);
      stream.on('data', (chunk) => {
        total += chunk.length;
        if (total > cap) {
          fail();
          stream.close();
          return;
        }
        chunks.push(chunk);
      });
      stream.once('close', (code) => {
        if (code !== 0 || total > cap) return fail();
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          fail();
        }
      });
      stream.end(JSON.stringify({ action, path }) + '\n');
    });
  });
}

export async function readProtected(client, target, action, path, { check, Problem, validPath, command }) {
  check(target.readOnly === true && target.python === true && ['connect', 'list', 'read'].includes(action), 403);
  check(validPath(path) && !/^\/(?:proc|sys|dev)(?:\/|$)/.test(path), 403, 'This path is unavailable.');
  const reply = await request(client, target.container, action, path, command).catch(() => null);
  const bad = () => {
    throw new Problem(502, 'The container reader is unavailable. Check Python 3 in the container.');
  };
  if (!reply || typeof reply !== 'object') bad();
  if (reply.error === 403)
    throw new Problem(403, 'This reader only supports local files and directories without links.');
  if (reply.error === 404) throw new Problem(404, 'File path not found.');
  if (reply.error === 413)
    throw new Problem(
      413,
      action === 'list' ? 'Directory exceeds 4096 entries.' : 'This reader supports files up to 32 KiB.',
    );
  if (action === 'connect') {
    if (reply.cwd !== '/') bad();
    return { cwd: '/' };
  }
  if (action === 'read') {
    if (typeof reply.data !== 'string') bad();
    const bytes = Buffer.from(reply.data, 'base64');
    if (bytes.length > 32768 || bytes.toString('base64') !== reply.data) bad();
    return { data: reply.data, revision: createHash('sha256').update(bytes).digest('hex') };
  }
  if (!Array.isArray(reply.entries) || reply.entries.length > 4096) bad();
  const entries = reply.entries.map((row) => {
    if (
      !row ||
      typeof row.name !== 'string' ||
      row.name.includes('/') ||
      !row.name ||
      !validPath('/' + row.name) ||
      !['file', 'dir'].includes(row.type) ||
      !Number.isSafeInteger(row.size) ||
      row.size < 0 ||
      !Number.isSafeInteger(row.mtime)
    )
      bad();
    return { name: row.name, type: row.type, size: row.size, mtime: row.mtime, ...fileAttributes(row) };
  });
  // Older installed helpers silently filtered some entries. Browsing remains
  // available but recursive archives require a confirmed complete listing.
  return { cwd: path, entries, ...(reply.incomplete === false ? {} : { incomplete: true }) };
}
