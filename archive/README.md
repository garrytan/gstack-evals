# Encrypted raw-output archive

The archive keeps every raw output of an eval run (transcripts, diffs, judge replies, meter journals) in the project's private S3 or R2 bucket, so a new judge or rubric can re-score old runs. The code is in [src/archive/](../src/archive/).

Every file is encrypted with [age](https://age-encryption.org) before it leaves the machine. A run host needs only the public recipients in [recipients.txt](recipients.txt) and upload credentials. The private identity stays off run hosts.

## Commands

```
bun src/archive/cli.ts put <dir> --run <id> --loop <loop or lane> [--sealed] [--out <pointer.json>] [--recipients <file>]
bun src/archive/cli.ts get <pointer.json> <dir> [--custody <CUSTODY.md>] [-- <command> ...]
bun src/archive/cli.ts verify <pointer.json> [--custody <CUSTODY.md>]
bun src/archive/cli.ts leftovers [--remove --custody <CUSTODY.md>]
```

- **put** hashes each file, streams it through age encryption into the bucket, then uploads the run manifest last. Any failed upload stops the command with E_ARCHIVE_UPLOAD and no manifest is written, so a run never looks archived when it is not. It prints a pointer file to keep beside the attempt log, or writes it to `--out` through a temporary file and a rename, so the pointer file is never half written. A sealed run's errors never name a file or directory: a file is named by its 1-based place in the manifest. put refuses a run whose manifest would be over the 64 MiB get reads, and a run with a top-level file or directory named `.gstack-evals-sealed`, the name of the custody marker below.
- **get** fetches the manifest, checks it against the pointer, and restores every file into a new directory, re-hashing each one. A mismatch removes the directory and exits with E_ARCHIVE_TAMPER.
- **verify** decrypts and re-hashes every object in memory and writes no plaintext.
- **leftovers** finds sealed get directories that a crashed process left in /dev/shm. Run it on every wake of a host that decrypts sealed material. It counts a directory only when its marker is a regular file, in exactly the form get writes, naming a process that has died. Another user's leftover is reported too, so a check run as the wrong user fails instead of passing: a directory whose marker it may not read (another user's 0700 directory or 0600 marker) is reported as unverifiable, never as clean, and `--remove` leaves it in place, logs it and fails on it. The check cannot tell whose an unreadable directory is, so keep a custody host's /dev/shm for gstack-evals alone: any other user's or service's private directory there is reported the same way. `--remove` first renames each one to `.gstack-evals-leftover-<random>`, checks it again there and then deletes it, so it never deletes a restore that took the same name meanwhile, and a removal cut short is found on the next run. get refuses a directory name with that prefix, and a tombstone whose marker names a live process is left alone. A leftover that cannot be moved or removed is logged, the rest are still removed, and the command then fails with E_ARCHIVE_CUSTODY naming each one.

The functions behind them (archivePut, archiveGet, archiveVerify, sealedLeftovers, removeLeftovers) are exported from src/archive/archive.ts.

## Credentials

The archive reads these variables by name and never prints them, writes them to a manifest or passes them to a child process:

- EVAL_ARCHIVE_S3_ENDPOINT, EVAL_ARCHIVE_S3_BUCKET, EVAL_ARCHIVE_S3_REGION, EVAL_ARCHIVE_S3_ACCESS_KEY_ID, EVAL_ARCHIVE_S3_SECRET_ACCESS_KEY. put sends only PutObject and multipart upload requests, so run hosts can use put-only credentials. It never deletes an object. The bucket must have versioning or object lock on: objects are shared between runs by content, so a later put of the same bytes replaces the current copy with one encrypted to the recipients of that day, and only an older version keeps the earlier copy.
- EVAL_ARCHIVE_AGE_IDENTITY, for get and verify only: one or more `AGE-SECRET-KEY-...` lines. It is never in the project env, on a run host, in the bucket or in this repo, and put refuses to run when it is set. The archive keeps it in memory and never writes it to disk.

Error lines on stderr pass through a filter that replaces each credential value with its variable name.

## Layout in the bucket

- `objects/<first two hex>/<sha256 of plaintext>.age`: an open object.
- `sealed/objects/<first two hex>/<sha256 of plaintext>.age`: a sealed object. Sealed objects have their own prefix so that an open run holding the same bytes never replaces a sealed object with one the open identity can read.
- The run manifest is stored the same way, named by its own sha256 and encrypted to the same set. It lists the run id, the loop or lane, and each file's path, sha256, byte count and object key.

The pointer file that put prints holds the run id, loop, sealed flag, the manifest's digest and key, and each file's sha256 and byte count. For a sealed run it holds digests only: no file paths and no byte counts. A plain sha256 still lets anyone who holds a sealed pointer, or can list the bucket, check a guess at a very short sealed file, such as a one-word answer, so keep sealed pointers as private as the attempt log and keep the bucket unlistable to run hosts.

## recipients.txt

One recipient per line, `sealed <age1...>` or `open <age1...>`. Lines starting with `#` are comments. X25519 (`age1...`) and post-quantum hybrid (`age1pq1...`) recipients work. The two sets must not share a recipient, and any line holding `AGE-SECRET-KEY-` makes the archive refuse.

Each set should name the re-score identity's recipient and an offline recovery recipient the Captain keeps. Keys are never rotated automatically. Objects are shared between runs by content, so an object an old manifest names may since have been re-encrypted to a newer set. When a recipient is replaced, keep the retired identity in EVAL_ARCHIVE_AGE_IDENTITY beside the new one (it takes several lines, and every line is tried), and keep the recovery recipient in every set, so every run stays readable.

## Sealed material

A sealed get:

1. needs `--custody <CUSTODY.md>`, and appends a line before anything is decrypted;
2. decrypts only into a new directory directly under /dev/shm, which is RAM-backed, and marks it so `leftovers` can find it;
3. runs the command after `--` in its own process group, with EVAL_ARCHIVE_PLAINTEXT_DIR set and the archive variables removed from its environment. When the command exits or get is cancelled (SIGINT, SIGTERM, SIGHUP or SIGQUIT), every process left in that group is killed, so none keeps reading the plaintext. A supervisor that stops get must signal get's own pid, not its process group, and must not use SIGKILL, which get cannot pass on;
4. removes the directory when the command exits, fails or is interrupted, and appends a closing line that says whether the removal worked.

A sealed verify also appends a custody line, noting that it wrote no plaintext.

## Vendored age library

src/archive/vendor/typage/ is [typage](https://github.com/FiloSottile/typage) v0.3.1 (BSD-3-Clause), vendored without its browser passkey files. Its row in [NOTICE.md](../NOTICE.md) gives the commit and the changes.
