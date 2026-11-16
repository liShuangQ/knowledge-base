"""对象存储访问（RustFS，S3 兼容；只读下载原文）。"""
from __future__ import annotations

import boto3
from botocore.config import Config


class ObjectStore:
    def __init__(
        self,
        *,
        endpoint: str,
        access_key: str,
        secret_key: str,
        bucket: str,
        region: str = "us-east-1",
    ) -> None:
        self.bucket = bucket
        self._client = boto3.client(
            "s3",
            endpoint_url=endpoint,
            region_name=region,
            aws_access_key_id=access_key,
            aws_secret_access_key=secret_key,
            config=Config(signature_version="s3v4", retries={"max_attempts": 3}),
            # RustFS/MinIO 风格：路径式寻址（与 TS 侧 forcePathStyle 一致）
        )

    def get(self, key: str) -> bytes:
        resp = self._client.get_object(Bucket=self.bucket, Key=key)
        body = resp["Body"].read()
        return bytes(body)
