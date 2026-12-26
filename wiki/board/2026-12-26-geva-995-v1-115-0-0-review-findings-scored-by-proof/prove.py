# usage: OPENROUTER_API_KEY=... prove.py items.json OUTDIR WORKERS ; item = {"id","case","tree":"pr"|"fixed","reports":[{"path","line","claim"}]}
# A helper (Gemini 4 Neon) tries to show each finding by running code in a container without network or keys. Every "shown" is rerun in fresh containers.
import json,os,re,sys,time,subprocess,urllib.request,concurrent.futures as cf
W=os.environ.get("W","."); os.chdir(W)
MODEL,EFFORT=os.environ.get("PROVER","google/gemini-4-neon"),os.environ.get("EFFORT","medium")
STEPS,WALL,MAXVERIFY=50,2400,4
KEY=os.environ.pop("OPENROUTER_API_KEY")
def sh(a,t=600,inp=None):
    try: p=subprocess.run(a,capture_output=True,timeout=t,input=inp); return p.returncode,(p.stdout+p.stderr).decode(errors="replace")
    except subprocess.TimeoutExpired as e: return 124,((e.stdout or b"")+(e.stderr or b"")).decode(errors="replace")+"\n[timed out]"
def cut(s,n=9000): return s if len(s)<=n else s[:n*2//5]+f"\n[... {len(s)-n} characters cut ...]\n"+s[-n*3//5:]
SYS="""You check one claim about a pull request by running code. The claim may be right or wrong, and you are not told which. Both answers are equally useful, so report what the code really does.

You work in a container without internet. The repository is at /work/repo: branch `pr` (checked out) is the pull request, branch `main` is what it is based on. Dependencies are installed. %s

Your job: find out whether the problem in the claim happens on `pr`, by running the project's own code.
1. Read the code the claim is about and work out what would have to happen. Form your own view of whether it is right.
2. Write a small script or test that puts the project's real code in exactly the situation the claim describes and looks at what happens. You may replace outside services, clocks, networks and models with simple stand-ins, but never the code the claim is about. A stand-in must behave the way the real thing does.
3. Judge the outcome against what the code should do: the project's own documentation, types, tests, its behaviour on `main`, or what any user would plainly expect (no crash, no lost data, no wrong answer, no access that should be refused). Don't invent a requirement so that a test fails.

If the problem happens, put the proof in /work/proof with an entry point /work/proof/run.sh. It is run as `bash /work/proof/run.sh` from /work/repo in a fresh copy of the container, on `pr` and on `main`. It must need nothing outside /work/proof and the repository as it was given to you; if a file must sit inside the repository, run.sh copies it there first. It must print what it observed and what would be right, and end in one of three ways:
- last line SHOWN, exit code 1: the problem happened.
- last line NOT SHOWN, exit code 0: the code ran and behaved correctly.
- last line NOT APPLICABLE, exit code 2: the code the claim is about doesn't exist in this version.
A script that breaks for any other reason (a missing module, a syntax error, a wrong import) must not print SHOWN. The same script must print NOT SHOWN once the code is repaired, so test for the problem itself and not for how the code is written. Searching the source text is not a proof.

Then call `finish` with one of:
- "shown": the proof is in /work/proof. It is rerun at once, and you get the output back if it doesn't hold.
- "does_not_happen": you ran the code in the situation described and it behaved correctly, or the situation can't arise. Say what you ran.
- "already_there": the problem is real, but it happens the same way on `main`.
- "cannot_be_shown": running code here can't settle it, for example because it is about wording, a missing test, a matter of taste, or needs a real outside service.
Answer about the claim as it is written, its main point first. If only a side remark is true, that isn't enough. If the claim names several situations, showing one of its main ones is enough. Use short commands and print only what you need. You have at most %d steps."""
TOOLS=[{"type":"function","function":{"name":"bash","description":"Run a bash command in /work/repo. Output is cut to about 9,000 characters.","parameters":{"type":"object","properties":{"command":{"type":"string"},"timeout":{"type":"integer","description":"Seconds, at most 900. Default 180."}},"required":["command"]}}},
{"type":"function","function":{"name":"finish","description":"Give your answer.","parameters":{"type":"object","properties":{"answer":{"type":"string","enum":["shown","does_not_happen","already_there","cannot_be_shown"]},"what_happens":{"type":"string","description":"Two to five plain sentences: what you ran, what you saw, what would be right and where that expectation comes from."},"when":{"type":"string","description":"One or two sentences: who or what would run into this in real use, and how likely that is."}},"required":["answer","what_happens","when"]}}}]
def chat(msgs,spend):
    b=dict(model=MODEL,messages=msgs,tools=TOOLS,max_tokens=24000,usage={"include":True},reasoning={"effort":EFFORT})
    if MODEL.startswith("google/"): b["provider"]={"zdr":True}
    err=None
    for i in range(6):
        try:
            r=urllib.request.Request("https://openrouter.ai/api/v1/chat/completions",data=json.dumps(b).encode(),headers={"Authorization":"Bearer "+KEY,"Content-Type":"application/json"})
            d=json.load(urllib.request.urlopen(r,timeout=600))
            if "choices" not in d: raise RuntimeError(str(d)[:300])
            u=d["usage"]; spend.append(dict(cost=u.get("cost",0),i=u.get("prompt_tokens"),c=(u.get("prompt_tokens_details") or {}).get("cached_tokens"),o=u.get("completion_tokens"),id=d.get("id"),model=d.get("model")))
            return d["choices"][0]
        except Exception as e:
            err=repr(e)+(e.read().decode()[:300] if hasattr(e,"read") else ""); time.sleep(min(60,5*2**i))
    raise RuntimeError("model: "+err)
def start(ct,img):
    sh(["docker","rm","-f",ct]); rc,o=sh(["docker","run","-d","--init","--name",ct,"--network","none","--cpus","4","--memory","12g","--pids-limit","4000","-u","dev","-w","/work/repo",img,"sleep","14400"])
    if rc: raise RuntimeError("start "+o[-300:])
def ex(ct,cmd,t): 
    rc,o=sh(["docker","exec","-u","dev","-w","/work/repo",ct,"timeout","-k","5",str(t),"bash","-lc",cmd],t+30); return rc,o
def end(rc,o):
    last=[l.strip() for l in o.strip().split("\n") if l.strip()][-1:] or [""]; l=re.sub(r"[^A-Z ]","",last[0]).strip()
    return {("SHOWN",1):"shown",("NOT SHOWN",0):"not_shown",("NOT APPLICABLE",2):"not_applicable"}.get((l,rc),"broken")
def verify(tag,case,tree,tar):
    out=[]
    for n,t in (("pr1",tree),("pr2",tree),("base","base")):
        ct=f"pv-{tag}-{n}"
        try:
            start(ct,f"prove-{case}:{t}"); sh(["docker","exec","-u","dev",ct,"rm","-rf","/work/proof"]); sh(["docker","exec","-i","-u","dev",ct,"tar","x","-C","/work"],inp=tar)
            rc,o=ex(ct,"bash /work/proof/run.sh",900); out.append(dict(run=n,end=end(rc,o),rc=rc,out=cut(o,6000)))
        finally: sh(["docker","rm","-f",ct])
        if n!="base" and out[-1]["end"]!="shown": break
    return out
HINT={"py":"Python: use `.venv/bin/python` (in the repository root or the package folder) and pytest.","js":"JavaScript/TypeScript: run tests with the project's own runner (look at package.json), for example `npx vitest run <file>` in the package folder; built output of the workspace packages is present.","go":"Go: use `go test` and `go run`; modules are downloaded."}
def one(it):
    d=f"{sys.argv[2]}/{it['id']}"; 
    if os.path.exists(d+"/result.json"): return json.load(open(d+"/result.json"))
    os.makedirs(d,exist_ok=True); P=json.load(open(f"cases/{it['case']}/proof.json")); hint=HINT[P["kind"].split(":")[0]]+(f" The main package of this change is in `{P['pk']}`." if P["pk"]!="." else "")
    ct="ph-"+it["id"]; t0=time.time(); spend=[]; log=open(d+"/log.jsonl","w"); L=lambda o:(log.write(json.dumps(o)+"\n"),log.flush())
    reps=it["reports"][:3]; body="\n".join(f"- {r['path'] or '(no file named)'}{':'+str(r['line']) if r.get('line') else ''}: {r['claim']}" for r in reps)
    msgs=[{"role":"system","content":SYS%(hint,STEPS)},{"role":"user","content":("The claim:\n" if len(reps)==1 else "The claim, as different people put it (one problem):\n")+body+"\n\nStart with `git diff main pr --stat`."}]
    L(msgs); res=dict(id=it["id"],case=it["case"],tree=it["tree"],answer="no_answer",why="steps"); nv=0; nudge=0
    try:
        start(ct,f"prove-{it['case']}:{it['tree']}"); done=False
        for step in range(STEPS):
            if time.time()-t0>WALL: res["why"]="time"; break
            c=chat(msgs,spend); m=c["message"]; msgs.append({k:m[k] for k in ("role","content","tool_calls","reasoning_details") if m.get(k) is not None}); L(msgs[-1])
            calls=m.get("tool_calls") or []
            if not calls:
                nudge+=1
                if nudge>3: res["why"]="stopped calling tools"; break
                msgs.append({"role":"user","content":"Go on with the tools, and call `finish` when you have an answer."}); continue
            for q in calls:
                try: a=json.loads(q["function"]["arguments"] or "{}")
                except Exception: a={}
                if q["function"]["name"]=="bash" and a.get("command"):
                    rc,o=ex(ct,a["command"],max(5,min(int(a.get("timeout") or 180),900))); r=f"[exit {rc}]\n"+cut(o)
                elif q["function"]["name"]=="finish" and a.get("answer"):
                    if a["answer"]!="shown": res.update(answer=a["answer"],why="",said=a); done=True; r="ok"
                    else:
                        nv+=1; tar=subprocess.run(["docker","exec","-u","dev",ct,"tar","c","-C","/work","proof"],capture_output=True).stdout
                        open(f"{d}/proof{nv}.tar","wb").write(tar); V=verify(it["id"],it["case"],it["tree"],tar); ends=[x["end"] for x in V]
                        if ends[:2]==["shown","shown"] and ends[2] in ("not_shown","not_applicable"): res.update(answer="shown",why="",said=a,verify=V,proof=f"proof{nv}.tar"); done=True; r="ok"
                        elif nv>=MAXVERIFY: res.update(answer="already_there" if ends==["shown"]*3 else "no_answer",why="proof did not hold",said=a,verify=V); done=True; r="ok"
                        else: r="The rerun in fresh containers did not hold. It must end SHOWN twice on `pr`, and NOT SHOWN or NOT APPLICABLE on `main`.\n"+"\n".join(f"== {'main' if x['run']=='base' else 'pr'}: {x['end']} (exit {x['rc']})\n{cut(x['out'],3000)}" for x in V)+"\nCorrect the script if it is at fault. If the problem really is the same on `main`, finish with already_there. If it doesn't really happen, say so."
                else: r="Unknown tool or missing arguments."
                msgs.append({"role":"tool","tool_call_id":q["id"],"content":r}); L(msgs[-1])
            if done: break
            if step==STEPS-10: msgs.append({"role":"user","content":"Ten steps left. Finish the proof or settle on another answer."})
    except Exception as e: res["why"]="error: "+repr(e)[:300]; res["error"]=True
    finally: sh(["docker","rm","-f",ct]); log.close()
    res.update(steps=len(spend),cost=sum(x["cost"] or 0 for x in spend),minutes=(time.time()-t0)/60,verifies=nv,tokens=[sum(x[k] or 0 for x in spend) for k in "ico"],models=sorted({x["model"] or "" for x in spend}))
    json.dump(res,open(d+("/error.json" if res.get("error") else "/result.json"),"w"),indent=1); return res
if __name__=="__main__":
    its=json.load(open(sys.argv[1])); os.makedirs(sys.argv[2],exist_ok=True)
    with cf.ThreadPoolExecutor(int(sys.argv[3])) as p:
        for r in (f.result() for f in cf.as_completed([p.submit(one,i) for i in its])): print(r["id"],r["tree"],r["answer"],r["why"],"steps",r["steps"],"$%.2f"%r["cost"],"%.0fm"%r["minutes"],"v",r["verifies"],r["tokens"],flush=True)
