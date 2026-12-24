"""精排常驻 daemon 线程（修复 Windows 停机崩溃 0xC000071C）。

⚠️ 回归锁：服务端的预热和推理**不能**再走 `asyncio.to_thread` ——
   Windows 上 asyncio 默认线程池里加载过 torch/CUDA 的工作线程在停机回收时，
   会让进程在 ntdll 里以 `0xC000071C` 崩溃（实测每次 Ctrl+C 必现）。
   所以两者都必须跑在永不退出的 daemon 线程上。
"""

from __future__ import annotations

import threading

from app.graph.state import Chunk
from app.retrieval import reranker


def _chunk(cid: str) -> Chunk:
    return Chunk(chunk_id=cid, text="t")


async def test_preload_async_runs_on_daemon_worker(monkeypatch):
    seen: dict = {}

    def fake_preload() -> bool:
        t = threading.current_thread()
        seen["name"] = t.name
        seen["daemon"] = t.daemon
        seen["main"] = t is threading.main_thread()
        return True

    monkeypatch.setattr(reranker, "preload", fake_preload)

    assert await reranker.preload_async() is True
    assert seen["name"].startswith("reranker-torch-")
    assert seen["daemon"] is True
    assert seen["main"] is False


async def test_rerank_runs_on_daemon_worker(monkeypatch):
    seen: dict = {}

    def fake_sync(query, chunks, *, top_k=None):
        t = threading.current_thread()
        seen["name"] = t.name
        seen["daemon"] = t.daemon
        return reranker.RerankResult(
            chunks=chunks[:1], confidence=0.9, degraded=False)

    monkeypatch.setattr(reranker, "rerank_sync", fake_sync)

    result = await reranker.rerank("q", [_chunk("c1"), _chunk("c2")])
    assert [c.chunk_id for c in result.chunks] == ["c1"]
    assert seen["name"].startswith("reranker-torch-")
    assert seen["daemon"] is True


async def test_worker_exception_propagates(monkeypatch):
    def boom(*args, **kwargs):
        raise RuntimeError("boom")

    monkeypatch.setattr(reranker, "rerank_sync", boom)

    try:
        await reranker.rerank("q", [_chunk("c1")])
    except RuntimeError as exc:
        assert "boom" in str(exc)
    else:
        raise AssertionError("工作线程里的异常应当传回事件循环")
