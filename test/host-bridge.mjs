import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { installer } from '../src/host-bridge.mjs';

// All privileged calls are replaced with recording stubs inside an isolated
// Python process. No account, sudo policy or Proxmox process is modified.
const fixture = String.raw`
import os, sys, json, types, io, base64
from contextlib import redirect_stdout
ns = {"__name__":"test_installer"}
exec(sys.stdin.read(),ns)
users = {"operator":1100,"owner":1101,"root":0}
def opts(**kwargs):
    return types.SimpleNamespace(**dict(dict(users="operator,owner", owners="owner", write="110", read_only="103", python_read_only="107",service_ids="",remove=False),**kwargs))
data,source,rules = ns["render"](opts(),users)
def reject(f):
    try: f()
    except SystemExit as e:
        assert e.code
        return
    raise AssertionError("operation should have been refused")
class Executed(Exception): pass
class Recorded:
    environ = {}
    getuid = staticmethod(lambda: 0)
    geteuid = staticmethod(lambda: 0)
    chdir = staticmethod(lambda p: None)
    umask = staticmethod(lambda m: None)
    X_OK = os.X_OK
    access = staticmethod(lambda p,m: True)
    @staticmethod
    def execve(exe,args,env):
        assert exe == args[0] and exe.startswith("/")
        assert set(env)=={"PATH","LC_ALL","HOME","USER","LOGNAME"}
        raise Executed(args)
def run(cmd,user="operator",uid=None,payload=b""):
    Recorded.environ=dict(SUDO_USER=user,SUDO_UID=str(uid if uid!=None else users.get(user)),PATH="/user-bin")
    sys.argv = ["atlas-host"]+cmd
    sys.stdin = io.TextIOWrapper(io.BytesIO(payload))
    with redirect_stdout(io.StringIO()) as out:
        try:
            exec(source.replace("import os, sys, json, base64","import sys, json, base64"),dict(os=Recorded))
        except Executed as e: return e.args[0]
        except SystemExit as e:
            if e.code!=0: raise
            return json.loads(out.getvalue())
    raise AssertionError("missing result")
`;

