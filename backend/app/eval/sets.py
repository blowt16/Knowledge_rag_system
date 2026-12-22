"""评测集与用例的读写（§3.6 / §5.1 / §5.2）。

本文件分两半：
  - **序列化**（导出/导入）—— 命令行 `tools/eval_set_io.py` 与界面的
    「导出评测集」按钮**共用这一份**。两边各写一份迟早会漂，导出的文件就对不上了。
  - **增删改查** —— 评测集与用例的列表/分页/筛选/搜索等。

⚠️ 一个评测集 = **一个 json 文件**，不是目录。

⚠️ 磁盘**不是运行时存储，是导出落脚点**：界面上新建/改用例只写库，
   磁盘上不落东西；只有手动跑一次导出命令（或点一次导出按钮），文件才会被写出来。
   为什么不让文件当存储：界面要分页/筛选/搜索（文件得全读全解析）、历史报告靠外键
   引用用例（文件没有外键）、评测正在跑时改文件行为无法定义、后端多进程同写会打架。
"""

from __future__ import annotations

import json
import logging
import re
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import asyncpg

logger = logging.getLogger(__name__)

#: 导出文件的格式版本。将来加字段时靠它区分「老文件」。
EXPORT_VERSION = 1

#: 用例在导出文件里的**字段全集**。
#:
#: ⚠️ **字段必须列全，一个都不能省。** 90 条老题里 **15 条多轮题靠 `turns`**、
#:    受限题靠 `visible_roles`、A 组指标靠 `expected_route` / `should_clarify`。
#:    漏字段 = 这份「题库的 git 存档」**静默损坏**，而且 round-trip 测试还测不出来
#:    （导入按字段写入，缺的列保持原值，看起来"没丢"）。
CASE_FIELDS = (
    "id", "question", "ground_truth", "case_type", "suite",
    "expected_doc_ids", "expected_chunk_ids", "turns", "visible_roles",
    "expected_route", "should_clarify",
    "source", "in_eval", "note",
    "source_document_id", "source_chunk_id", "source_page", "source_snippet",
)

#: 这些列在库里是 JSONB，写进去要先序列化
_JSONB_FIELDS = frozenset({"expected_doc_ids", "expected_chunk_ids", "turns", "visible_roles"})

#: 文件名里必须换掉的字符：Windows 上非法，`/` `\` 还会变成目录分隔符，
#: 换行会让 `Content-Disposition` 头断行（§5.1）。
_UNSAFE_FILENAME = re.compile(r'[/\\:*?"<>|\r\n\t]')


class SetNotFound(LookupError):
    """评测集不存在 —— 接口层译成 404。"""


class SetNameTaken(ValueError):
    """评测集重名 —— 接口层译成 409（`name` 是 UNIQUE）。"""


def safe_filename(name: str) -> str:
    """把评测集名变成安全的文件名/下载名。

    ⚠️ 逐字符替换成 `_`，不是删掉 —— 删掉会让「售后/问题」与「售后问题」
       撞成同一个文件名，导出两个集就互相覆盖。
    """
    cleaned = _UNSAFE_FILENAME.sub("_", name or "").strip()
    return cleaned or "评测集"


def _loads(value: Any) -> Any:
    """asyncpg 把 JSONB 读成 str；已经是 Python 对象时原样返回。"""
    if isinstance(value, str):
        try:
            return json.loads(value)
        except ValueError:
            return None
    return value


def serialize_set(set_row: dict, cases: list[dict], *,
                  exported_at: str | None = None) -> dict:
    """把评测集与它的用例序列化成导出文件的内容（§3.6）。

    **纯函数** —— 命令行与界面走同一条路，差别只在出口：
    CLI 写进 `backend/eval_sets/`，界面走 HTTP 让浏览器存到本地。
    """
    return {
        "version": EXPORT_VERSION,
        "set": {
            "name": set_row["name"],
            "description": set_row.get("description"),
        },
        "exported_at": exported_at or datetime.now(timezone.utc)
                                             .isoformat(timespec="seconds")
                                             .replace("+00:00", "Z"),
        "cases": [
            {field: _loads(case.get(field)) if field in _JSONB_FIELDS
                    else case.get(field)
             for field in CASE_FIELDS}
            for case in cases
        ],
    }


