# usage: OPENROUTER_API_KEY=... check.py items.json OUTDIR WORKERS : a second model reads every proof that held
import json,os,re,sys,io,tarfile,subprocess,concurrent.futures as cf
os.environ.setdefault("X","1")
from lib import call,parse,ASTRA
P="""A reviewer made a claim about a pull request. A helper then wrote a script that is meant to show the problem by running the project's code. The script was run in fresh containers: it reported the problem on the pull request's code, and not on the code before it. You decide whether the script really shows what the claim says, and how serious the problem is.

"shows": true only if all of this holds:
- The script runs the project's own code for the thing the claim is about. Stand-ins for outside services, clocks or models are fine if they behave as the real ones do or plausibly could.
- What it observed is the problem in the claim: its main point, or one of its main situations. It isn't another problem, a side remark, or a broken setup.
- What the script calls right comes from the project's documentation, types, tests, earlier behaviour, or what any user would plainly expect. It isn't a requirement the script made up.
"harm": what goes wrong when it happens: "data_loss" (data lost or damaged), "security" (access, secrets or a protection that fails), "crash" (an error or hang that stops the user's work), "wrong_result" (a wrong answer, state or output that someone would rely on), or "none" (only a message, a log, a style, or a speed nobody would notice).
"realistic": true if ordinary use, or a realistic attacker, would reach it. False if it needs input or a setup that practically nobody has, or a sequence that wouldn't happen.
Judge "harm" and "realistic" from the code and the claim, not from how sure anyone sounds.
Return only JSON: {"shows":true|false,"why":"one to three sentences","harm":"data_loss|security|crash|wrong_result|none","realistic":true|false,"why_serious":"one or two sentences"}

THE CLAIM:
%s

THE HELPER'S ACCOUNT:
%s

THE SCRIPT AND ITS FILES:
%s

OUTPUT ON THE PULL REQUEST:
%s

OUTPUT ON THE CODE BEFORE IT:
%s

THE PULL REQUEST'S CHANGES TO THE FILES CONCERNED (may be shortened):
%s
"""
def git(c,*a): return subprocess.run(["git","-C",f"cases/{c}/repo",*a],capture_output=True,text=True,errors="replace").stdout
def files(p,n=16000):
    out=""
    for m in tarfile.open(p):
        if m.isfile() and m.size<200000:
            t=tarfile.open(p).extractfile(m.name).read().decode(errors="replace"); out+=f"--- {m.name}\n{t[:9000]}\n"
    return out[:n]
def one(it):
    d=f"{sys.argv[2]}/{it['id']}"; r=json.load(open(d+"/result.json"))
    if r["answer"]!="shown": return it["id"],None
    if os.path.exists(d+"/check.json"): return it["id"],json.load(open(d+"/check.json"))
    ref="fixed" if it["tree"]=="fixed" else "pr"; ps=[x["path"].lstrip("./") for x in it["reports"] if x.get("path")]; allf=git(it["case"],"diff","--name-only","main",ref).split("\n")
    use=[f for f in allf if f and any(f==p or f.endswith("/"+p) for p in ps)] ; df=git(it["case"],"diff","main",ref,"--",*use)[:16000] if use else "(the claim names no changed file)\n"+"\n".join(allf)[:2000]
    V={v["run"]:v["out"] for v in r["verify"]}; s=r["said"]
    pr=P%("\n".join(f"- {x['path']}: {x['claim']}" for x in it["reports"][:3]),s["what_happens"]+"\nWho would run into it: "+s["when"],files(f"{d}/{r['proof']}"),V["pr1"][-4000:],V["base"][-2500:],df)
    for i in range(3):
        t=call(ASTRA,pr,24000,"check-"+it["id"])
        try:
            j=parse(t); assert isinstance(j["shows"],bool) and isinstance(j["realistic"],bool) and j["harm"] in("data_loss","security","crash","wrong_result","none"); break
        except Exception: j=None
    if j: json.dump(j,open(d+"/check.json","w"),indent=1)
    return it["id"],j
if __name__=="__main__":
    its=json.load(open(sys.argv[1]))
    with cf.ThreadPoolExecutor(int(sys.argv[3])) as p: R=dict(p.map(one,its))
    for it in its:
        r=json.load(open(f"{sys.argv[2]}/{it['id']}/result.json")); c=R[it["id"]]; ok=bool(c and c["shows"])
        print(it["id"],it["tree"],r["answer"],"PROVEN" if ok else "-", (c["harm"]+(" serious" if c["harm"]!="none" and c["realistic"] else " not-serious")) if ok else ("rejected: "+c["why"][:150] if c else ""))
    if any(i["tree"]=="fixed" for i in its):
        z={t:[bool(R[i["id"]] and R[i["id"]]["shows"])==(t=="pr") for i in its if i["tree"]==t] for t in("pr","fixed")}
        print({t:f"{sum(v)}/{len(v)}" for t,v in z.items()},"all",sum(map(sum,z.values())),"/",len(its))
