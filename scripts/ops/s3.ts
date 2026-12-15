// Minimal S3-compatible client (AWS Signature V4, path-style URLs) used by offsite-backup.sh. curl's --aws-sigv4 is not
// used because the curl on this host (7.81) does not sign x-amz-content-sha256, which S3 and R2 require.
//   bun s3.ts put KEY FILE     upload FILE (the sha256 payload hash is verified by the server)
//   bun s3.ts size KEY         print the stored size in bytes, nothing if the object does not exist
//   bun s3.ts get KEY OUT      download to OUT
//   bun s3.ts delete KEY
//   bun s3.ts list PREFIX      print every key under PREFIX (follows pagination)
// env: OFFSITE_S3_ENDPOINT, OFFSITE_S3_BUCKET, OFFSITE_S3_REGION (default auto), OFFSITE_S3_ACCESS_KEY, OFFSITE_S3_SECRET_KEY
// Keys come from the environment, never from argv. Exit 0 on success, 1 with a message on stderr otherwise.
import { createHash, createHmac } from "node:crypto";

const env = (k: string) => process.env[k] ?? "";
const endpoint = env("OFFSITE_S3_ENDPOINT").replace(/\/+$/, "");
const bucket = env("OFFSITE_S3_BUCKET");
const region = env("OFFSITE_S3_REGION") || "auto";
const accessKey = env("OFFSITE_S3_ACCESS_KEY");
const secretKey = env("OFFSITE_S3_SECRET_KEY");
const EMPTY_SHA = createHash("sha256").update("").digest("hex");

const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const hmac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data).digest();
const fail = (msg: string): never => { console.error(`s3: ${msg}`); process.exit(1); };

async function sha256OfFile(path: string): Promise<string> {
  const h = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(path).stream()) h.update(chunk);
  return h.digest("hex");
}

/** One signed request; `key` is relative to the bucket ("" for the bucket itself), `query` is sorted and encoded here. */
async function call(method: string, key: string, opts: { query?: Record<string, string>; payloadSha?: string; body?: Blob } = {}): Promise<Response> {
  if (!endpoint || !bucket || !accessKey || !secretKey) fail("OFFSITE_S3_ENDPOINT, _BUCKET, _ACCESS_KEY and _SECRET_KEY are required");
  const base = new URL(endpoint);
  const canonicalPath = `/${enc(bucket)}/${key.split("/").map(enc).join("/")}`;
  const query = Object.entries(opts.query ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${enc(k)}=${enc(v)}`).join("&");
  const payload = opts.payloadSha ?? EMPTY_SHA;
  const amzDate = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const date = amzDate.slice(0, 8);
  const signed = "host;x-amz-content-sha256;x-amz-date";
  const canonical = [method, canonicalPath, query, `host:${base.host}\nx-amz-content-sha256:${payload}\nx-amz-date:${amzDate}\n`, signed, payload].join("\n");
  const scope = `${date}/${region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${secretKey}`, date), region), "s3"), "aws4_request");
  const signature = createHmac("sha256", signingKey).update(toSign).digest("hex");
  const url = `${endpoint}${canonicalPath}${query ? `?${query}` : ""}`;
  return fetch(url, {
    method,
    body: opts.body,
    headers: {
      "x-amz-date": amzDate,
      "x-amz-content-sha256": payload,
      authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
    },
  });
}

async function check(res: Response, what: string): Promise<Response> {
  if (res.ok) return res;
  const detail = (await res.text()).replace(/\s+/g, " ").slice(0, 300);
  return fail(`${what}: HTTP ${res.status} ${detail}`);
}

const [cmd, a, b] = process.argv.slice(2);
if (cmd === "put" && a && b) {
  const sha = await sha256OfFile(b);
  await check(await call("PUT", a, { payloadSha: sha, body: Bun.file(b) }), `upload ${a}`);
} else if (cmd === "size" && a) {
  const res = await call("HEAD", a);
  if (res.status === 404) process.exit(0);
  await check(res, `stat ${a}`);
  console.log(res.headers.get("content-length") ?? "");
} else if (cmd === "get" && a && b) {
  const res = await check(await call("GET", a), `download ${a}`);
  await Bun.write(b, res);
} else if (cmd === "delete" && a) {
  await check(await call("DELETE", a), `delete ${a}`);
} else if (cmd === "list" && a !== undefined) {
  let token = "";
  do {
    const query: Record<string, string> = { "list-type": "2", prefix: a };
    if (token) query["continuation-token"] = token;
    const xml = await (await check(await call("GET", "", { query }), "list")).text();
    for (const m of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) console.log(m[1]);
    token = /<NextContinuationToken>([^<]*)</.exec(xml)?.[1] ?? "";
  } while (token);
} else {
  fail("usage: s3.ts put KEY FILE | size KEY | get KEY OUT | delete KEY | list PREFIX");
}
