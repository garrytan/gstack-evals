import json,os,re,urllib.request,time,glob
KEY=os.environ.get("OPENROUTER_API_KEY")
ASTRA,NEON,CARBON="openai/gpt-6.3-astra","google/gemini-4-neon","google/gemini-4-carbon"
SPEND="judge-spend.jsonl"
def call(model,prompt,max_tokens=16000,tag="",tries=2):
    b=dict(model=model,messages=[{"role":"user","content":prompt}],max_tokens=max_tokens,usage={"include":True},reasoning={"effort":"high" if tag.startswith("judge") else "medium"})
    if model.startswith("google/"): b["provider"]={"zdr":True}
    if model.startswith("openai/"): b["service_tier"]="default"
    err=None
    for i in range(tries):
        try:
            r=urllib.request.Request("https://openrouter.ai/api/v1/chat/completions",data=json.dumps(b).encode(),headers={"Authorization":"Bearer "+KEY,"Content-Type":"application/json"})
            d=json.load(urllib.request.urlopen(r,timeout=600)); t=d["choices"][0]["message"].get("content"); c=d["usage"].get("cost",0)
            open(SPEND,"a").write(json.dumps({"model":model,"tag":tag,"cost":c,"id":d.get("id"),"ok":bool(t)})+"\n")
            if t: return t
        except Exception as e:
            err=repr(e)+(e.read().decode()[:300] if hasattr(e,"read") else ""); time.sleep(4*(i+1))
    raise RuntimeError(f"{model} {tag}: {err}")
def parse(t):
    t=re.sub(r"^```(json)?|```$","",t.strip(),flags=re.M)
    for o,c in (("[","]"),("{","}")):
        i,j=t.find(o),t.rfind(c)
        if i>=0 and j>i and (o=="[" or t.find("[")<0 or t.find("{")<t.find("[")):
            try: return json.loads(t[i:j+1])
            except Exception: pass
    i,j=t.find("{"),t.rfind("}"); return json.loads(t[i:j+1])
P={"claude-opus-5-6":dict(i=4,o=20,r=0.20,w5=5,w1=8),"gpt-6.3-astra":dict(i=8,o=40,r=0.40,w=10)}
def cost(sid,d="plog"):
    a=o=0;un=set();n=0
    for l in open(f"{d}/{sid}.jsonl"):
        x=json.loads(l);u=x.get("usage") or {}
        if not u: continue
        n+=1
        if x["p"]=="anthropic":
            p=P.get(x["model"]) or un.add(x["model"]) or P["claude-opus-5-6"]; cc=u.get("cache_creation") or {}
            w1=cc.get("ephemeral_1h_input_tokens",0);w5=(u.get("cache_creation_input_tokens") or 0)-w1
            a+=(u.get("input_tokens",0)*p["i"]+u.get("output_tokens",0)*p["o"]+(u.get("cache_read_input_tokens") or 0)*p["r"]+w5*p["w5"]+w1*p["w1"])/1e6
        else:
            p=P.get(x["model"]) or un.add(x["model"]) or P["gpt-6.3-astra"]; t=u.get("input_tokens_details") or {}
            r=t.get("cached_tokens",0);w=t.get("cache_write_tokens",0)
            o+=((u["input_tokens"]-r-w)*p["i"]+r*p["r"]+w*p["w"]+u["output_tokens"]*p["o"])/1e6
    return dict(claude=a,codex=o,total=a+o,calls=n,unknown=sorted(un))
def visible(path):
    out=[];res=None
    for l in open(path):
        try:x=json.loads(l)
        except Exception: continue
        if x.get("type")=="assistant" and not x.get("parent_tool_use_id"):
            t="".join(b.get("text","") for b in x["message"]["content"] if b.get("type")=="text").strip()
            if t: out.append(t)
        if x.get("type")=="result": res=x
    if res and res.get("result") and (not out or out[-1].strip()!=res["result"].strip()): out.append(res["result"])
    return out,res
