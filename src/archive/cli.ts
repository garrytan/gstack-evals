#!/usr/bin/env bun
// The archive's command line: bun src/archive/cli.ts put|get|verify|leftovers. It reads the five EVAL_ARCHIVE_S3_*
// variables and EVAL_ARCHIVE_AGE_IDENTITY by name only, and never prints, logs or passes on their values.
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  ARCHIVE_ENV,
  ARCHIVE_FIX,
  ArchiveError,
  IDENTITY_ENV,
  RECIPIENTS_FILE,
  archiveGet,
  archivePut,
  archiveVerify,
  loadRecipients,
  openStore,
  parsePointer,
  readIdentities,
  removeLeftovers,
  sealedLeftovers,
} from "./archive.ts";

export const HELP = `usage: bun src/archive/cli.ts <command>

  put <dir> --run <id> --loop <loop or lane> [--sealed] [--out <pointer.json>] [--recipients <file>]
      Encrypt and upload every file under <dir>, then the run manifest. Prints the manifest pointer (digests only
      when --sealed) or writes it to --out. Needs only public recipients; refuses when ${IDENTITY_ENV} is set.
  get <pointer.json> <dir> [--custody <CUSTODY.md>] [-- <command> [args...]]
      Restore a run into the new directory <dir>, re-hashing every file. A sealed run needs --custody, a <dir>
      directly under /dev/shm and a command: the command runs with EVAL_ARCHIVE_PLAINTEXT_DIR set, and the plaintext
      is removed when it exits.
  verify <pointer.json> [--custody <CUSTODY.md>]
      Decrypt and re-hash every object in memory; writes no plaintext.
  leftovers [--remove --custody <CUSTODY.md>]
      List sealed get directories left under /dev/shm, and with --remove delete them and log an incident.

Reads ${ARCHIVE_ENV.join(", ")} and (get, verify) ${IDENTITY_ENV} by name.`;

interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
}

function flags(argv: string[], known: string[], bools: string[] = []): { args: string[]; opts: Record<string, string | true> } {
  const args: string[] = [];
  const opts: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) {
      args.push(a);
      continue;
    }
    const name = a.slice(2);
    if (bools.includes(name)) opts[name] = true;
    else if (known.includes(name) && argv[i + 1] !== undefined) opts[name] = argv[++i]!;
    else throw new ArchiveError("E_USAGE", "archive: unknown flag or missing value: " + a);
  }
  return { args, opts };
}

const str = (v: string | true | undefined) => (typeof v === "string" ? v : undefined);

export async function main(argv: string[], io: Io = { out: (s) => process.stdout.write(s + "\n"), err: (s) => process.stderr.write(s + "\n") }): Promise<number> {
  const [command, ...rest] = argv;
  let redact = (s: string) => s;
  try {
    if (!command || command === "--help" || command === "-h") {
      io.out(HELP);
      return command ? 0 : 2;
    }
    if (command === "leftovers") {
      const { args, opts } = flags(rest, ["custody"], ["remove"]);
      if (args.length) throw new ArchiveError("E_USAGE", "archive leftovers takes no arguments");
      if (opts.remove && !str(opts.custody)) throw new ArchiveError("E_ARCHIVE_CUSTODY", "archive leftovers --remove needs --custody <CUSTODY.md>");
      const found = opts.remove ? removeLeftovers(str(opts.custody)!) : sealedLeftovers();
      io.out(found.length ? (opts.remove ? "removed " : "leftover ") + found.join("\n" + (opts.remove ? "removed " : "leftover ")) : "archive: no sealed leftovers");
      return found.length && !opts.remove ? 1 : 0;
    }
    if (command === "put") {
      const { args, opts } = flags(rest, ["run", "loop", "out", "recipients"], ["sealed"]);
      if (args.length !== 1 || !str(opts.run) || !str(opts.loop)) throw new ArchiveError("E_USAGE", "archive put <dir> --run <id> --loop <loop> [--sealed] [--out <file>] [--recipients <file>]");
      const recipients = loadRecipients(str(opts.recipients) ?? RECIPIENTS_FILE);
      const store = openStore();
      redact = store.redact;
      const pointer = await archivePut({ dir: args[0]!, runId: str(opts.run)!, loop: str(opts.loop)!, sealed: opts.sealed === true, store, recipients });
      const text = JSON.stringify(pointer, null, 2);
      const out = str(opts.out);
      if (!out) {
        io.out(text);
        return 0;
      }
      const tmp = join(dirname(resolve(out)), ".gstack-evals-pointer-" + crypto.randomUUID());
      try {
        writeFileSync(tmp, text + "\n", { mode: 0o600, flag: "wx" });
        renameSync(tmp, out);
      } catch (e) {
        rmSync(tmp, { force: true });
        throw new ArchiveError("E_USAGE", "archive put: the run is archived as manifest " + pointer.manifest_sha256 + ", but its pointer could not be written to " + out + ": " + (e instanceof Error ? e.message : String(e)));
      }
      io.out("archive put: " + pointer.files.length + " files, manifest " + pointer.manifest_sha256 + ", pointer " + out);
      return 0;
    }
    if (command === "get" || command === "verify") {
      const dash = rest.indexOf("--");
      const exec = dash >= 0 ? rest.slice(dash + 1) : [];
      const { args, opts } = flags(dash >= 0 ? rest.slice(0, dash) : rest, ["custody"]);
      if (args.length !== (command === "get" ? 2 : 1) || (command === "verify" && dash >= 0)) throw new ArchiveError("E_USAGE", command === "get" ? "archive get <pointer.json> <dir> [--custody <file>] [-- <command>]" : "archive verify <pointer.json> [--custody <file>]");
      const pointer = parsePointer(readFileSync(args[0]!, "utf8"));
      const store = openStore();
      redact = store.redact;
      const identities = readIdentities();
      const storeRedact = store.redact;
      redact = (s) => identities.reduce((t, id) => t.split(id).join("<" + IDENTITY_ENV + ">"), storeRedact(s));
      const custody = str(opts.custody) ? resolve(str(opts.custody)!) : undefined;
      if (command === "verify") {
        const v = await archiveVerify({ pointer, store, identities, custody });
        io.out("archive verify: ok, " + v.objects + " objects, " + v.bytes + " bytes, manifest " + pointer.manifest_sha256);
        return 0;
      }
      return await get(pointer, args[1]!, exec, custody, store, identities, io);
    }
    throw new ArchiveError("E_USAGE", "archive: unknown command " + command);
  } catch (e) {
    const err = e instanceof ArchiveError ? e : new ArchiveError("E_USAGE", e instanceof Error ? e.message : String(e));
    io.err(redact(err.code + " " + err.message));
    io.err(err.code + " fix: " + ARCHIVE_FIX[err.code]);
    return 2;
  }
}

