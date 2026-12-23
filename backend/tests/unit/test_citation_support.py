"""引用支持度字面校验（§4.2）。

事故形状：一句话来自《06》，却被挂到《02》的编号上。
这里的测试不碰 LLM，只验规则本身：支持句不误标、错编号角标提示、
全部不支持才整句置灰、偏移能原样切出句子。
"""

from __future__ import annotations

import pytest

from app.graph.nodes.citation_support import (
    check_citation_support, content_units, normalize,
)
from app.graph.state import Chunk


def _chunk(cid: str, text: str, *, name: str = "文档",
           document_id: str | None = None, chunk_index: int = 0) -> Chunk:
    return Chunk(chunk_id=cid, text=text, document_id=document_id or cid,
                 document_name=name, chunk_index=chunk_index)


ACCIDENT = "专科起点本科的毕（结）业证书中注明“专科起点本科学习”[1][2]。"
DOC06 = "第三十五条 专科起点本科的毕（结）业证书中注明“专科起点本科学习”。"
DOC02 = "第二章 学位授予条件。本科毕业生符合条件者授予学士学位。"


def test_accident_sentence_is_unsupported_by_wrong_document():
    claims, markers, supported = check_citation_support(ACCIDENT, [_chunk("c1", DOC02)])
    assert [c.sentence for c in claims] == [ACCIDENT]
    assert claims[0].unsupported_markers == [1]
    assert [m.marker for m in markers] == [1]
    assert supported == 0


def test_same_sentence_is_supported_by_its_own_document():
    claims, markers, supported = check_citation_support(ACCIDENT, [_chunk("c1", DOC06)])
    assert claims == [] and markers == [] and supported == 1


def test_pdf_line_wrap_is_normalized():
    """原文“专\\n科起点本科学习”必须和一行写法视为同一句。"""
    wrapped = "第三十五条 专科起点本科的毕（结）业证书中注明“专\n科起点本科学习”。"
    claims, markers, supported = check_citation_support(ACCIDENT, [_chunk("c1", wrapped)])
    assert claims == [] and markers == [] and supported == 1


def test_number_mismatch_is_reported():
    answer = "免修成绩按 90 分记录[1]。"
    got, markers, _ = check_citation_support(
        answer, [_chunk("c1", "免修成绩按 85 分记录。")])
    assert got[0].reason == "number_mismatch"
    assert markers[0].reason == "number_mismatch"


def test_short_sentence_is_not_judged():
    """内容单元少于 3 个 → 不判，避免误标。"""
    answer = "AB 12[1]。"
    assert len(content_units(answer)) < 3
    claims, markers, supported = check_citation_support(answer, [_chunk("c1", DOC02)])
    assert claims == [] and markers == [] and supported == 0


def test_number_from_another_clause_does_not_flag_earlier_marker():
    """分号隔开的多分句：数字属于后一分句的引用，不应把前一分句的引用判成数字不符。

    真实形状：一句里 `[1]` 引用条件原文、`[2]` 引用“（学分绩）达到70”，
    70 只在片段 2 里。整句判定会把 [1] 判成 number_mismatch → 角标误标。
    """
    answer = "条件：遵纪守法，品行端正[1]；课程学习水平与综合评价指标（学分绩）达到70[2]。"
    got, markers, supported = check_citation_support(answer, [
        _chunk("c1", "条件：遵纪守法，品行端正。"),
        _chunk("c2", "课程学习水平与综合评价指标（学分绩）达到70。"),
    ])
    assert got == []
    assert markers == []
    assert supported == 2


def test_number_in_same_clause_still_flagged():
    """同一分句内的数字对不上，仍要判 number_mismatch。"""
    answer = "课程学习水平与综合评价指标（学分绩）达到70[1]。"
    got, markers, _ = check_citation_support(
        answer, [_chunk("c1", "课程学习水平与综合评价指标（学分绩）达到75。")])
    assert got[0].reason == "number_mismatch"
    assert markers[0].reason == "number_mismatch"


