// Keeps scripts/text-tests.txt complete. Each shard asks Linux (inotify) which folders under wiki/ and docs/ a test file opened,
// in the copy of the checkout that only this test uses, since a test that lists those folders can break when only text changes.
import { dlopen } from "bun:ffi";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const TEXT_TESTS_FILE = "scripts/text-tests.txt";
const IN_OPEN = 0x20, IN_ISDIR = 0x40000000, IN_Q_OVERFLOW = 0x4000, NONBLOCK_CLOEXEC = 0o2004000;

/** The listed tests, and those the list names as not needed ("- path"). */
export function readTextTests(root = "."): { tests: string[]; not: string[] } {
  if (!existsSync(join(root, TEXT_TESTS_FILE))) return { tests: [], not: [] };
  const lines = readFileSync(join(root, TEXT_TESTS_FILE), "utf8").split("\n").map((l) => l.replace(/#.*$/, "").trim()).filter(Boolean);
  return { tests: lines.filter((l) => !l.startsWith("- ")), not: lines.filter((l) => l.startsWith("- ")).map((l) => l.slice(2).trim()) };
}

/** wiki and docs, and the folders directly in them. */
const watched = (root: string) => ["wiki", "docs"].filter((d) => existsSync(join(root, d))).flatMap((d) => [d, ...readdirSync(join(root, d), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => d + "/" + e.name)]);

/** A function that returns the watched folders opened since it was last called. */
export function watchTextFolders(root: string): () => string[] {
  const { symbols: c } = dlopen("libc.so.6", {
    inotify_init1: { args: ["int"], returns: "int" },
    inotify_add_watch: { args: ["int", "cstring", "u32"], returns: "int" },
    read: { args: ["int", "ptr", "usize"], returns: "i64" },
  });
  const fd = c.inotify_init1(NONBLOCK_CLOEXEC), folders = new Map<number, string>();
  if (fd < 0) throw new Error("inotify_init1 failed");
  for (const d of watched(root)) {
    const wd = c.inotify_add_watch(fd, Buffer.from(join(root, d) + "\0"), IN_OPEN);
    if (wd < 0) throw new Error("inotify_add_watch failed on " + d);
    folders.set(wd, d);
  }
  const buf = Buffer.alloc(65536);
  return () => {
    const seen = new Set<string>();
    for (;;) {
      const n = Number(c.read(fd, buf, buf.length));
      if (n <= 0) return [...seen].sort();
      for (let at = 0; at < n; at += 16 + buf.readUInt32LE(at + 12)) {
        const mask = buf.readUInt32LE(at + 4), named = buf.readUInt32LE(at + 12) > 0;
        if (mask & IN_Q_OVERFLOW) seen.add("more folders than could be counted");
        else if (mask & IN_ISDIR && !named) seen.add(folders.get(buf.readInt32LE(at))!);
      }
    }
  };
}
