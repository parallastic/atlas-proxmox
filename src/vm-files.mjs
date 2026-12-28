import { isOwner } from './authority.mjs';
import { fileAttributes } from './file-attributes.mjs';
// These are fixed guest programs. Only JSON is sent over stdin. Neither a path
// nor file contents can change the executable or any command argument.
import { setTimeout as sleep } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';

const maxFile = 1024 * 1024;
const maxEdit = 32 * 1024;
const chunkSize = 24 * 1024;

const linux = String.raw`
import os, sys, stat, json, base64, hashlib, fcntl, re, errno
req = json.load(sys.stdin)
op, path = req['op'], req['path']
limit = 1048576
def done(**result):
    print(json.dumps(result, ensure_ascii=True, separators=(',',':')))
    sys.exit(0)
def fail(code):
    done(error=code)
def digest(data):
    return hashlib.sha256(data).hexdigest()

# Filter non-local or special mounts before touching a path component.
blocked = {'/dev','/sys','/proc'}
local = 'ext2 ext3 ext4 xfs btrfs zfs tmpfs overlay f2fs vfat exfat ntfs ntfs3 squashfs erofs ramfs rootfs bcachefs jfs reiserfs ubifs ecryptfs iso9660 udf'.split()
mountpoints = set()
scanning = op == 'list' and req.get('forDelete') is True
dirflags = os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW
with open('/proc/self/mountinfo', encoding='utf8', errors='replace') as mounts:
    for line in mounts:
        before, after = line.split(' - ', 1)
        kind = after.split()[0]
        mount = re.sub(r'\\([0-7]{3})',lambda m: chr(int(m.group(1),8)),before.split()[4])
        mountpoints.add(mount)
        if kind not in local: blocked.add(mount)

def parent(p):
    if any(p == mount or p.startswith(mount.rstrip('/') + '/') for mount in blocked):
        fail('path')
    parts = p.split('/')[1:]
    fd = os.open('/',dirflags)
    for part in parts[:-1]:
        old, fd = fd, os.open(part,dirflags,dir_fd=fd)
        os.close(old)
    return fd, parts[-1] or '.'

def kind(st):
    if stat.S_ISDIR(st.st_mode): return 'dir'
    if stat.S_ISREG(st.st_mode) and st.st_nlink == 1: return 'file'
    return 'other'

def check_delete(st):
    if kind(st) == 'other' or not st.st_mode & 0o222 or st.st_mode & 0o7000: fail('path')

def recheck(src, st):
    # Reopen the parent without following links and compare the pinned item.
    again, leaf = parent(path)
    if not os.path.samestat(os.fstat(src),os.fstat(again)): fail('changed')
    end = os.stat(leaf,dir_fd=again,follow_symlinks=False)
    if kind(end) != kind(st) or not os.path.samestat(st,end) or end.st_ctime_ns != st.st_ctime_ns: fail('changed')
    return end

def open_file(fd, name, edit):
    st = os.stat(name,dir_fd=fd,follow_symlinks=False)
    if kind(st) != 'file': fail('path')
    if op == 'delete': check_delete(st)
    mode = os.O_RDWR if edit else os.O_RDONLY
    fp = os.open(name, mode | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    current = os.fstat(fp)
    if kind(current) != 'file' or not os.path.samestat(st,current): fail('path')
    if edit:
        fcntl.flock(fp,fcntl.LOCK_EX | fcntl.LOCK_NB)
        if current.st_mode & 0o7000: fail('path')
    return os.fdopen(fp,'r+b' if edit else 'rb'), current

def read_file(fd, name, edit=False):
    f, current = open_file(fd,name,edit)
    if current.st_size > limit: fail('large')
    if edit and current.st_size > 32768: fail('edit')
    data = f.read(limit+1)
    if len(data) > limit: fail('large')
    after = os.fstat(f.fileno())
    if len(data) != current.st_size or current.st_mtime_ns != after.st_mtime_ns: fail('changed')
    return f, data

def identity(st):
    return '%s:%s' % (st.st_dev,st.st_ino)

def create_file(fd, name, data):
    # Server-generated staging names never come from a browser. Revalidate
    # the regular file, owner and inode on every guest-exec invocation.
    temp = '.atlas-' + req['token'] + '.part'
    previous = req.get('identity')
    discard = op == 'discard'
    if not discard:
        try: os.stat(name,dir_fd=fd,follow_symlinks=False)
        except FileNotFoundError: pass
        else: fail('exists')
    flags = os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK
    if not previous:
        if discard: fail('path')
        flags |= os.O_CREAT | os.O_EXCL
    else:
        st = os.stat(temp,dir_fd=fd,follow_symlinks=False)
        if kind(st) != 'file' or identity(st) != previous: fail('changed')
    with os.fdopen(os.open(temp,flags,0o600,dir_fd=fd),'r+b') as f:
        fp = f.fileno()
        st = os.fstat(fp)
        if kind(st) != 'file' or st.st_uid != os.geteuid() or st.st_mode & 0o7177: fail('changed')
        if previous and identity(st) != previous: fail('changed')
        fcntl.flock(fp,fcntl.LOCK_EX | fcntl.LOCK_NB)
        keep = False
        try:
            if discard: return
            offset = req.get('offset',0)
            total = req.get('total',len(data))
            if st.st_size != offset or offset+len(data) > total or total > limit: fail('changed')
            f.seek(offset)
            f.write(data)
            f.flush()
            if offset+len(data) < total:
                keep = True
                done(ok=True,identity=identity(st))
            os.fsync(fp)
            f.seek(0)
            expected = req['digest'] if op == 'write' else digest(data)
            if digest(f.read(limit+1)) != expected: fail('changed')
            end = os.stat(temp,dir_fd=fd,follow_symlinks=False)
            if kind(end) != 'file' or not os.path.samestat(st,end): fail('changed')
            # link fails atomically if another process created the destination.
            os.link(temp,name,src_dir_fd=fd,dst_dir_fd=fd,follow_symlinks=False)
        finally:
            if not keep and os.path.samestat(st,os.stat(temp,dir_fd=fd,follow_symlinks=False)):
                os.unlink(temp,dir_fd=fd)

try:
    # Include bind mounts, which can have the same device as their parent.
    if (scanning or op == 'delete') and (path == '/' or path in mountpoints): fail('path')
    src, name = parent(path)
    if op == 'list':
        folder = os.open(name,dirflags,dir_fd=src)
        if scanning: check_delete(os.fstat(folder))
        entries = []
        with os.scandir(folder) as it:
            for item in it:
                if len(entries) >= 4096: fail('many')
                child = path.rstrip('/') + '/' + item.name
                try:
                    if child in blocked or (scanning and child in mountpoints): raise PermissionError()
                    st = item.stat(follow_symlinks=False)
                    if scanning: check_delete(st)
                    entries.append(dict(name=item.name,type=kind(st),size=st.st_size,mtime=int(st.st_mtime),
                                        mode=st.st_mode,uid=st.st_uid,gid=st.st_gid))
                except OSError:
                    if scanning: fail('path')
                    entries.append(dict(name=item.name,type='other',size=0,mtime=0))
        done(entries=entries)
    if op == 'read':
        f, data = read_file(src,name)
        done(data=base64.b64encode(data).decode('ascii'))
    if op == 'delete':
        if req.get('confirm') is not True: fail('path')
        if req.get('kind') == 'dir':
            folder = os.open(name,dirflags,dir_fd=src)
            st = os.fstat(folder)
            check_delete(st)
            recheck(src,st)
            # The kernel refuses this operation if anything is left or has arrived.
            try: os.rmdir(name,dir_fd=src)
            except OSError as e:
                if e.errno in (errno.ENOTEMPTY, errno.EEXIST): fail('nonempty')
                raise
            done(ok=True)
        f, st = open_file(src,name,True)
        with f:
            check_delete(st)
            end = recheck(src,st)
            expected = req.get('expected')
            if expected and (end.st_size != expected['size'] or int(end.st_mtime) != expected['mtime']): fail('changed')
            os.unlink(name,dir_fd=src)
            if os.fstat(f.fileno()).st_nlink: fail('changed')
        done(ok=True)
    if op == 'discard':
        create_file(src,name,b'')
        done(ok=True)
    if op == 'write':
        data = base64.b64decode(req['data'],altchars=b'-_',validate=True)
        if len(data) > 32768: fail('edit')
        if req['revision'] is None:
            create_file(src,name,data)
            done(ok=True)
        else:
            f, old = read_file(src,name,True)
            if digest(old) != req['revision']: fail('changed')
            with f:
                try:
                    f.seek(0)
                    f.write(data)
                    f.truncate()
                    f.seek(0)
                    if f.read(32769) != data: raise OSError()
                except OSError:
                    f.seek(0)
                    f.write(old)
                    f.truncate()
                    raise
        done(ok=True)
    if op == 'mkdir':
        os.mkdir(name,0o700,dir_fd=src)
        done(ok=True)
    dst, new = parent(req['destination'])
    if op == 'copy':
        f, data = read_file(src,name)
        create_file(dst,new,data)
        done(ok=True)
    if op != 'move': fail('path')
    st = os.stat(name,dir_fd=src,follow_symlinks=False)
    if kind(st) == 'file':
        os.link(name,new,src_dir_fd=src,dst_dir_fd=dst,follow_symlinks=False)
        if not os.path.samestat(st,os.stat(name,dir_fd=src,follow_symlinks=False)): fail('changed')
        os.unlink(name,dir_fd=src)
    elif kind(st) == 'dir':
        # Reserve an empty destination to avoid replacing an existing folder.
        os.mkdir(new,0o700,dir_fd=dst)
        try:
            os.rename(name,new,src_dir_fd=src,dst_dir_fd=dst)
        except OSError:
            os.rmdir(new,dir_fd=dst)
            raise
    else: fail('path')
    done(ok=True)
except FileExistsError: fail('exists')
except FileNotFoundError: fail('missing')
except BlockingIOError: fail('changed')
except (NotADirectoryError, IsADirectoryError): fail('path')
except OSError: fail('io')
`;

