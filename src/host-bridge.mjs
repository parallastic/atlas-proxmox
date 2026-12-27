// Compile the same reviewed programs used over root SSH into a stand-alone
// installer. The Proxmox node needs only Python 3 and sudo, never Node.js.
import { pathToFileURL } from 'node:url';
import { readerProgram } from './lxc-read-only.mjs';
import { program } from './space.mjs';
import { packageProbe } from './updates.mjs';
import { volumeProgram } from './operations.mjs';

const marker = '# Managed by Atlas host installer';
const forced = program.replace(
  'IFS= read -r restricted || exit 11',
  'IFS= read -r restricted || exit 11\nrestricted=1',
);
if (forced === program) throw Error('Check the restricted scan flag before generating the installer.');

const helper = String.raw`#!/usr/bin/python3 -ISB
${marker}
import os, sys, json, base64
policy = __HOST_POLICY__
def deny():
    sys.exit("Atlas host operation not permitted.")

user = os.environ.get("SUDO_USER")
if os.getuid() != 0 or os.geteuid() != 0 or user not in policy["users"] or os.environ.get("SUDO_UID") != str(policy["users"][user]):
    deny()
owner = user in policy["owners"]
args = sys.argv[1:]
if args not in policy["commands"] and not (owner and args in policy["adminCommands"]):
    deny()
os.chdir("/")
os.umask(0o077)
environment = {"PATH":"/usr/sbin:/usr/bin:/sbin:/bin","LC_ALL":"C","HOME":"/root","USER":"root","LOGNAME":"root"}
def run(cmd):
    os.execve(cmd[0],cmd,environment)
def limited(seconds):
    return ["/usr/bin/timeout","-k","1s",str(seconds)+"s"]
def low(seconds):
    return limited(seconds)+["/usr/bin/nice","-n","15"]

op = args[0]
if op == "check":
    def visible(key):
        return [cid for cid in policy[key] if owner or cid not in policy["serviceIds"]]
    print(json.dumps(dict(ok=True,owner=owner,shells=owner,logins=owner,ports=owner,write=visible("write"),readOnly=visible("readOnly"),pythonReadOnly=visible("pythonReadOnly"))))
    sys.exit(0)
if op == "lvs":
    run(limited(5)+["/usr/sbin/lvs","--reportformat","json","--units","b","--nosuffix","-o",
                    "vg_name,lv_name,lv_size,lv_attr,pool_lv,data_percent,origin"])
sftp = ["/usr/lib/openssh/sftp-server","-d","/"]
if op == "host-files":
    run(sftp)
if op == "volume":
    data = sys.stdin.buffer.readline(32769)
    if len(data)>32768 or not data.endswith(b"\n"):
        deny()
    try:
        payload = data[:-1].decode("ascii")
        probe = json.loads(base64.b64decode(payload,validate=True))
        if set(probe) != {"path","change","expectedMount"} or type(probe["path"]) is not str:
            deny()
    except Exception:
        deny()
    run(["/usr/bin/python3","-I","-B","-c",${JSON.stringify(volumeProgram)},payload])

cid = args[1] if len(args)==2 else None
if op == "shell" and owner and cid in [str(v) for v in policy["write"]]:
    environment["TERM"]="xterm-256color"
    run(["/usr/sbin/pct","enter",cid])
pct = ["/usr/sbin/pct","exec",cid,"--"]
attach = ["/usr/bin/lxc-attach","-n",cid,"--clear-env","--"]
if op in ("files","files-ro"):
    run(pct + sftp + (["-R"] if op == "files-ro" else []))
if op == "read":
    run(limited(15)+pct+["/usr/bin/python3","-I","-S","-c",${JSON.stringify(readerProgram)}])
if op == "login" and owner:
    run(attach+["/usr/bin/script","-qec","/bin/login","/dev/null"])
if op == "services":
    run(low(5)+attach+["/usr/bin/systemctl","list-units","--state=running","--type=service","--no-pager","-o","json"])
if op == "ports" and owner:
    run(low(5)+attach+["/usr/bin/ss","-H","-lntup"])
if op == "errors":
    run(low(5)+pct+["/usr/bin/journalctl","-p","warning","-n","120","--no-pager","-o","json",
                   "--output-fields=PRIORITY,_SYSTEMD_UNIT,SYSLOG_IDENTIFIER,_COMM,MESSAGE"])
if op == "updates":
    run(low(10)+pct+["/usr/bin/python3","-I","-B","-c",${JSON.stringify(packageProbe)}])
if op in ("scan","scan-watch","host-scan","host-scan-watch"):
    watch = op.endswith("-watch")
    cmd = low(30 if watch else 16)+["/usr/bin/ionice","-t","-c","2","-n","7"]
    if cid:
        cmd += (attach if watch and os.access(attach[0],os.X_OK) else pct) + limited(27 if watch else 13)
    scan = ${JSON.stringify(program)}
    if cid and int(cid) not in policy["write"]:
        scan = ${JSON.stringify(forced)}
    run(cmd+["/bin/sh","-c",scan])
deny()
`;

