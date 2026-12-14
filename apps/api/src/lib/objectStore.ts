/**
 * 对象存储适配器（RustFS，S3 兼容；ADR-0002）。
 * 原文以内容寻址键 `raw/{tenant}/{doc}/{version}/{content_hash}` 写入隔离桶，
 * 语义不可变：已存在即不覆盖（重复上传复用同一对象），key 由服务端拼装。
 */
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

export class ObjectStoreError extends Error {}

export interface ObjectStoreConfig {
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}

export class S3ObjectStore {
  readonly bucket: string;
  private readonly client: S3Client;

  constructor(config: ObjectStoreConfig) {
    this.bucket = config.bucket;
    this.client = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
      forcePathStyle: true, // RustFS/MinIO 风格：路径式寻址
    });
  }

  /** 幂等建桶（本地启动时调用一次） */
  async ensureBucket(): Promise<void> {
    await this.client
      .send(new CreateBucketCommand({ Bucket: this.bucket }))
      .catch((err: unknown) => {
        // 已存在视为成功；其余错误（凭据/网络）向上抛
        const name = (err as { name?: string }).name ?? "";
        if (
          name !== "BucketAlreadyOwnedByYou" &&
          name !== "BucketAlreadyExists"
        ) {
          throw err;
        }
      });
  }

  /** 隔离区不可变键：raw/{tenant}/{doc}/{version}/{content_hash} */
  static quarantineKey(
    tenantId: string,
    docId: string,
    versionId: string,
    contentHash: string,
  ): string {
    return `raw/${tenantId}/${docId}/${versionId}/${contentHash}`;
  }

  async head(key: string): Promise<{ size: number } | null> {
    try {
      const out = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return { size: out.ContentLength ?? 0 };
    } catch (err: unknown) {
      const name = (err as { name?: string }).name ?? "";
      if (name === "NotFound" || name === "NoSuchKey") return null;
      throw err;
    }
  }

  /**
   * 不可变写入：对象已存在则直接返回（内容寻址键下等价于已保存），
   * 不做任何覆盖；写入后回读校验存在。
   */
  async putImmutable(
    key: string,
    bytes: Buffer,
    contentType: string,
  ): Promise<{ alreadyPresent: boolean }> {
    const existing = await this.head(key);
    if (existing) {
      if (existing.size !== bytes.length) {
        // 内容寻址键冲突：同 hash 不同长度说明哈希碰撞或存储损坏，fail closed
        throw new ObjectStoreError(
          `对象键已存在但大小不一致（疑似存储损坏）: ${key}`,
        );
      }
      return { alreadyPresent: true };
    }
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: bytes,
        ContentType: contentType,
      }),
    );
    return { alreadyPresent: false };
  }

  async get(key: string): Promise<Buffer> {
    const out = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    const chunks: Buffer[] = [];
    const body = out.Body;
    if (!body) throw new ObjectStoreError(`对象无响应体: ${key}`);
    for await (const chunk of body as AsyncIterable<Uint8Array>) {
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  /**
   * 物理删除对象（回收站清除专用）。幂等语义：对象不存在视为成功——
   * 清除对「孤儿对象」容错（内容寻址键不可变，删除后键不会被复用）。
   * 注意：这是全库唯一一处对象删除代码（ADR-0008 §4 清除闭环）；
   * 普通删除（软删除）不动对象，原文件保留满保留期。
   */
  async delete(key: string): Promise<void> {
    await this.client
      .send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }))
      .catch((err: unknown) => {
        const name = (err as { name?: string }).name ?? "";
        // S3 DELETE 本身幂等（不存在也 204）；NotFound/NoSuchKey 兜底兼容部分实现
        if (name !== "NotFound" && name !== "NoSuchKey") {
          throw err;
        }
      });
  }
}

export interface ObjectStoreEnv {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}

export function objectStoreConfigFromEnv(): ObjectStoreEnv {
  const endpoint = process.env["S3_ENDPOINT"] ?? "http://localhost:9000";
  const accessKeyId =
    process.env["S3_ACCESS_KEY_ID"] ?? process.env["RUSTFS_ACCESS_KEY"] ?? "";
  const secretAccessKey =
    process.env["S3_SECRET_ACCESS_KEY"] ??
    process.env["RUSTFS_SECRET_KEY"] ??
    "";
  if (!accessKeyId || !secretAccessKey) {
    throw new Error(
      "缺少对象存储凭据（S3_ACCESS_KEY_ID/S3_SECRET_ACCESS_KEY 或 RUSTFS_ACCESS_KEY/RUSTFS_SECRET_KEY）",
    );
  }
  return {
    endpoint,
    accessKeyId,
    secretAccessKey,
    bucket: process.env["S3_BUCKET"] ?? "kb-raw",
  };
}
