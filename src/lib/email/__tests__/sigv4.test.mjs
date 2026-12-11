/**
 * The SigV4 signer against AWS's own published vectors.
 *
 * "get-vanilla" and "post-vanilla" are from the AWS Signature Version 4 test
 * suite (aws-sig-v4-test-suite): credentials AKIDEXAMPLE, region us-east-1,
 * service "service", 2015-08-30T12:36:00Z. The IAM ListUsers example is the
 * worked example in the IAM user guide ("Create a signed AWS API request"),
 * which adds a query string and a content-type header. If any of these fail,
 * every SES send in production fails with a 403.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import "./setup.mjs";

const { signRequest, amzDate } = await import("@/lib/email/sigv4");

const credentials = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
};
const now = new Date(Date.UTC(2015, 7, 30, 12, 36, 0));

test("amzDate is the compact ISO form", () => {
  assert.equal(amzDate(now), "20150830T123600Z");
});

test("get-vanilla", () => {
  const signed = signRequest(
    { method: "GET", url: "https://example.amazonaws.com/", headers: { Host: "example.amazonaws.com" }, body: "" },
    { region: "us-east-1", service: "service", credentials, now },
  );
  assert.equal(
    signed.canonicalRequest,
    [
      "GET",
      "/",
      "",
      "host:example.amazonaws.com",
      "x-amz-date:20150830T123600Z",
      "",
      "host;x-amz-date",
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    ].join("\n"),
  );
  assert.equal(
    signed.stringToSign,
    [
      "AWS4-HMAC-SHA256",
      "20150830T123600Z",
      "20150830/us-east-1/service/aws4_request",
      "bb579772317eb040ac9ed261061d46c1f17a8133879d6129b6e1c25292927e63",
    ].join("\n"),
  );
  assert.equal(
    signed.headers.authorization,
    "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, " +
      "SignedHeaders=host;x-amz-date, " +
      "Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
  );
});

test("post-vanilla", () => {
  const signed = signRequest(
    { method: "POST", url: "https://example.amazonaws.com/", headers: {}, body: "" },
    { region: "us-east-1", service: "service", credentials, now },
  );
  assert.equal(
    signed.headers.authorization,
    "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, " +
      "SignedHeaders=host;x-amz-date, " +
      "Signature=5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b",
  );
});

test("IAM ListUsers: query string and content-type", () => {
  const signed = signRequest(
    {
      method: "GET",
      url: "https://iam.amazonaws.com/?Version=2010-05-08&Action=ListUsers",
      headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" },
      body: "",
    },
    { region: "us-east-1", service: "iam", credentials, now },
  );
  assert.equal(
    signed.signature,
    "5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7",
  );
  assert.match(signed.canonicalRequest, /\nAction=ListUsers&Version=2010-05-08\n/);
});

test("a session token is signed as x-amz-security-token", () => {
  const signed = signRequest(
    { method: "POST", url: "https://email.ca-central-1.amazonaws.com/v2/email/outbound-emails", headers: {}, body: "{}" },
    { region: "ca-central-1", service: "ses", credentials: { ...credentials, sessionToken: "TOKEN" }, now },
  );
  assert.equal(signed.headers["x-amz-security-token"], "TOKEN");
  assert.match(signed.headers.authorization, /SignedHeaders=host;x-amz-date;x-amz-security-token,/);
  assert.match(signed.canonicalRequest, /^POST\n\/v2\/email\/outbound-emails\n\n/);
});