async def export_payload(conn, name: str) -> dict:
    """按**名字**导出评测集（界面下拉里选中的就是名字）。"""
    row = await conn.fetchrow(
        "SELECT id, name, description FROM eval_sets WHERE name = $1", name)
    if row is None:
        raise SetNotFound(name)
    cases = await conn.fetch(
        "SELECT * FROM eval_cases WHERE set_id = $1 ORDER BY id", row["id"])
    return serialize_set(dict(row), [dict(c) for c in cases])


def write_export_file(payload: dict, out_dir: Path) -> Path:
    """把导出内容写成一个 json 文件，返回落盘路径。"""
    out_dir.mkdir(parents=True, exist_ok=True)
    path = out_dir / f"{safe_filename(payload['set']['name'])}.json"
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    return path


async def import_payload(conn, payload: dict) -> dict:
    """把导出文件的内容写回库（§3.6 的导入语义）。

    写死的三条，别有歧义：
      - **按 `id` upsert，只写文件里出现的列**，缺的列保持库中原值
      - `set` 按 `name` 找；**找不到就新建**
      - 可重复跑（幂等）
    """
    set_info = payload.get("set") or {}
    name = (set_info.get("name") or "").strip()
    if not name:
        raise ValueError("导出文件里没有 `set.name`")

    row = await conn.fetchrow("SELECT id FROM eval_sets WHERE name = $1", name)
    set_created = row is None
    if set_created:
        set_id = uuid.uuid4().hex
        await conn.execute(
            "INSERT INTO eval_sets (id, name, description) VALUES ($1,$2,$3)",
            set_id, name, set_info.get("description"))
    else:
        set_id = row["id"]
        if "description" in set_info:
            await conn.execute(
                "UPDATE eval_sets SET description = $2, updated_at = now() WHERE id = $1",
                set_id, set_info.get("description"))

    created = updated = 0
    for case in payload.get("cases") or []:
        cols = [f for f in CASE_FIELDS if f in case]
        if "id" not in cols:
            raise ValueError("用例缺 `id`，无法 upsert")
        # ⚠️ **不要自己 `json.dumps`**：`db.py` 给每条连接注册了 jsonb 编解码器
        #    （`encoder=json.dumps`），传 Python 的 list/dict 就对了。再 dumps 一次
        #    是**双重编码** —— 落库的是 JSON 字符串 `"[\"x\"]"` 而不是数组 `["x"]`，
        #    `jsonb_typeof` 是 `string`。读方每处都写了 `json.loads` 兜底，
        #    所以界面看着正常，坏的是**库里的数据本身**与任何直接读库的人。
        values = [case[f] for f in cols]
        exists = await conn.fetchval("SELECT 1 FROM eval_cases WHERE id = $1", case["id"])
        # `set_id` 总是跟着文件走：用例在导出后可能被搬到了别的集
        insert_cols = cols + ["set_id"]
        params = values + [set_id]
        placeholders = ", ".join(f"${i}" for i in range(1, len(params) + 1))
        # ⚠️ 冲突分支**不含 `set_id`**：导入是「把这份存档写成事实」，
        #    归属由文件决定，所以它进 INSERT 分支就够了 —— 但若该行已存在于
        #    **别的**集，我们仍要把它搬过来，故单独 UPDATE 一次。
        await conn.execute(
            f"""INSERT INTO eval_cases ({', '.join(insert_cols)})
                VALUES ({placeholders})
                ON CONFLICT (id) DO UPDATE SET
                  {', '.join(f'{c} = EXCLUDED.{c}' for c in cols if c != 'id')}""",
            *params)
        if exists:
            updated += 1
            await conn.execute("UPDATE eval_cases SET set_id = $2 WHERE id = $1",
                               case["id"], set_id)
        else:
            created += 1

    return {"set_created": set_created, "set_id": set_id,
            "created": created, "updated": updated}


async def import_file(conn, path: Path) -> dict:
    """从磁盘上的 json 文件导入。"""
    payload = json.loads(Path(path).read_text(encoding="utf-8"))
    return await import_payload(conn, payload)


