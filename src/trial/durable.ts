// Receipts and journals outlive the machine that wrote them (U3 handoff: "keep smoke-run receipts and journals off
// ephemeral VMs"; Captain brief item 8). A run refuses to keep its proxy journal or its receipts under the OS temp dir,
// /tmp, /var/tmp or /dev/shm, or on a tmpfs or ramfs mount, since those vanish with a reboot, a Capy wake or a deleted VM.
// On a VM the runner deletes afterwards (a Ubicloud smoke run), GSTACK_EVALS_EPHEMERAL=1 says so, and the run then needs
// GSTACK_EVALS_RECEIPTS naming where it copies its receipts and journal before it exits (docs/adapters.md, Lane A).
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { readMounts, type Mount } from "../runner/ledger/paths.ts";
import { compressedSiblingPaths } from "./artifacts.ts";

type Env = Record<string, string | undefined>;

const VOLATILE_FS = new Set(["tmpfs", "ramfs", "devtmpfs"]);

const real = (path: string): string => {
  let p = resolve(path);
  const rest: string[] = [];
  while (!existsSync(p) && dirname(p) !== p) {
    rest.unshift(p.slice(dirname(p).length + 1));
    p = dirname(p);
  }
  return join(realpathSync(p), ...rest);
};

const under = (path: string, root: string) => {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !rel.startsWith(sep));
};

/** Why receipts or a journal at path would not survive the machine, or null when they would. */
export function volatilePathProblem(path: string, mounts: Mount[] = readMounts(), tmp: string = tmpdir()): string | null {
  const p = real(path);
  for (const root of new Set([tmp, "/tmp", "/var/tmp", "/dev/shm"].map((r) => (existsSync(r) ? realpathSync(r) : r)))) {
    if (under(p, root)) return p + " is under " + root + ", which does not outlive the machine";
  }
  const mount = mounts.filter((m) => under(p, m.point)).sort((a, b) => b.point.length - a.point.length)[0];
  if (mount && VOLATILE_FS.has(mount.type)) return p + " is on a " + mount.type + " mount at " + mount.point + ", which does not outlive the machine";
  return null;
}

/** Where an ephemeral VM's run copies its receipts and journal, or the problem that stops the run. */
export function receiptsSink(env: Env = process.env): { sink: string | null } | { problem: string } {
  if (env.GSTACK_EVALS_EPHEMERAL !== "1") return { sink: null };
  if (!env.GSTACK_EVALS_RECEIPTS) return { problem: "GSTACK_EVALS_EPHEMERAL=1 says this machine is deleted after the run, so GSTACK_EVALS_RECEIPTS must name a directory the receipts and journal are copied to (a mount that outlives the VM, or the directory the runner copies back before deleting it)" };
  return { sink: resolve(env.GSTACK_EVALS_RECEIPTS) };
}

/** Why a run writing to out would wipe or overwrite its own receipts sink, or null when the two are apart. Compares real paths. */
export function sinkOverlapProblem(out: string, sink: string): string | null {
  const o = real(out);
  const s = real(sink);
  if (s !== o && !under(s, join(o, "arms"))) return null;
  return "the receipts sink " + s + " is the run's out dir " + o + " or sits under its arms/, which every run deletes and rebuilds, so the receipts copied there would be lost; set GSTACK_EVALS_RECEIPTS outside " + join(o, "arms") + " and apart from the out dir";
}

/** Whether a path, or anything under it, is a symlink. */
const holdsLink = (path: string): boolean => {
  const st = lstatSync(path, { throwIfNoEntry: false });
  return !!st && (st.isSymbolicLink() || (st.isDirectory() && readdirSync(path).some((name) => holdsLink(join(path, name)))));
};

/** Whether a path, or any file under it, has another hard link, so a copy over it would write into that other file. */
const holdsHardLink = (path: string): boolean => {
  const st = lstatSync(path, { throwIfNoEntry: false });
  return !!st && (st.isDirectory() ? readdirSync(path).some((name) => holdsHardLink(join(path, name))) : st.nlink > 1);
};

/** Whether a symlink whose target is missing sits at path or anywhere above it, up to the filesystem root. */
const danglingAbove = (path: string): boolean => {
  for (let p = path; ; p = dirname(p)) {
    if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() && !existsSync(p)) return true;
    if (dirname(p) === p) return false;
  }
};

/**
 * Why copying these receipts to the sink could land outside it or fail after the run, or null: a symlink in the sink on
 * the way to a target, at it or under it would carry the copy anywhere, the repo included, and a dangling one at a target
 * or anywhere above it, the sink's own ancestors included, would fail the copy. A file at or under a target with another
 * hard link would take the copy into that other file. Compares real paths.
 */
export function sinkLinkProblem(out: string, files: readonly string[], sink: string): string | null {
  const root = real(sink);
  const targets = files.map((file) => join(sink, relative(resolve(out), resolve(file))));
  const linked = targets.filter((target) => !under(real(target), root) || holdsLink(target) || danglingAbove(resolve(target)));
  const shared = linked.length ? [] : targets.filter(holdsHardLink);
  if (shared.length) return "the receipts sink " + root + " holds a file with another hard link at or under " + shared.join(", ") + ", so a copy there would write into a file outside it; remove the link or name another GSTACK_EVALS_RECEIPTS";
  return linked.length ? "the receipts sink " + root + " holds a symlink on the way to, at or under " + linked.join(", ") + ", so a copy there could land outside it; remove the link or name another GSTACK_EVALS_RECEIPTS" : null;
}

/**
 * Copies the run's receipts and journal to the sink, keeping their paths under the run's out dir. A file outside out has
 * no place under the sink, and a symlink in the sink could carry a copy out of it (sinkLinkProblem), so the copy refuses
 * before it writes anything; the run keeps its journal under out.
 */
/** Expands a list of receipt paths to also include any existing compressed sibling (.zst / .jsonl.zst / .tar.zst) artifacts. */
export function expandCompressedSiblings(files: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (p: string) => {
    const key = resolve(p);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(p);
  };
  for (const file of files) {
    add(file);
    for (const sib of compressedSiblingPaths(file)) {
      if (existsSync(sib)) add(sib);
    }
    const tarZst = file + ".tar.zst";
    if (!file.endsWith(".zst") && existsSync(tarZst)) add(tarZst);
  }
  return out;
}

export function copyToSink(out: string, files: readonly string[], sink: string, opts: { includeCompressedSiblings?: boolean } = {}): string[] {
  const requested = opts.includeCompressedSiblings ? expandCompressedSiblings(files) : files;
  const outside = requested.filter((file) => !under(resolve(file), resolve(out)));
  if (outside.length) throw new Error("these files are outside the run's out dir " + resolve(out) + ", so they have no place under the receipts sink: " + outside.join(", "));
  const present = requested.filter((file) => existsSync(file));
  const linked = sinkLinkProblem(out, present, sink);
  if (linked) throw new Error(linked);
  const copied: string[] = [];
  for (const file of present) {
    const target = join(sink, relative(resolve(out), resolve(file)));
    mkdirSync(dirname(target), { recursive: true });
    cpSync(file, target, { recursive: true, force: true });
    copied.push(target);
  }
  return copied;
}