function probe(assertions) {
  const r = spawnSync('/usr/bin/python3', ['-ISB', '-c', fixture + assertions], {
    input: installer,
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr?.slice(-450));
}

test('host bridge generates exact command and account allowlists with separate owner grants', () => {
  probe(String.raw`
for keys in (dict(users=""),dict(users="root"),dict(users="operator",owners="owner"),dict(users="nobody"),
             dict(users="operator,operator"),dict(users="operator\nroot"),dict(write="101,103"),
             dict(write="9999999999"),dict(read_only="001"),dict(python_read_only="107;"),dict(owners="root")):
    reject(lambda:ns["render"](opts(**keys),users))
reject(lambda:ns["render"](opts(),dict(users,duplicate=1100)))
for args in data["commands"]:
    assert "operator,owner ALL=(root) NOPASSWD: NOSETENV: /usr/local/libexec/atlas-host "+" ".join(args)+"\n" in rules
for args in data["adminCommands"]:
    assert "\nowner ALL=(root) NOPASSWD: NOSETENV: /usr/local/libexec/atlas-host "+" ".join(args)+"\n" in rules
assert not any(k in rules for k in ("*","NOPASSWD: ALL","/bin/sh","/usr/sbin/pct","/usr/bin/python3"))
assert run(["check"])==dict(owner=False,shells=False,logins=False,ports=False,ok=True,write=[110],readOnly=[103],pythonReadOnly=[107])
assert run(["check"],"owner")["shells"]
assert ["shell","110"] in data["adminCommands"]
assert ["shell","103"] not in data["adminCommands"]
for cid in ("110","103","107"):
    assert ["ports",cid] in data["adminCommands"]
    assert run(["ports",cid],"owner")==["/usr/bin/timeout","-k","1s","5s","/usr/bin/nice","-n","15","/usr/bin/lxc-attach","-n",cid,"--clear-env","--","/usr/bin/ss","-H","-lntup"]
    reject(lambda:run(["ports",cid]))
    assert ["login",cid] in data["adminCommands"]
    assert run(["login",cid],"owner")==["/usr/bin/lxc-attach","-n",cid,"--clear-env","--","/usr/bin/script","-qec","/bin/login","/dev/null"]
    reject(lambda:run(["login",cid]))
reject(lambda:run(["login","901"],"owner"))
reject(lambda:run(["ports","901"],"owner"))
reject(lambda:run(["ports","110","-a"],"owner"))
`);
});

test('host bridge reserves service machines for owners in both sudoers and the helper', () => {
  probe(String.raw`
for invalid in ("0110","110,110","110,"," 110","110.1","110\n"):
    reject(lambda:ns["render"](opts(service_ids=invalid),users))
data,source,rules = ns["render"](opts(write="110,111",service_ids="103,110,107,600"),users)
assert run(["check"])==dict(owner=False,shells=False,logins=False,ports=False,ok=True,write=[111],readOnly=[],pythonReadOnly=[])
assert run(["check"],"owner")==dict(owner=True,shells=True,logins=True,ports=True,ok=True,write=[110,111],readOnly=[103],pythonReadOnly=[107])
for args in data["adminCommands"]:
    reject(lambda:run(args))
    assert "\nowner ALL=(root) NOPASSWD: NOSETENV: /usr/local/libexec/atlas-host "+" ".join(args)+"\n" in rules
for args in data["commands"]:
    assert len(args)==1 or args[1]=="111"
assert run(["files","111"])[2]=="111"
assert run(["files","110"],"owner")[2]=="110"
assert run(["files-ro","103"],"owner")[-1]=="-R"
assert "107" in run(["read","107"],"owner")
assert run(["services","103"],"owner")
reject(lambda:run(["files","600"],"owner"))
reject(lambda:run(["files","103"],"owner"))
`);
});

test('host bridge denies unknown IDs, role confusion, extra arguments and changed Linux identities', () => {
  probe(String.raw`
for args in ([],["check","110"],["files","103"],["files-ro","107"],["read","103"],["services","101"],
             ["files","0110"],["files-ro","110","-x"],["read","107","/"],["unknown"],["errors","110;"],
             ["errors","110 "],["files 110"],*data["adminCommands"]):
    reject(lambda:run(args))
reject(lambda:run(["check"],"missing"))
reject(lambda:run(["check"],"operator",1101))
reject(lambda:run(["check"],"owner",0))
reject(lambda:run(["host-files"],"owner",1100))
Recorded.getuid = lambda:1101
reject(lambda:run(["host-files"],"owner"))
`);
});

test('sudo bridge runs only fixed payloads and enforces read-only restrictions inside the container', () => {
  probe(String.raw`
assert run(["files","110"])==["/usr/sbin/pct","exec","110","--","/usr/lib/openssh/sftp-server","-d","/"]
for cid in ["103","110"]:
    assert run(["files-ro",cid])[-1]=="-R"
assert "restricted=1" in run(["scan","103"])[-1]
assert "restricted=1" in run(["scan-watch","107"])[-1]
assert "restricted=1" not in run(["scan-watch","110"])[-1]
assert "/usr/bin/lxc-attach" in run(["scan-watch","103"])
assert "/usr/bin/systemctl" in run(["services","103"])
assert "/usr/bin/journalctl" in run(["errors","110"])
assert "/usr/sbin/lvs" in run(["lvs"])
for args in [["read","107"],["updates","103"]]:
    cmd=run(args)
    assert cmd[cmd.index("/usr/sbin/pct")+1:][:4]==["exec",args[1],"--","/usr/bin/python3"]
    compile(cmd[-1],"fixed guest probe","exec")
assert run(["host-files"],"owner")==["/usr/lib/openssh/sftp-server","-d","/"]
assert "/usr/sbin/pct" not in run(["host-scan"],"owner")
assert "/usr/bin/lxc-attach" not in run(["host-scan-watch"],"owner")
for bad in (b"",b"abc\n",b"e30=\n",b"a"*33000+b"\n"):
    reject(lambda:run(["volume"],"owner",payload=bad))
payload=base64.b64encode(json.dumps(dict(path="/var/lib/vz",change=None,expectedMount="/")).encode())
cmd=run(["volume"],"owner",payload=payload+b"\n")
assert cmd[:4]==["/usr/bin/python3","-I","-B","-c"] and cmd[-1]==payload.decode()
compile(cmd[-2],"fixed volume probe","exec")
`);
});

test('installer validates before replacing policy, rolls back a failed validation and removes only managed files', () => {
  probe(String.raw`
import tempfile,pathlib
with tempfile.TemporaryDirectory() as tmp:
    tool=pathlib.Path(tmp)/"libexec"/"atlas-host"
    policy=pathlib.Path(tmp)/"sudoers.d"/"atlas-host"
    policy.parent.mkdir()
    ns.update(tool=tool,rules=policy,safe_directory=lambda path:None)
    ns["os"].geteuid=lambda:0
    ns["os"].access=lambda path,flags:True
    ns["subprocess"].run=lambda *a,**kw:None
    ns["install"](opts(),source,rules)
    assert tool.read_text()==source and policy.read_text()==rules
    assert tool.stat().st_mode&0o777==0o755 and policy.stat().st_mode&0o777==0o440
    # Simulate root ownership in this private temporary directory.
    original=ns["previous"]
    class Simulated:
        def __init__(self,path): self.path=path
        def lstat(self):
            i=self.path.lstat()
            return types.SimpleNamespace(st_mode=i.st_mode,st_nlink=i.st_nlink,st_uid=0)
        def read_text(self): return self.path.read_text()
    ns["previous"]=lambda path:original(Simulated(path))
    def reject_candidate(path):
        if str(path)!="/etc/sudoers" and "candidate" in path.read_text(): sys.exit("invalid")
    ns["visudo"]=reject_candidate
    reject(lambda:ns["install"](opts(),source+"\n",rules+"candidate"))
    assert tool.read_text()==source and policy.read_text()==rules
    policy.chmod(0o600)
    policy.write_text("# unrelated policy\n")
    reject(lambda:ns["install"](opts(remove=True),None,None))
    assert tool.read_text()==source
    policy.write_text(rules)
    ns["install"](opts(remove=True),None,None)
    assert not tool.exists() and not policy.exists()
`);
});