# ============================================================
# 增删改查（§5.1 / §5.2）
# ============================================================

#: 全站分页上限（§4.3.1.1）
MAX_PAGE_SIZE = 100

#: `PATCH /cases/{id}` 允许改的列（§5.2）。
#: ⚠️ `source` / `set_id` / `source_*` **不在内** —— 改了就没有「来源」可言了。
#: `turns` 只对多轮题允许改；改它会同步 `question` 并把用例级 `ground_truth` 置空。
EDITABLE_CASE_FIELDS = frozenset({"question", "ground_truth", "in_eval", "note", "turns"})


class CaseNotFound(LookupError):
    """用例不存在 —— 接口层译成 404。"""


class SetBusy(RuntimeError):
    """有 run 正在跑这个集 —— 接口层译成 409。"""


async def list_sets(conn) -> list[dict]:
    """评测集列表，每个带**全部**用例数。

    ⚠️ 数的是**全部**用例，不是只数 `in_eval=true` 的（§11.3-4）：
       它与界面上的行数对得上，用户才不会以为丢了数据。
    """
    rows = await conn.fetch(
        """SELECT s.id, s.name, s.description, s.created_at, s.updated_at,
                  (SELECT count(*) FROM eval_cases c WHERE c.set_id = s.id) AS case_count,
                  (SELECT count(*) FROM eval_cases c
                    WHERE c.set_id = s.id AND c.in_eval) AS in_eval_count,
                  (SELECT COALESCE(SUM(
                              CASE WHEN jsonb_typeof(c.turns) = 'array'
                                   THEN jsonb_array_length(c.turns) ELSE 1 END), 0)
                     FROM eval_cases c
                    WHERE c.set_id = s.id AND c.in_eval) AS total_turns
             FROM eval_sets s ORDER BY s.created_at, s.name""")
    return [dict(r) for r in rows]


async def create_set(conn, name: str, description: str | None = None,
                     created_by: str | None = None) -> dict:
    name = (name or "").strip()
    if not name:
        raise ValueError("评测集名不能为空")
    if await conn.fetchval("SELECT 1 FROM eval_sets WHERE name = $1", name):
        raise SetNameTaken(name)
    set_id = uuid.uuid4().hex
    try:
        row = await conn.fetchrow(
            """INSERT INTO eval_sets (id, name, description, created_by)
               VALUES ($1,$2,$3,$4) RETURNING *""",
            set_id, name, description, created_by)
    except asyncpg.UniqueViolationError:        # 并发下先查到没有、插入时撞上
        raise SetNameTaken(name) from None
    return dict(row)


async def update_set(conn, set_id: str, *, name: str | None = None,
                     description: str | None = None) -> dict:
    row = await conn.fetchrow("SELECT * FROM eval_sets WHERE id = $1", set_id)
    if row is None:
        raise SetNotFound(set_id)
    sets_ = []
    params: list[Any] = [set_id]
    if name is not None:
        name = name.strip()
        if not name:
            raise ValueError("评测集名不能为空")
        if await conn.fetchval("SELECT 1 FROM eval_sets WHERE name = $1 AND id <> $2",
                               name, set_id):
            raise SetNameTaken(name)
        params.append(name)
        sets_.append(f"name = ${len(params)}")
    if description is not None:
        params.append(description)
        sets_.append(f"description = ${len(params)}")
    if not sets_:
        return dict(row)
    sets_.append("updated_at = now()")
    try:
        row = await conn.fetchrow(
            f"UPDATE eval_sets SET {', '.join(sets_)} WHERE id = $1 RETURNING *", *params)
    except asyncpg.UniqueViolationError:
        raise SetNameTaken(name or "") from None
    return dict(row)


async def _running_runs(conn) -> list[dict]:
    """所有跑着的轮次。系统本来就「一次只允许一轮」，最多一行，检查很轻。"""
    rows = await conn.fetch(
        "SELECT id, set_id FROM eval_runs WHERE status IN ('pending','running')")
    return [dict(r) for r in rows]