def test_document_number_year_is_not_stripped_as_marker():
    """文档编号「桂电教[2019]36号」里的年份不是角标，剥掉会让数字切分与原文不一致。"""
    answer = ("免修成绩参照《退役复学学生免修成绩认定办法》"
              "桂电教[2019]36号执行，免修成绩为85分[1]。")
    chunk = ("免修成绩参照《退役复学学生免修成绩认定办法》"
             "桂电教[2019]36 号执行，免修成绩为85 分。")
    got, markers, supported = check_citation_support(answer, [_chunk("c1", chunk)])
    assert got == []
    assert markers == []
    assert supported == 1


def test_number_in_another_cited_chunk_is_not_flagged():
    """同一分句引用两段、数字各在一段：按被引片段并集校验，不能互判缺失。"""
    answer = "免修成绩为85分[1]，课程成绩按60分记录[2]。"
    got, markers, supported = check_citation_support(answer, [
        _chunk("c1", "免修成绩为85分。"),
        _chunk("c2", "课程成绩按60分记录。"),
    ])
    assert got == []
    assert markers == []
    assert supported == 1


def test_version_year_is_not_a_number_mismatch():
    """「（2025 年修订）」是版本元数据，后面的页码不重复标题，不能判数字不符。"""
    answer = "《某某实施细则（2025 年修订）》规定，学分绩达到70[1]。"
    chunk = "第四条 课程学习水平与综合评价指标（学分绩）达到70。"
    got, markers, supported = check_citation_support(answer, [_chunk("c1", chunk)])
    assert got == []
    assert markers == []
    assert supported == 1


def test_partial_support_flags_only_the_bad_marker():
    answer = "转专业需要提交申请表[1][2]。"
    got, markers, supported = check_citation_support(answer, [
        _chunk("c1", "转专业需要提交申请表。"),
        _chunk("c2", DOC02),
    ])
    assert got == []
    assert supported == 1
    assert [m.marker for m in markers] == [2]


def test_sentence_split_across_adjacent_chunks_does_not_flag_tail_marker():
    """句子跨相邻片段（前段「…发挥其」/ 后段「专长的；」）：[2] 是续接，不应标角标。"""
    answer = "- 对其它专业确有兴趣和专长，转入新专业更能发挥其专长 [1][2]。"
    got, markers, supported = check_citation_support(answer, [
        _chunk("d:0", "（一）对其它专业确有兴趣和专长，转入新专业更能发挥其",
               document_id="d", chunk_index=0),
        _chunk("d:1", "专长的；（二）第十四条 针对下列情况……",
               document_id="d", chunk_index=1),
    ])
    assert got == []
    assert markers == []
    assert supported == 1


def test_overview_article_spanning_adjacent_chunks_does_not_flag_marker():
    """概述句引用的第十三条跨两个相邻片段，[2] 载有后半条；句子已由 [1] 支撑。"""
    answer = ("申请转专业需先满足基本要求，并符合第十三条所列情形之一，"
              "同时不属于第十二条规定的禁止情形 [1][2]。")
    got, markers, supported = check_citation_support(answer, [
        _chunk("d:0",
               "第十一条 申请转专业的学生应遵守宪法、法律、法规。"
               "第十二条 有下列情形之一的学生，不予申请转专业。"
               "第十三条 具备转专业基本要求，符合下列情况之一的学生，可以申请转专业：",
               document_id="d", chunk_index=0),
        _chunk("d:1",
               "（一）对其它专业确有兴趣和专长，转入新专业更能发挥其专长。"
               "第十四条 针对下列情况，转专业有相应的规定。",
               document_id="d", chunk_index=1),
    ])
    assert got == []
    assert markers == []
    assert supported == 1


def test_non_adjacent_chunk_in_same_document_is_still_flagged():
    """同文档但不相邻的片段不能借「续接」豁免：未支撑就该标角标。"""
    answer = "转专业需要提交申请表[1][2]。"
    got, markers, supported = check_citation_support(answer, [
        _chunk("d:0", "转专业需要提交申请表。", document_id="d", chunk_index=0),
        _chunk("d:5", DOC02, document_id="d", chunk_index=5),
    ])
    assert got == []
    assert supported == 1
    assert [m.marker for m in markers] == [2]


