/**
 * Step 12 恢复演练 · RustFS 对象恢复验证。
 * 用备份 rustfs.tgz 起一个一次性 RustFS 容器（独立卷），对比：
 *  - 恢复实例的对象数 == 生产实例对象数（ListObjectsV2 全量翻页）
 *  - 抽样对象字节一致（GET 对比 sha256）
 */
import { createHash } from "node:crypto";
import {
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { loadEnvFile } from "../lib/env.js";

loadEnvFile();

const args = process.argv.slice(2);
function arg(name: string): string {
  const i = args.indexOf(`--${name}`);
  if (i === -1 || !args[i + 1]) throw new Error(`缺少 --${name}`);
  return args[i + 1]!;
}

const prodEndpoint = arg("prod");
const drillEndpoint = arg("drill");
const accessKeyId =
  process.env["S3_ACCESS_KEY_ID"] ?? process.env["RUSTFS_ACCESS_KEY"] ?? "";
const secretAccessKey =
  process.env["S3_SECRET_ACCESS_KEY"] ?? process.env["RUSTFS_SECRET_KEY"] ?? "";
const bucket = process.env["S3_BUCKET"] ?? "kb-raw";
if (!accessKeyId || !secretAccessKey) throw new Error("缺少对象存储凭据");

function client(endpoint: string): S3Client {
  return new S3Client({
    endpoint,
    region: process.env["S3_REGION"] ?? "us-east-1",
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true,
  });
}

async function listAll(c: S3Client): Promise<string[]> {
  const keys: string[] = [];
  let token: string | undefined;
  do {
    const res = await c.send(
      new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token }),
    );
    for (const o of res.Contents ?? []) {
      if (o.Key) keys.push(o.Key);
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return keys;
}

async function getHash(c: S3Client, key: string): Promise<string> {
  const res = await c.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const body = await res.Body!.transformToByteArray();
  return createHash("sha256").update(body).digest("hex");
}

async function main(): Promise<void> {
  const prod = client(prodEndpoint);
  const drill = client(drillEndpoint);
  const [prodKeys, drillKeys] = await Promise.all([
    listAll(prod),
    listAll(drill),
  ]);
  console.log(
    `[drill-s3] 生产对象 ${prodKeys.length}，恢复对象 ${drillKeys.length}`,
  );
  const missing = prodKeys.filter((k) => !drillKeys.includes(k));
  if (missing.length > 0) {
    throw new Error(`恢复缺 ${missing.length} 个对象（首个 ${missing[0]}）`);
  }
  const sample = prodKeys.slice(0, 5);
  for (const key of sample) {
    const [a, b] = await Promise.all([getHash(prod, key), getHash(drill, key)]);
    if (a !== b) throw new Error(`对象字节不一致: ${key}`);
  }
  console.log(`[drill-s3] 抽样字节一致（${sample.length} 个）✓`);
}

void main().catch((err) => {
  console.error(err instanceof Error ? err.stack : err);
  process.exit(1);
});