async def guard_delete(conn, set_id: str | None) -> None:
    """跑测期间的删除守卫（§5.5）。

    `runner.py` 开工时把题**一次性读进内存**再逐题跑。若跑到一半有人删了它要用的
    用例，最后落库时 `case_id` 指向已不存在的行 → 外键报错 → **整轮 failed、GPU 白烧**。

    ⚠️ **两种轮次都要挡，不能只按 `set_id` 查：**
      - 跑**某个集**的轮次（批量评测页）→ 只挡那个集，删别的集不受影响；
      - **`suite` 路径**的轮次（消融对比页 / CI / `run_ablation.py`）`set_id` 是空的，
        而 `suite='full'` 选的是**全表**用例 —— 它不认评测集，所以
        **删任何一个集、任何一条用例都可能把它搞挂**，这些轮次必须挡住全部删除。
    """
    for run in await _running_runs(conn):
        if run["set_id"] is None:
            raise SetBusy(
                f"有评测正在跑（run {run['id'][:8]}，走的是全量/校准题集），"
                "它可能用到任何一条用例 —— 等它结束再删")
        if set_id is not None and run["set_id"] == set_id:
            raise SetBusy(f"该评测集正在被评测使用（run {run['id'][:8]}）")


async def delete_set(conn, set_id: str) -> None:
    """删评测集，**连带它的用例**（`set_id` 外键是 CASCADE）。

    历史 run 不受影响 —— 它的 `set_name` 是快照，`set_id` 置空（决策 14）。
    """
    await guard_delete(conn, set_id)
    result = await conn.execute("DELETE FROM eval_sets WHERE id = $1", set_id)
    if result.endswith(" 0"):
        raise SetNotFound(set_id)


async def running_run_id(conn, set_id: str) -> str | None:
    """有没有 run 正在跑这个集 —— 界面拿它给按钮加提示语用。"""
    return await conn.fetchval(
        "SELECT id FROM eval_runs WHERE set_id = $1 AND status IN ('pending','running')",
        set_id)


async def list_cases(conn, set_id: str, *, source: str | None = None,
                     q: str | None = None, page: int = 1,
                     page_size: int = 20) -> dict:
    """用例列表：分页 + 按来源筛选 + 按问题搜索（**都走后端**，不前端过滤）。"""
    page = max(1, int(page or 1))
    page_size = max(1, min(MAX_PAGE_SIZE, int(page_size or 20)))

    where = ["set_id = $1"]
    params: list[Any] = [set_id]
    if source:
        params.append(source)
        where.append(f"source = ${len(params)}")
    if q:
        params.append(f"%{q}%")
        # 多轮题的后续轮问题只在 turns 里；只搜 question 会漏掉它们。
        # 参数已绑定，turns::text 不会拼接用户输入。
        where.append(f"(question ILIKE ${len(params)} OR turns::text ILIKE ${len(params)})")
    clause = " AND ".join(where)

    total = await conn.fetchval(f"SELECT count(*) FROM eval_cases WHERE {clause}", *params)
    rows = await conn.fetch(
        f"""SELECT * FROM eval_cases WHERE {clause}
            ORDER BY created_at DESC, id LIMIT ${len(params) + 1} OFFSET ${len(params) + 2}""",
        *params, page_size, (page - 1) * page_size)

    return {"items": [_case_out(dict(r)) for r in rows], "total": total,
            "page": page, "page_size": page_size}


def _case_out(row: dict) -> dict:
    """把 JSONB 列解成 Python 对象再往外给。"""
    for field in _JSONB_FIELDS:
        row[field] = _loads(row.get(field))
    # ⚠️ 单轮用例的 turns 在库里是 SQL NULL（见 001_init.sql：「单轮为 NULL」），
    #   而 EvalCaseDetail.turns 是 `list[EvalTurn] = []` —— Pydantic v2 只对
    #   **缺省的键**用默认值，显式传 None 会判 `list_type` 校验失败。
    #   2026-12-22 实测：122 条单轮用例打开「编辑用例」全部 500。对外统一给 []。
    row["turns"] = _loads(row.get("turns")) or []
    turns = row["turns"]
    row["turn_count"] = len(turns) if isinstance(turns, list) else 0
    return row