def test_all_unsupported_marks_the_sentence():
    answer = "转专业需要提交申请表[1][2]。"
    got, markers, supported = check_citation_support(answer, [
        _chunk("c1", DOC02), _chunk("c2", DOC06),
    ])
    assert [c.sentence for c in got] == [answer]
    assert got[0].unsupported_markers == [1, 2]
    assert [m.marker for m in markers] == [1, 2]
    assert supported == 0


def test_offsets_slice_the_original_sentence():
    answer = "\n 转专业需要提交申请表[1]。"
    got, _, _ = check_citation_support(answer, [_chunk("c1", DOC02)])
    claim = got[0]
    assert answer[claim.char_start:claim.char_end] == claim.sentence


def test_units_and_normalization():
    assert normalize("ＡＢＣ，１２3\n") == "ABC123"
    units = content_units("转专业申请2025年")
    assert "转专" in units and "2025" in units


# ---- 2026-12-23：真实 qa_logs 里 number_mismatch 多来自文档元数据/数字粘连 ----
# 20/28 条句子级标红的 reason 是 number_mismatch，失败数字绝大多数是文号
# （桂电学2019-24号 → 201924）、印发日期、版本字样或文件名 —— 它们不是需要
# 正文片段重复的事实数字。

def test_document_number_is_metadata_not_a_factual_number():
    """「桂电学2019-24号」是文档元数据，正文片段不会重复它 —— 不能判数字不符。"""
    answer = "《本科生管理规定》（桂电学2019-24号）规定，学生应当遵守学校管理制度[1]。"
    got, markers, supported = check_citation_support(
        answer, [_chunk("c1", "第三十条 学生应当遵守学校管理制度。")])
    assert got == [] and markers == [] and supported == 1


def test_revision_year_without_nian_and_issue_date_are_metadata():
    """「2026修订」「2025年12月22日印发」都是元数据，不该要求片段里有这些数字。"""
    answer = ("《学生奖励管理办法》（2026修订，2025年12月22日印发）规定，"
              "体测成绩达到70分可参评优秀学生奖学金[1]。")
    chunk = "优秀学生奖学金评选条件：测评学年体测成绩达到70分及以上。"
    got, markers, supported = check_citation_support(answer, [_chunk("c1", chunk)])
    assert got == [] and markers == [] and supported == 1


def test_filename_metadata_numbers_are_ignored():
    """引用文件名里的编号/版本数字（12_…_2025修订_桂电2025-30号）不是事实数字。"""
    answer = ("依据《12_第二课堂成绩单制度实施办法_2025修订_桂电2025-30号》，"
              "院级活动参考学分为1分/次[1]。")
    chunk = "院级示范团日活动展示者参考学分为1分/次。"
    got, markers, supported = check_citation_support(answer, [_chunk("c1", chunk)])
    assert got == [] and markers == [] and supported == 1


def test_separated_numbers_compare_per_token():
    """「（2-4）」归一化后不能粘成「24」再去和「第2至第4」比。"""
    answer = "可申请认定“大学英语”（2-4）课程[1]。"
    chunk = "可申请认定“大学英语”第2至第4学期课程。"
    got, markers, supported = check_citation_support(answer, [_chunk("c1", chunk)])
    assert got == [] and markers == [] and supported == 1


@pytest.mark.parametrize("prefix", ["1. ", "1、", "2) ", "（1）", "(2) "])
def test_numbered_list_prefix_is_not_a_factual_number(prefix):
    """列表序号「1.」「1、」「（1）」不是句子里的数字，不能触发 number_mismatch。"""
    answer = f"{prefix}学生应当遵守学校管理制度[1]。"
    got, markers, supported = check_citation_support(
        answer, [_chunk("c1", "第三十条 学生应当遵守学校管理制度。")])
    assert got == [] and markers == [] and supported == 1


def test_metadata_exemption_does_not_hide_real_number_error():
    """放宽元数据数字后，正文里的真实数字对不上仍要判 number_mismatch。"""
    answer = "《本科生管理规定》（桂电学2019-24号）规定，免修成绩按90分记录[1]。"
    got, markers, _ = check_citation_support(
        answer, [_chunk("c1", "第三十二条 免修成绩按85分记录。")])
    assert got[0].reason == "number_mismatch"
    assert markers[0].reason == "number_mismatch"