async function get(pointer: ReturnType<typeof parsePointer>, dir: string, exec: string[], custody: string | undefined, store: ReturnType<typeof openStore>, identities: string[], io: Io): Promise<number> {
  if (!exec.length && pointer.sealed) throw new ArchiveError("E_USAGE", "archive get: a sealed manifest needs -- <command>; its plaintext is removed when the command exits");
  let target = resolve(dir);
  try {
    target = join(realpathSync(dirname(target)), basename(target));
  } catch {}
  const existed = existsSync(target);
  let child: ReturnType<typeof Bun.spawn> | undefined;
  const killGroup = (signal: NodeJS.Signals) => {
    try {
      if (child) process.kill(-child.pid, signal);
    } catch {}
  };
  const cancel = new AbortController();
  const onSignal = () => {
    cancel.abort();
    killGroup("SIGTERM");
    setTimeout(() => killGroup("SIGKILL"), 10_000).unref();
  };
  const lastResort = () => {
    if (pointer.sealed && !existed && existsSync(target)) rmSync(target, { recursive: true, force: true });
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const;
  for (const s of signals) process.on(s, onSignal);
  process.on("exit", lastResort);
  try {
    const { result } = await archiveGet({
      pointer,
      dir,
      store,
      identities,
      custody,
      signal: cancel.signal,
      use: exec.length
        ? async (root) => {
            const env: Record<string, string | undefined> = { ...process.env, EVAL_ARCHIVE_PLAINTEXT_DIR: root };
            for (const name of [...ARCHIVE_ENV, IDENTITY_ENV]) delete env[name];
            cancel.signal.throwIfAborted();
            child = Bun.spawn(exec, { env, stdio: ["inherit", "inherit", "inherit"], detached: true });
            const exitCode = await child.exited;
            killGroup("SIGKILL");
            return exitCode;
          }
        : undefined,
    });
    if (cancel.signal.aborted) return 130;
    if (!exec.length) io.out("archive get: " + pointer.files.length + " files into " + target);
    return typeof result === "number" ? result : 0;
  } catch (e) {
    if (cancel.signal.aborted && !(e instanceof ArchiveError && e.code === "E_ARCHIVE_CUSTODY")) {
      if (existsSync(target)) throw new ArchiveError("E_ARCHIVE_CUSTODY", "archive get: cancelled by a signal, but " + target + " is still there; remove it by hand and log an incident");
      io.err("E_ARCHIVE_FETCH archive get: cancelled by a signal; the restore was removed");
      return 130;
    }
    throw e;
  } finally {
    for (const s of signals) process.off(s, onSignal);
    process.off("exit", lastResort);
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