def _clean_turns(turns) -> list[dict]:
    """结构校验：至少 2 轮、每轮问题非空。答案允许为空（前端只提示）。"""
    if not isinstance(turns, list) or len(turns) < 2:
        raise ValueError("多轮用例至少需要 2 轮")
    out: list[dict] = []
    for i, turn in enumerate(turns, start=1):
        data = turn.model_dump(mode="json") if hasattr(turn, "model_dump") else dict(turn)
        question = str(data.get("question") or "").strip()
        if not question:
            raise ValueError(f"第 {i} 轮问题不能为空")
        data["question"] = question
        out.append(data)
    return out


async def create_case(conn, set_id: str, *, question: str | None = None,
                      ground_truth: str | None = None, in_eval: bool = True,
                      note: str | None = None, case_type: str = "factual",
                      turns=None) -> dict:
    """手工录入一条用例（§5.2）。

    - 单轮：`case_type='factual'`，`question` 必填，不能带 `turns`。
    - 多轮：`case_type='multi_turn'`，`question` 由 `turns[0]` 派生，
      用例级 `ground_truth` 写 `NULL`（每轮答案只在 `turns` 里）。

    ⚠️ `expected_doc_ids` **留空** —— 弹窗没这一项。代价是这道题的
       `recall_at_k` / `mrr` 恒为空（`None`，不是 0），**不参与均值**（§7.6）。
    """
    if case_type == "multi_turn":
        turns = _clean_turns(turns)
        question = turns[0]["question"]
        ground_truth = None
    else:
        if turns:
            raise ValueError("单轮用例不能带 turns")
        question = (question or "").strip()
        if not question:
            raise ValueError("问题不能为空")
        case_type = "factual"
    if not await conn.fetchval("SELECT 1 FROM eval_sets WHERE id = $1", set_id):
        raise SetNotFound(set_id)

    row = await conn.fetchrow(
        """INSERT INTO eval_cases
             (id, set_id, question, ground_truth, case_type, suite, turns,
              source, in_eval, note, expected_doc_ids)
           VALUES ($1,$2,$3,$4,$5,'full',$6,'manual',$7,$8,NULL)
           RETURNING *""",
        uuid.uuid4().hex, set_id, question, ground_truth, case_type,
        turns, in_eval, note)
    return _case_out(dict(row))


async def get_case(conn, case_id: str) -> dict:
    row = await conn.fetchrow("SELECT * FROM eval_cases WHERE id = $1", case_id)
    if row is None:
        raise CaseNotFound(case_id)
    return _case_out(dict(row))


async def update_case(conn, case_id: str, **fields) -> dict:
    """改一条用例。**只有 `EDITABLE_CASE_FIELDS` 里的列会被写**，其余静默忽略。

    - 单轮题不能改 `turns`；多轮题不能单独改 `question`（由 `turns[0]` 决定）。
    - 改多轮题的 `turns` 时同步 `question`，并把用例级 `ground_truth` 置空。
    """
    row = await conn.fetchrow("SELECT * FROM eval_cases WHERE id = $1", case_id)
    if row is None:
        raise CaseNotFound(case_id)
    existing_type = row["case_type"]

    # ⚠️ **不用 `v is not None` 过滤。** 调用方（`PATCH /cases/{id}`）走的是
    #    `model_dump(exclude_unset=True)`：键在就代表「要写这个值」，显式的
    #    `null` 是**清空**的意思。原来把 `None` 当「没传」丢掉，结果是用户在界面上
    #    删光「标准答案」再保存 → 200 + 「已保存」，而库里一个字都没变。
    edits = {k: v for k, v in fields.items() if k in EDITABLE_CASE_FIELDS}

    if "turns" in edits:
        if existing_type != "multi_turn":
            raise ValueError("单轮用例不能改 turns")
        cleaned = _clean_turns(edits["turns"])
        edits["turns"] = cleaned
        edits["question"] = cleaned[0]["question"]
        edits["ground_truth"] = None
    elif existing_type == "multi_turn" and "question" in edits:
        raise ValueError("多轮用例的问题由 turns[0] 决定，请改 turns")
    elif existing_type == "multi_turn" and "ground_truth" in edits:
        # 多轮题的答案只放 turns；用例级这一列始终 NULL
        edits["ground_truth"] = None

    if "question" in edits:
        # `question` 是 NOT NULL，也是这道题唯一不能空的东西
        if edits["question"] is None:
            raise ValueError("问题不能为空")
        edits["question"] = str(edits["question"]).strip()
        if not edits["question"]:
            raise ValueError("问题不能为空")
    if not edits:
        return _case_out(dict(row))

    params: list[Any] = [case_id]
    pieces = []
    for key, value in edits.items():
        params.append(value)
        pieces.append(f"{key} = ${len(params)}")
    row = await conn.fetchrow(
        f"UPDATE eval_cases SET {', '.join(pieces)} WHERE id = $1 RETURNING *", *params)
    return _case_out(dict(row))