const windows = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
function Finish($result) {
  [Console]::WriteLine((ConvertTo-Json -InputObject $result -Depth 5 -Compress))
  exit 0
}
function Fail($reason) { Finish @{error=$reason} }
function CheckFileLink([string]$p) {
  $item = Get-Item -LiteralPath $p -Force
  if (($r.forDelete -or $r.op -eq 'delete') -and !$item.PSObject.Properties['LinkType']) { Fail 'path' }
  if ($item.LinkType -eq 'HardLink') { Fail 'path' }
}
function LocalPath([string]$value, [bool]$creating) {
  $parts = $value.Substring(1).Split('/')
  $drive = [System.IO.DriveInfo]::new($parts[0] + '\')
  if ($drive.DriveType -ne 'Fixed' -or !$drive.IsReady) { Fail 'path' }
  $p = $drive.RootDirectory.FullName
  for ($i=1; $i -lt $parts.Length; $i++) {
    $p = [IO.Path]::Combine($p, $parts[$i])
    if ($creating -and $i -eq $parts.Length-1) {
      if ([IO.Directory]::Exists($p) -or [IO.File]::Exists($p)) { Fail 'exists' }
    } else {
      $attrs = [IO.File]::GetAttributes($p)
      if (($attrs -band [IO.FileAttributes]::ReparsePoint) -or ($attrs -band [IO.FileAttributes]::Device)) { Fail 'path' }
      if (($r.forDelete -or $r.op -eq 'delete') -and $i -eq $parts.Length-1 -and
          ($attrs -band [IO.FileAttributes]'ReadOnly, System')) { Fail 'path' }
      if (!($attrs -band [IO.FileAttributes]::Directory)) { CheckFileLink $p }
    }
  }
  return $p
}
function Bytes($stream, [bool]$edit=$false) {
  if ($stream.Length -gt 1048576) { Fail 'large' }
  if ($edit -and $stream.Length -gt 32768) { Fail 'edit' }
  $buf = [byte[]]::new([int]$stream.Length)
  $at = 0
  while ($at -lt $buf.Length) {
    $n = $stream.Read($buf,$at,$buf.Length-$at)
    if (!$n) { Fail 'changed' }
    $at += $n
  }
  return ,$buf
}
function HashBytes($data) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($sha.ComputeHash($data)).Replace('-','').ToLowerInvariant() }
  finally { $sha.Dispose() }
}
function SaveNew($virtualPath, $dest, $data) {
  $first = !$r.identity
  $discard = $r.op -eq 'discard'
  if ($discard -and $first) { Fail 'path' }
  $leaf = '.atlas-' + $r.token + '.part'
  $temp = LocalPath ($virtualPath.Substring(0,$virtualPath.LastIndexOf('/')+1) + $leaf) $first
  $mode = if ($first) { [IO.FileMode]::CreateNew } else { [IO.FileMode]::Open }
  $s = [IO.File]::Open($temp,$mode,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
  $remove = $false
  try {
    $identity = ([IO.File]::GetCreationTimeUtc($temp)).Ticks.ToString()
    if (!$first -and $identity -cne $r.identity) { Fail 'changed' }
    $remove = $true
    if ($discard) { return }
    $offset = [int]$r.offset
    $total = if ($r.op -eq 'copy') { $data.Length } else { [int]$r.total }
    if ($s.Length -ne $offset -or $offset+$data.Length -gt $total -or $total -gt 1048576) { Fail 'changed' }
    $s.Position = $offset
    $s.Write($data,0,$data.Length)
    if ($s.Length -lt $total) {
      $remove = $false
      Finish @{ok=$true;identity=$identity}
    }
    $s.Flush($true)
    $s.Position = 0
    $expected = if ($r.op -eq 'copy') { HashBytes $data } else { $r.digest }
    if ((HashBytes (Bytes $s)) -cne $expected) { Fail 'changed' }
    $s.Dispose()
    if (([IO.File]::GetCreationTimeUtc($temp)).Ticks.ToString() -cne $identity) { Fail 'changed' }
    [IO.File]::Move($temp,$dest)
    $remove = $false
  } finally {
    $s.Dispose()
    if ($remove -and ([IO.File]::GetCreationTimeUtc($temp)).Ticks.ToString() -ceq $identity) {
      [IO.File]::Delete($temp)
    }
  }
}
try {
  $r = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
  if (($r.forDelete -or $r.op -eq 'delete') -and $r.path.Length -le 3) { Fail 'path' }
  if ($r.path -eq '/') {
    $entries = @(foreach ($drive in [IO.DriveInfo]::GetDrives()) {
      if ($drive.DriveType -eq 'Fixed' -and $drive.IsReady) {
        @{name=$drive.Name.Substring(0,2);type='dir';size=0;mtime=0}
      }
    })
    Finish @{entries=$entries}
  }
  if ($r.op -eq 'discard') {
    SaveNew $r.path $null $null
    Finish @{ok=$true}
  }
  $create = $r.op -eq 'write' -and $null -eq $r.revision
  $p = LocalPath $r.path ($create -or $r.op -eq 'mkdir')
  if ($r.op -eq 'list') {
    $dir = [IO.DirectoryInfo]::new($p)
    $count = 0
    $entries = @(foreach ($item in $dir.EnumerateFileSystemInfos()) {
      if (++$count -gt 4096) { Fail 'many' }
      if ($r.forDelete) {
        if ($item.Attributes -band [IO.FileAttributes]'ReparsePoint, Device, ReadOnly, System') { Fail 'path' }
        if ($item -is [IO.FileInfo]) { CheckFileLink $item.FullName }
      }
      $kind = 'other'
      $size = 0
      if (!(($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or ($item.Attributes -band [IO.FileAttributes]::Device))) {
        if ($item -is [IO.DirectoryInfo]) { $kind='dir' }
        else { $kind='file'; $size=$item.Length }
      }
      @{name=$item.Name;type=$kind;size=$size;mtime=([DateTimeOffset]$item.LastWriteTimeUtc).ToUnixTimeSeconds()}
    })
    Finish @{entries=$entries}
  }
  if ($r.op -eq 'mkdir') {
    [void][IO.Directory]::CreateDirectory($p)
    Finish @{ok=$true}
  }
  if ($r.op -eq 'delete') {
    if ($r.confirm -isnot [bool] -or !$r.confirm) { Fail 'path' }
    if ($r.kind -eq 'dir') {
      $before = [IO.DirectoryInfo]::new($p)
      if (!$before.Exists) { Fail 'path' }
      $current = [IO.DirectoryInfo]::new((LocalPath $r.path $false))
      if (!$current.Exists -or $current.CreationTimeUtc -ne $before.CreationTimeUtc -or
          $current.LastWriteTimeUtc -ne $before.LastWriteTimeUtc) { Fail 'changed' }
      [IO.Directory]::Delete($p,$false)
      if ([IO.Directory]::Exists($p) -or [IO.File]::Exists($p)) { Fail 'changed' }
      Finish @{ok=$true}
    }
    $blocked = [IO.FileAttributes]'Directory, ReparsePoint, Device, ReadOnly, System'
    $before = [IO.FileInfo]::new($p)
    if ($before.Attributes -band $blocked) { Fail 'path' }
    $s = [IO.File]::Open($p,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]'Read, Delete')
    try {
      $current = [IO.FileInfo]::new((LocalPath $r.path $false))
      if (($current.Attributes -band $blocked) -or $current.CreationTimeUtc -ne $before.CreationTimeUtc -or
          $current.LastWriteTimeUtc -ne $before.LastWriteTimeUtc -or $current.Length -ne $before.Length -or
          $s.Length -ne $before.Length) { Fail 'changed' }
      if ($r.expected -and ($current.Length -ne $r.expected.size -or
          ([DateTimeOffset]$current.LastWriteTimeUtc).ToUnixTimeSeconds() -ne $r.expected.mtime)) { Fail 'changed' }
      [IO.File]::Delete($p)
    } finally { $s.Dispose() }
    if ([IO.File]::Exists($p)) { Fail 'changed' }
    Finish @{ok=$true}
  }
  if ($r.op -eq 'move' -or $r.op -eq 'copy') {
    $dest = LocalPath $r.destination $true
    if ($r.op -eq 'move') {
      if ([IO.Directory]::Exists($p)) { [IO.Directory]::Move($p,$dest) }
      else { [IO.File]::Move($p,$dest) }
      Finish @{ok=$true}
    }
  }
  if ($r.op -eq 'read' -or $r.op -eq 'copy') {
    $s = [IO.File]::OpenRead($p)
    try { $data = Bytes $s } finally { $s.Dispose() }
    if ($r.op -eq 'read') { Finish @{data=[Convert]::ToBase64String($data)} }
    SaveNew $r.destination $dest $data
    Finish @{ok=$true}
  } elseif ($r.op -eq 'write') {
    $data = [Convert]::FromBase64String($r.data.Replace('-','+').Replace('_','/'))
    if ($data.Length -gt 32768) { Fail 'edit' }
    if ($create) {
      SaveNew $r.path $p $data
      Finish @{ok=$true}
    }
  } else { Fail 'path' }
  $s = [IO.File]::Open($p,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
  try {
    $old = Bytes $s $true
    if ((HashBytes $old) -cne $r.revision) { Fail 'changed' }
    try {
      $s.Position=0
      $s.Write($data,0,$data.Length)
      $s.SetLength($data.Length)
      $s.Flush($true)
      $s.Position=0
      if ((HashBytes (Bytes $s)) -cne (HashBytes $data)) { throw 'changed' }
    } catch {
      $s.Position=0
      $s.Write($old,0,$old.Length)
      $s.SetLength($old.Length)
      throw
    }
  } finally { $s.Dispose() }
  Finish @{ok=$true}
} catch [IO.FileNotFoundException] { Fail 'missing' }
  catch [IO.DirectoryNotFoundException] { Fail 'missing' }
  catch [IO.IOException] {
    if (($_.Exception.HResult -band 65535) -eq 145) { Fail 'nonempty' }
    if (($_.Exception.HResult -band 65535) -in 80,183) { Fail 'exists' }
    Fail 'io'
  } catch { Fail 'io' }
`;

const commands = {
  // Keep room in the Proxmox form for a 32 KiB edit and a fully escaped path.
  linux: ['/usr/bin/python3', '-I', '-S', '-c', linux.replace(/^ *#.*\n/gm, '')],
  windows: ['powershell.exe', '-NoLogo', '-NonInteractive', '-NoProfile', '-Command', windows],
};
const errors = {
  changed: [409, 'The item changed or is busy. Refresh before retrying.'],
  nonempty: [409, 'The folder is not empty. Refresh and review its contents.'],
  protected: [400, 'Check for links, mount points, protected items or unsupported names before deleting.'],
  exists: [409, 'A file or folder already has this name.'],
  missing: [404, 'This item no longer exists. Refresh the folder.'],
  many: [413, 'This folder contains more than 4,096 items. Open a smaller folder.'],
  large: [413, 'Browse VM supports up to 1 MiB per file. Use a data disc for larger uploads.'],
  edit: [413, 'Editing an existing VM file is limited to 32 KiB. Save a new file instead.'],
  path: [400, 'Only regular files and folders on local drives are supported.'],
  io: [422, 'The VM could not complete the operation. Check the location and file permissions.'],
};
// validPath already rejects separators, controls and dot components.
const deleteName = (name) => name.trim() !== '' && !/[\x80-\x9f\u2028-\u202e\u2066-\u2069\ufffd]/u.test(name);

function validPath(path, win, allowRoot) {
  if (
    typeof path !== 'string' ||
    !path.startsWith('/') ||
    path.length > (win ? 248 : 1024) ||
    !path.isWellFormed() ||
    /[\\\x00-\x1f\x7f]/u.test(path)
  )
    return false;
  if (path === '/') return allowRoot;
  const items = path.slice(1).split('/');
  if (win) {
    if (!/^[A-Za-z]:$/.test(items.shift())) return false;
    if (!items.length) return allowRoot;
  } else if (['proc', 'sys', 'dev'].includes(items[0])) return false;
  return items.every(
    (s) =>
      s &&
      s !== '.' &&
      s !== '..' &&
      s.length <= 255 &&
      (!win ||
        (!/[<>:"|?*]|[ .]$/.test(s) &&
          !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(s))),
  );
}

function decoded(value) {
  if (typeof value !== 'string' || value.length > 4 * Math.ceil(maxFile / 3)) return null;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length <= maxFile && bytes.toString('base64') === value ? bytes : null;
}
function agentEnabled(value) {
  const options = String(value)
    .split(',')
    .filter((s) => !s.includes('=') || s.startsWith('enabled='));
  return options.length === 1 && (options[0] === '1' || options[0] === 'enabled=1');
}

const fields = {
  list: ['forDelete'],
  read: [],
  delete: ['confirm', 'kind', 'expected'],
  write: ['data', 'revision'],
  mkdir: [],
  move: ['destination'],
  copy: ['destination'],
};

export function createVmFiles({ check, Problem, pve, config, guestPath, only, isActive, hash }) {
  const busy = new Set();
  return async function handle(session, path, body) {
    const active = () => check(isActive(session), 401, 'Sign in to use File explorer.');
    active();
    check(config.vmExplorerEnabled && isOwner(session), 403, 'Direct VM file access is restricted.');
    const op = path.split('/').at(-1);
    check(path === '/api/vmfiles/' + op && Object.hasOwn(fields, op), 404, 'Unknown VM operation.');
    only(body, ['node', 'type', 'vmid', 'path', ...fields[op]]);
    const guest = guestPath(body);
    check(
      body.type === 'qemu' && !config.protectedIds.includes(+body.vmid),
      403,
      'File access is locked for this VM.',
    );
    if (op === 'list' && Object.hasOwn(body, 'forDelete')) check(body.forDelete === true);
    if (op === 'delete') {
      check(body.confirm === true, 400, 'Confirm deletion of this item.');
      if (Object.hasOwn(body, 'kind')) check(body.kind === 'dir');
      if (Object.hasOwn(body, 'expected')) {
        const { expected } = body;
        check(
          !body.kind && expected && Number.isSafeInteger(expected.size) && expected.size >= 0 &&
            Number.isSafeInteger(expected.mtime),
        );
        only(expected, ['size', 'mtime']);
      }
    }
    let bytes;
    if (op === 'write') {
      bytes = decoded(body.data);
      check(bytes, ...errors.large);
      check(body.revision === null || bytes.length <= maxEdit, ...errors.edit);
      check(body.revision === null || (typeof body.revision === 'string' && /^[a-f0-9]{64}$/.test(body.revision)));
    }
    const key = String(body.vmid);
    check(!busy.has(key), 409, 'Another file operation is in progress on this VM.');
    busy.add(key);
    try {
      // Reserve time for cleanup and for the upstream client's 15 s deadline.
      const start = Date.now();
      const cfg = await pve(guest + '/config', session);
      check(agentEnabled(cfg.agent) && !Number(cfg.template), 422, 'Enable the QEMU agent on this VM.');
      const win = /^w(?:in|xp|2k|vista)/i.test(cfg.ostype);
      const command = win ? commands.windows : commands.linux;
      const input = { op, path: body.path };
      check(validPath(body.path, win, op === 'list' && !body.forDelete), 400, 'Choose a valid local path.');
      if (op === 'delete' || body.forDelete) check(body.path.slice(1).split('/').every(deleteName), ...errors.protected);
      if (op === 'list' && body.forDelete) input.forDelete = true;
      if (op === 'delete') {
        input.confirm = true;
        if (body.kind) input.kind = body.kind;
        if (body.expected) input.expected = body.expected;
      }
      if (op === 'move' || op === 'copy') {
        check(validPath(body.destination, win, false), 400, 'Choose a valid destination.');
        const from = win ? body.path.toLowerCase() : body.path;
        const to = win ? body.destination.toLowerCase() : body.destination;
        check(
          from !== to && !to.startsWith(from + '/'),
          400,
          'Choose a different destination outside the source.',
        );
        if (win) check(from[1] === to[1], 400, 'Choose a folder on the same drive.');
        input.destination = body.destination;
      }
      const required = win ? 'PowerShell' : '/usr/bin/python3';
      const unavailable =
        'Check that the QEMU agent allows commands and ' + required + ' is available in this VM.';
      async function execute(payload) {
        const until = Math.min(Date.now() + 18000, start + (payload.op === 'discard' ? 73000 : 65000));
        function ready() {
          active();
          check(Date.now() < until, 504, 'VM file operation timed out. Refresh before retrying.');
        }
        // Escape non-ASCII JSON characters for Windows console stdin code pages.
        const stdin = JSON.stringify(payload).replace(
          /[^\x20-\x7e]/g,
          (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
        );
        const encoded = new URLSearchParams({ 'input-data': stdin });
        for (const arg of command) encoded.append('command', arg);
        check(encoded.toString().length < 64000, 413, 'File too large after encoding. Choose a smaller file.');
        ready();
        let job;
        try {
          job = await pve(guest + '/agent/exec', session, { 'input-data': stdin, command });
        } catch (error) {
          if (error.status === 502)
            throw new Problem(502, 'Operation not confirmed. Refresh before retrying. ' + unavailable);
          throw error;
        }
        const pid = job?.pid;
        check(Number.isSafeInteger(pid) && pid > 0, 502, 'The QEMU agent did not start the file operation.');
        let status;
        for (let poll = 0; ; poll++) {
          if (poll) await sleep(Math.min(100 * poll, 600));
          ready();
          status = await pve(guest + '/agent/exec-status?pid=' + pid, session);
          if (status?.exited === true || status?.exited === 1) break;
        }
        active();
        check(
          status.exitcode === 0 && !status['out-truncated'] && typeof status['out-data'] === 'string',
          502,
          unavailable,
        );
        let result;
        try {
          result = JSON.parse(status['out-data']);
        } catch {
          throw new Problem(502, 'Invalid file response from the VM.');
        }
        check(result && typeof result === 'object', 502, 'Missing VM file response.');
        if (result.error === 'path' && (body.forDelete || op === 'delete')) throw new Problem(...errors.protected);
        if (typeof result.error === 'string' && Object.hasOwn(errors, result.error))
          throw new Problem(...errors[result.error]);
        return result;
      }

      const confirm = (value) => check(value, 502, 'Change was not confirmed. Refresh before retrying.');
      if (op === 'write') {
        const revision = hash(bytes);
        const create = body.revision === null;
        const token = create ? randomBytes(16).toString('hex') : undefined;
        const step = bytes.length <= maxEdit ? maxEdit : chunkSize;
        let identity;
        try {
          // Include a request for the empty-file case. Only the server can
          // choose staging names, offsets or the private cleanup operation.
          for (let offset = 0; ; offset += step) {
            const part = bytes.subarray(offset, offset + step);
            const final = offset + part.length === bytes.length;
            const result = await execute({
              ...input,
              revision: body.revision,
              ...(create ? { token, identity, offset, total: bytes.length, digest: revision } : {}),
              // URL-safe alphabet keeps even dense binary files under the
              // Proxmox form limit. Keep padding for both guest decoders.
              data: part.toString('base64').replaceAll('+', '-').replaceAll('/', '_'),
            });
            confirm(result.ok === true);
            if (final) {
              confirm(result.identity === undefined);
              return { revision };
            }
            confirm(
              typeof result.identity === 'string' &&
                /^\d{1,20}(?::\d{1,20})?$/.test(result.identity) &&
                (!identity || result.identity === identity),
            );
            identity = result.identity;
          }
        } catch (error) {
          // Never run a cleanup command as a different or expired session.
          // An unreachable guest may retain the incomplete staging file.
          if (identity && isActive(session) && ![401, 403].includes(error.status)) {
            await execute({ op: 'discard', path: input.path, token, identity }).catch(() => {});
          }
          throw error;
        }
      }
      if (op === 'copy') input.token = randomBytes(16).toString('hex');
      const result = await execute(input);
      if (op === 'list') {
        check(Array.isArray(result.entries) && result.entries.length <= 4096, 502, 'Invalid folder listing.');
        const seen = body.forDelete ? new Set() : null;
        if (seen) check(Object.keys(result).length === 1, 502, 'Incomplete folder listing.');
        const entries = result.entries.map((row) => {
          check(
            row &&
              typeof row.name === 'string' &&
              !row.name.includes('/') &&
              ['dir', 'file', 'other'].includes(row.type) &&
              Number.isSafeInteger(row.size) &&
              row.size >= 0 &&
              Number.isSafeInteger(row.mtime),
            502,
            'Invalid directory entry.',
          );
          const child = (body.path === '/' ? '' : body.path) + '/' + row.name;
          const selectable = validPath(child, win, true) && !(win && body.path === '/' && row.type !== 'dir');
          if (seen) {
            const key = win ? row.name.toLowerCase() : row.name;
            check(selectable && row.type !== 'other' && deleteName(row.name) && !seen.has(key), ...errors.protected);
            seen.add(key);
          }
          return {
            name: row.name, type: selectable ? row.type : 'other', size: row.size, mtime: row.mtime,
            ...(!win && fileAttributes(row)),
          };
        });
        return { cwd: body.path, entries };
      }
      if (op === 'read') {
        const data = decoded(result.data);
        check(data, 502, 'Invalid VM file contents.');
        return { data: result.data, revision: hash(data) };
      }
      confirm(result.ok === true && (op !== 'delete' || Object.keys(result).length === 1));
      return { ok: true };
    } finally {
      busy.delete(key);
    }
  };
}