export const installer = String.raw`#!/usr/bin/python3 -ISB
# Review before running in a trusted root shell. Defaults to a preview.
# --apply replaces all prior Atlas assignments for this node.
# --owners allows unrestricted root SFTP and is equivalent to host root!
import argparse, os, re, stat, json, sys, subprocess, tempfile, pathlib, fcntl
Path = pathlib.Path
tool = Path("/usr/local/libexec/atlas-host")
rules = Path("/etc/sudoers.d/atlas-host")
marker = "${marker}"
source = ${JSON.stringify(helper)}
def require(test,message):
    if not test: sys.exit(message)
def csv(text,pattern):
    vals = text.split(",") if text else []
    require(len(vals)==len(set(vals)) and all(re.fullmatch(pattern,v) for v in vals), "Invalid or duplicate entries.")
    return vals

def render(opts,local):
    pattern = r"[a-z_][a-z0-9_-]{0,31}"
    names = csv(opts.users,pattern)
    owners = csv(opts.owners,pattern)
    require(names and set(owners)<=set(names), "List all accounts in --users. Owners must also be users.")
    require(all(n in local and local[n]>0 and n!="root" for n in names), "Use existing local non-root Linux accounts.")
    uids = {n:local[n] for n in names}
    require(all(list(local.values()).count(v)==1 for v in uids.values()), "Use unique local user IDs.")
    def ids(value):
        return [int(v) for v in csv(value,r"[1-9][0-9]{2,8}")]
    write,ro,reader = ids(opts.write),ids(opts.read_only),ids(opts.python_read_only)
    service_ids = ids(opts.service_ids)
    all_ids = write+ro+reader
    require(len(all_ids)==len(set(all_ids)), "Each container must occur in only one access list.")
    # Render the same exact argument vectors into the program and sudoers.
    commands = [["check"],["lvs"]]
    admin = [["host-files"],["host-scan"],["host-scan-watch"],["volume"]]
    for cid in all_ids:
        ops = ["services","errors","updates","scan","scan-watch"]
        ops += ["read"] if cid in reader else ["files-ro"]
        if cid in write: ops.append("files")
        # Apply the service boundary in both sudoers and the helper itself.
        allowed = admin if cid in service_ids else commands
        allowed.extend([op,str(cid)] for op in ops)
    admin.extend(["shell",str(cid)] for cid in write)
    admin.extend(["login",str(cid)] for cid in all_ids)
    admin.extend(["ports",str(cid)] for cid in all_ids)
    data = dict(users=uids,owners=owners,write=write,readOnly=ro,pythonReadOnly=reader,
                commands=commands,adminCommands=admin,serviceIds=service_ids)
    code = source.replace("__HOST_POLICY__",json.dumps(data))
    compile(code,str(tool),"exec")
    lines = [marker]
    for members,ops in ((names,commands),(owners,admin)):
        if members:
            # Bound line lengths regardless of the number of containers.
            for cmd in ops:
                lines.append(",".join(members)+" ALL=(root) NOPASSWD: NOSETENV: "+str(tool)+" "+" ".join(cmd))
    return data,code,"\n".join(lines)+"\n"

def safe_directory(folder):
    for path in reversed((folder,*folder.parents)):
        info = path.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid==0 and not (info.st_mode & 0o022),
                "Requires a root-owned directory without shared write permissions: "+str(path))
def previous(path):
    try: info = path.lstat()
    except FileNotFoundError: return None
    require(stat.S_ISREG(info.st_mode) and info.st_nlink==1 and info.st_uid==0 and not info.st_mode & 0o022,
            "Refusing to replace an unsafe existing file: "+str(path))
    text = path.read_text()
    require(marker in text.splitlines()[:2], "Existing file is not managed by Atlas: "+str(path))
    return text

def visudo(path):
    subprocess.run(["/usr/sbin/visudo","-c","-f",str(path)],check=True,stdout=subprocess.DEVNULL)
def put(path,text):
    if text is None:
        path.unlink(missing_ok=True)
        return
    with tempfile.NamedTemporaryFile(mode="w",prefix=".atlas.",dir=path.parent,delete=False) as output:
        tmp = Path(output.name)
        try:
            output.write(text)
            output.flush()
            os.fchmod(output.fileno(),0o755 if path==tool else 0o440)
            os.fsync(output.fileno())
            if path==rules: visudo(tmp)
            os.replace(tmp,path)
        finally:
            tmp.unlink(missing_ok=True)

def install(opts,code,policy):
    require(os.geteuid()==0,"Use the root shell on the target Proxmox node.")
    for path in ["/usr/sbin/pct","/usr/bin/sudo","/usr/sbin/visudo"]:
        require(os.access(path, os.X_OK),"Missing "+path)
    safe_directory(rules.parent)
    safe_directory(tool.parent.parent)
    tool.parent.mkdir(mode=0o755,exist_ok=True)
    safe_directory(tool.parent)
    lock = os.open(rules.parent,os.O_RDONLY|os.O_DIRECTORY)
    try:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        oldtool,oldrules = previous(tool),previous(rules)
        visudo("/etc/sudoers")
        try:
            if oldrules is not None: put(rules,None)
            put(tool,code)
            put(rules,policy)
            visudo("/etc/sudoers")
            if not opts.remove:
                for name in opts.users.split(","):
                    subprocess.run(["/usr/bin/sudo","-n","-l","-U",name,str(tool),"check"],
                                   check=True,stdout=subprocess.DEVNULL)
        except BaseException:
            put(rules,None)
            put(tool,oldtool)
            put(rules,oldrules)
            raise
    finally:
        os.close(lock)
    print("Atlas helper removed." if opts.remove else "Atlas helper and sudo policy installed.")

def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description="Preview or replace the local Atlas sudo policy.",allow_abbrev=False)
    parser.add_argument("--users",default="",help="Comma-separated local Linux login names")
    parser.add_argument("--owners",default="",help="FULL ROOT access through host SFTP, scans and volume changes")
    parser.add_argument("--write",default="",help="Comma-separated writable LXC IDs")
    parser.add_argument("--read-only",default="",help="Comma-separated read-only LXC IDs")
    parser.add_argument("--python-read-only",default="",help="Restricted Python reader LXC IDs")
    parser.add_argument("--service-ids",default="",help="Atlas machine IDs to reserve for owners even if mapped. Match ATLAS_SERVICE_IDS.")
    parser.add_argument("--remove",action="store_true")
    parser.add_argument("--apply",action="store_true",help="Replace the previous rules on this node")
    opts = parser.parse_args()
    if opts.remove:
        require(not any([opts.users,opts.owners,opts.write,opts.read_only,opts.python_read_only,opts.service_ids]),"Use --remove by itself or with --apply.")
        print("Remove Atlas helper and access rules on this node.")
        code,policy = None,None
    else:
        local = {p[0]:int(p[2]) for p in (row.split(":") for row in Path("/etc/passwd").read_text().splitlines()) if len(p)==7}
        data,code,policy = render(opts,local)
        for key in ["users","owners","write","readOnly","pythonReadOnly","serviceIds"]:
            print(key,json.dumps(data[key]))
        if not data["serviceIds"] and set(data["users"])-set(data["owners"]):
            print("WARNING: Specify --service-ids for every machine running Atlas. Otherwise all mapped LXCs are delegated.")
        print("These Unix accounts can use the listed commands directly outside Atlas. Writable access grants container root.")
        if data["owners"]: print("WARNING: Owners receive full host root access via SFTP and root shells for writable containers.")
    if opts.apply: install(opts,code,policy)
    else: print("Preview only. Add --apply to replace this node's Atlas rules.")

if __name__ == "__main__": main()
`;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.stdout.write(installer);
