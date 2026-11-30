// An in-process S3 stub for the archive's keyless tests (plan finding F24): PutObject, multipart upload and GetObject
// over Bun.serve, with a request log, a put-only mode and injected failures. It checks each request is signed with
// the expected access key id and never checks the signature itself.
export interface StubRequest {
  method: string;
  path: string;
  query: string;
}

export interface S3Stub {
  url: string;
  bucket: string;
  blobs: Map<string, Uint8Array>;
  requests: StubRequest[];
  /** Reads answer 403 AccessDenied, as with put-only upload credentials. */
  putOnly: boolean;
  /** Keys whose uploads fail with a 500 whose message echoes the access key id. */
  failKeys: Set<string>;
  /** Milliseconds every GetObject waits before it answers. */
  stallMs: number;
  /** Called with each request as it arrives, before it is answered. */
  onRequest?: (req: StubRequest) => void;
  stop: () => void;
}

export function startS3Stub(accessKeyId: string, bucket = "archive-test"): S3Stub {
  const blobs = new Map<string, Uint8Array>();
  const parts = new Map<string, Map<number, Uint8Array>>();
  const requests: StubRequest[] = [];
  let uploads = 0;
  const xml = (body: string, status = 200) => new Response('<?xml version="1.0" encoding="UTF-8"?>' + body, { status, headers: { "content-type": "application/xml" } });
  const stub: S3Stub = {
    url: "",
    bucket,
    blobs,
    requests,
    putOnly: false,
    failKeys: new Set(),
    stallMs: 0,
    stop: () => server.stop(true),
  };
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const logged = { method: req.method, path: u.pathname, query: u.search };
      requests.push(logged);
      stub.onRequest?.(logged);
      const body = new Uint8Array(await req.arrayBuffer());
      if (!(req.headers.get("authorization") ?? "").includes("Credential=" + accessKeyId + "/")) return xml("<Error><Code>InvalidAccessKeyId</Code><Message>unknown key</Message></Error>", 403);
      const prefix = "/" + bucket + "/";
      if (!u.pathname.startsWith(prefix)) return xml("<Error><Code>NoSuchBucket</Code><Message>no bucket</Message></Error>", 404);
      const key = decodeURIComponent(u.pathname.slice(prefix.length));
      const failing = stub.failKeys.has(key);
      const fail = () => xml("<Error><Code>InternalError</Code><Message>stub failure for " + accessKeyId + "</Message><AWSAccessKeyId>" + accessKeyId + "</AWSAccessKeyId></Error>", 500);
      const q = u.searchParams;
      if (req.method === "POST" && q.has("uploads")) {
        const id = "upload-" + ++uploads;
        parts.set(id, new Map());
        return xml("<InitiateMultipartUploadResult><Bucket>" + bucket + "</Bucket><Key>" + key + "</Key><UploadId>" + id + "</UploadId></InitiateMultipartUploadResult>");
      }
      if (req.method === "PUT" && q.has("partNumber")) {
        if (failing) return fail();
        parts.get(q.get("uploadId")!)?.set(Number(q.get("partNumber")), body);
        return new Response(null, { headers: { etag: '"part-' + q.get("partNumber") + '"' } });
      }
      if (req.method === "POST" && q.has("uploadId")) {
        const got = parts.get(q.get("uploadId")!);
        if (!got) return xml("<Error><Code>NoSuchUpload</Code><Message>no upload</Message></Error>", 404);
        const ordered = [...got.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b);
        blobs.set(key, new Uint8Array(Buffer.concat(ordered)));
        parts.delete(q.get("uploadId")!);
        return xml('<CompleteMultipartUploadResult><ETag>"done"</ETag></CompleteMultipartUploadResult>');
      }
      if (req.method === "DELETE" && q.has("uploadId")) {
        parts.delete(q.get("uploadId")!);
        return new Response(null, { status: 204 });
      }
      if (req.method === "PUT") {
        if (failing) return fail();
        blobs.set(key, body);
        return new Response(null, { headers: { etag: '"obj"' } });
      }
      if (req.method === "GET" || req.method === "HEAD") {
        if (stub.stallMs) await Bun.sleep(stub.stallMs);
        if (stub.putOnly) return xml("<Error><Code>AccessDenied</Code><Message>Access Denied for " + accessKeyId + "</Message></Error>", 403);
        const blob = blobs.get(key);
        return blob ? new Response(blob) : xml("<Error><Code>NoSuchKey</Code><Message>no such key</Message></Error>", 404);
      }
      return xml("<Error><Code>NotImplemented</Code><Message>" + req.method + " is not supported by the stub</Message></Error>", 501);
    },
  });
  stub.url = "http://127.0.0.1:" + server.port;
  return stub;
}
