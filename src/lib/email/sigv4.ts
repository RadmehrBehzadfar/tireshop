import { createHash, createHmac } from "node:crypto";

/**
 * AWS Signature Version 4, for the one AWS call this app makes (SES v2
 * SendEmail). Written against node:crypto rather than pulling in the AWS SDK:
 * the SDK is tens of megabytes of serverless cold start to sign one POST.
 *
 * Proven against the published AWS SigV4 test suite vectors in
 * src/lib/email/__tests__/sigv4.test.mjs. Change nothing here without those
 * still passing: a signer that is almost right fails every send, in
 * production, with a 403 that says only "signature does not match".
 *
 * Reference: https://docs.aws.amazon.com/IAM/latest/UserGuide/create-signed-request.html
 */

export type SigV4Credentials = {
  accessKeyId: string;
  secretAccessKey: string;
  /** Present only for temporary credentials. */
  sessionToken?: string | null;
};

export type SigV4Request = {
  method: string;
  url: string;
  /** Header names in any case. `host` is derived from the URL when absent. */
  headers: Record<string, string>;
  body: string;
};

export type SigV4Options = {
  region: string;
  service: string;
  credentials: SigV4Credentials;
  /** The signing instant. Tests pin it; the app passes nothing. */
  now?: Date;
};

export type SignedRequest = {
  /** Every header to send, including authorization and x-amz-date. */
  headers: Record<string, string>;
  /** The intermediate values, exposed so the test vectors can check each step. */
  canonicalRequest: string;
  stringToSign: string;
  signature: string;
};

const ALGORITHM = "AWS4-HMAC-SHA256";

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hmac(key: Buffer | string, value: string): Buffer {
  return createHmac("sha256", key).update(value, "utf8").digest();
}

/** RFC 3986 unreserved characters pass; everything else is %XX, upper case. */
function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** `20150830T123600Z` */
export function amzDate(date: Date): string {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, "");
}

/**
 * The path, normalised and encoded. For every service except S3, AWS encodes
 * each segment of the (already percent-encoded) path a second time; S3 is not
 * a service this app calls.
 */
function canonicalPath(pathname: string): string {
  if (pathname === "" || pathname === "/") return "/";
  const segments: string[] = [];
  for (const segment of pathname.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(encodeRfc3986(segment));
  }
  const joined = `/${segments.join("/")}`;
  return pathname.endsWith("/") && joined !== "/" ? `${joined}/` : joined;
}

/** Query parameters sorted by encoded name, then encoded value. */
function canonicalQuery(search: URLSearchParams): string {
  const pairs: [string, string][] = [];
  for (const [name, value] of search) pairs.push([encodeRfc3986(name), encodeRfc3986(value)]);
  pairs.sort(([aName, aValue], [bName, bValue]) =>
    aName < bName ? -1 : aName > bName ? 1 : aValue < bValue ? -1 : aValue > bValue ? 1 : 0,
  );
  return pairs.map(([name, value]) => `${name}=${value}`).join("&");
}

/** Header values are trimmed and inner whitespace runs collapse to one space. */
function canonicalHeaderValue(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

export function signRequest(request: SigV4Request, options: SigV4Options): SignedRequest {
  const url = new URL(request.url);
  const now = options.now ?? new Date();
  const stamp = amzDate(now);
  const day = stamp.slice(0, 8);

  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) headers[name.toLowerCase()] = value;
  if (!headers.host) headers.host = url.host;
  headers["x-amz-date"] = stamp;
  if (options.credentials.sessionToken) headers["x-amz-security-token"] = options.credentials.sessionToken;

  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((name) => `${name}:${canonicalHeaderValue(headers[name])}\n`).join("");
  const signedHeaders = names.join(";");
  const payloadHash = sha256Hex(request.body);

  const canonicalRequest = [
    request.method.toUpperCase(),
    canonicalPath(url.pathname),
    canonicalQuery(url.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = `${day}/${options.region}/${options.service}/aws4_request`;
  const stringToSign = [ALGORITHM, stamp, scope, sha256Hex(canonicalRequest)].join("\n");

  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${options.credentials.secretAccessKey}`, day), options.region), options.service),
    "aws4_request",
  );
  const signature = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");

  headers.authorization =
    `${ALGORITHM} Credential=${options.credentials.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return { headers, canonicalRequest, stringToSign, signature };
}
