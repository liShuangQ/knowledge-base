"""ingestion-worker 主循环：认领 parse_version 任务并执行。

与 TS API 执行器共用同一张 job 表、同一套认领协议（FOR UPDATE SKIP LOCKED
+ 类型过滤），双方按 job_type 分工、互不争抢。日志只输出 id/状态/原因码，
任何原文内容、块文本不得进入日志（硬规则 8）。
"""
from __future__ import annotations

import logging
import signal
import sys
import time
import uuid

import psycopg

from .config import WorkerConfig, load_config
from .jobs import claim_jobs, complete_job, fail_job, reclaim_stale_jobs
from .parsers import ParseContext
from .pipeline import run_parse_version
from .store import ObjectStore

logger = logging.getLogger("kb-worker")

WORKER_ID = f"worker-{uuid.uuid4().hex[:8]}"


def setup_logging(level: str = "INFO") -> None:
    logging.basicConfig(
        level=getattr(logging, level.upper(), logging.INFO),
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
        stream=sys.stdout,
    )


def run_once(
    conn: psycopg.Connection,
    config: WorkerConfig,
    store: ObjectStore,
    worker_id: str = WORKER_ID,
) -> int:
    """执行一轮：回收僵尸锁 → 认领 → 逐个处理。返回处理数（测试可直调）。"""
    reclaimed = reclaim_stale_jobs(conn, config.stale_job_seconds)
    if reclaimed:
        logger.info("回收僵尸任务锁 %d 个", reclaimed)
    jobs = claim_jobs(conn, worker_id, config.batch_size, config.job_types)
    for job in jobs:
        if job.job_type != "parse_version":  # 类型过滤冗余防御
            fail_job(conn, job, f"worker 不处理该类型: {job.job_type}")
            continue
        try:
            run_parse_version(conn, config, store, job)
            complete_job(conn, job.id)
        except Exception as err:  # noqa: BLE001 —— 单任务失败不终止执行器
            logger.warning("任务 %s 失败: %s", job.id, str(err)[:300])
            status = fail_job(conn, job, str(err))
            if status == "dead":
                logger.error("任务 %s 进入死信: %s", job.id, str(err)[:300])
    return len(jobs)


def main() -> int:
    setup_logging(logging.getLevelName(logging.INFO))
    config = load_config()
    store = ObjectStore(
        endpoint=config.s3_endpoint,
        access_key=config.s3_access_key,
        secret_key=config.s3_secret_access_key,
        bucket=config.s3_bucket,
        region=config.s3_region,
    )
    # 预热解析上下文（OCR 引擎可用性只记录，不可用也不退出：扫描件会进复核）
    ctx = ParseContext(config=config)
    logger.info("worker 启动 id=%s ocr=%s vision=%s job_types=%s",
                WORKER_ID, ctx.ocr.name, ctx.vision.name,
                ",".join(config.job_types))

    stopped = False

    def _stop(signum, _frame):
        nonlocal stopped
        stopped = True
        logger.info("收到信号 %s，准备退出", signum)

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)

    conn = psycopg.connect(config.database_url, autocommit=True)
    try:
        while not stopped:
            try:
                n = run_once(conn, config, store)
                if n == 0:
                    time.sleep(config.poll_interval_ms / 1000.0)
            except psycopg.OperationalError:
                logger.warning("数据库连接异常，5 秒后重连")
                time.sleep(5)
                try:
                    conn.close()
                except Exception:
                    pass
                conn = psycopg.connect(config.database_url, autocommit=True)
            except Exception:  # noqa: BLE001 —— 主循环不因单轮异常退出
                logger.exception("执行轮异常（继续运行）")
                time.sleep(2)
    finally:
        try:
            conn.close()
        except Exception:
            pass
    logger.info("worker 退出 id=%s", WORKER_ID)
    return 0


if __name__ == "__main__":
    sys.exit(main())