async def delete_case(conn, case_id: str) -> None:
    """删用例。**历史结果保留**，只是 `case_id` 置空（外键 ON DELETE SET NULL）。"""
    row = await conn.fetchrow("SELECT set_id FROM eval_cases WHERE id = $1", case_id)
    if row is None:
        raise CaseNotFound(case_id)
    # ⚠️ 守卫不能只看「这条用例所属的集有没有在跑」—— `suite` 路径的轮次
    #    `set_id` 是空的，却会选中全表用例（见 `guard_delete`）。
    await guard_delete(conn, row["set_id"])
    await conn.execute("DELETE FROM eval_cases WHERE id = $1", case_id)


# ---- 来源片段与高亮 --------------------------------------------------

_WHITESPACE = re.compile(r"\s")


def locate_highlight(snippet: str | None, answer: str | None) -> list[int] | None:
    """标准答案在 `snippet` 里的字符区间 `[start, end)`（**end 不含**）。

    ⚠️ **不能直接 `snippet.find(ground_truth)`。** 生成期的校验是
       `app/eval/generate.py::squeeze()` —— **去掉空白与标点之后**再比子串。
       原因是规范化正文里有 PDF 提取留下的硬换行
       （`…提出申请并经\\n\\n学院审核同意后送达；`），模型复述时自然写成一行。
       所以标准答案在原文里**往往不是逐字连续子串**，`find()` 会经常返回 -1，
       界面上就永远没有高亮。

       正确做法：**按去空白口径定位，再把区间映射回原文偏移**
       （记录每个非空白字符对应的原文下标，比对成功后取首尾映射回去）。
       这里刻意**只去空白、不去标点**：高亮要映射回原文偏移，宁可不高亮，
       也不高亮错位置（生成期更宽松，所以少数带标点变体的答案可能不高亮）。

    对不上返回 `None` —— 那往往是**文档更新过了**，正是这个功能要暴露的（§8.3）。
    """
    if not snippet or not answer:
        return None
    squeezed: list[str] = []
    offsets: list[int] = []
    for i, ch in enumerate(snippet):
        if not _WHITESPACE.match(ch):
            squeezed.append(ch)
            offsets.append(i)
    target = _WHITESPACE.sub("", answer)
    if not target:
        return None
    pos = "".join(squeezed).find(target)
    if pos < 0:
        return None
    return [offsets[pos], offsets[pos + len(target) - 1] + 1]


async def case_source(conn, case_id: str) -> dict:
    """「核对标准答案」弹窗吃的数据（§5.2 / §6.5）。"""
    row = await conn.fetchrow(
        """SELECT c.*, d.title AS source_document_title
             FROM eval_cases c
             LEFT JOIN documents d ON d.id = c.source_document_id
            WHERE c.id = $1""", case_id)
    if row is None:
        raise CaseNotFound(case_id)
    row = dict(row)
    snippet = row.get("source_snippet")
    turns = _loads(row.get("turns")) or []
    return {
        "question": row["question"],
        "ground_truth": row.get("ground_truth"),
        "source_document_id": row.get("source_document_id"),
        "source_document_title": row.get("source_document_title"),
        "source_chunk_id": row.get("source_chunk_id"),
        "source_page": row.get("source_page"),
        "source_snippet": snippet,
        "highlight": locate_highlight(snippet, row.get("ground_truth")),
        "turns": turns,
        "turn_highlights": [
            locate_highlight(snippet, (t or {}).get("ground_truth"))
            for t in turns
        ],
    }
