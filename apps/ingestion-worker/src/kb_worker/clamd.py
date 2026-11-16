"""clamd INSTREAM 客户端 —— 用于 ZIP 展开条目 / 邮件附件的逐文件扫描。

与 TS 侧 lib/clamd.ts 同协议（INSTREAM，chunk 32KB，服务端终止符空 chunk）。
不可达/超时抛 ClamdUnavailableError：调用方必须 fail closed，不得跳过扫描。
"""
from __future__ import annotations

import socket
import struct

CHUNK_SIZE = 32 * 1024


class ClamdUnavailableError(RuntimeError):
    pass


class ClamdInfectedError(RuntimeError):
    def __init__(self, signature: str) -> None:
        super().__init__(f"clamd 检出恶意内容: {signature}")
        self.signature = signature


def clamd_scan_bytes(
    host: str, port: int, data: bytes, timeout_ms: int = 120_000
) -> str | None:
    """返回恶意签名（无恶意返回 None）；引擎不可用抛 ClamdUnavailableError。"""
    try:
        with socket.create_connection((host, port), timeout=timeout_ms / 1000.0) as sock:
            sock.settimeout(timeout_ms / 1000.0)
            sock.sendall(b"zINSTREAM\0")
            for i in range(0, len(data), CHUNK_SIZE):
                chunk = data[i : i + CHUNK_SIZE]
                sock.sendall(struct.pack("!I", len(chunk)) + chunk)
            sock.sendall(struct.pack("!I", 0))
            response = b""
            while not response.endswith(b"\0"):
                part = sock.recv(4096)
                if not part:
                    break
                response += part
    except OSError as err:
        raise ClamdUnavailableError(f"clamd 不可用: {err}") from err

    message = response.rstrip(b"\0").decode("utf-8", "replace").strip()
    if message.startswith("stream:"):
        message = message[len("stream:"):]
    message = message.strip()
    if message == "OK":
        return None
    # 感染响应格式："<签名> FOUND"（签名在前）
    if message.upper().endswith("FOUND"):
        return message[: -len("FOUND")].strip()
    if message.startswith("INSTREAM size limit exceeded"):
        raise ClamdUnavailableError(message)
    raise ClamdUnavailableError(f"clamd 异常响应: {message[:200]}")
