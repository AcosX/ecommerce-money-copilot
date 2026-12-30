"""Small, deterministic helpers for dialogue context and honest offline assistance."""

from __future__ import annotations

import re
from decimal import Decimal
from typing import Any


def dialogue_kind(message: str) -> str:
    text = message.strip().lower().rstrip("！!。？?~～ ")
    if text in {"你好", "您好", "嗨", "hi", "hello", "在吗", "你是谁", "小商", "早上好"}:
        return "greeting"
    if text in {"谢谢", "谢谢你", "好的", "好", "明白了", "收到", "辛苦了", "太好了"}:
        return "acknowledgement"
    if any(
        word in text for word in ("答非所问", "没回答", "无关", "没听懂", "不是这个意思", "机械")
    ):
        return "repair"
    if any(word in text for word in ("焦虑", "好累", "想放弃", "没信心", "压力好大")):
        return "support"
    return "task"


def normalize_history(items: list[dict[str, Any]]) -> list[dict[str, str]]:
    # Never accept client system/developer/tool roles, even on guest requests.
    return [
        {"role": item["role"], "content": str(item.get("text") or item.get("content") or "")[:2000]}
        for item in items[-12:]
        if item.get("role") in ("user", "assistant")
        and isinstance(item.get("text") or item.get("content"), str)
        and str(item.get("text") or item.get("content")).strip()
    ]


_MONEY_FACTORS = {"万": 10_000, "w": 10_000, "千": 1000, "k": 1000, "百": 100, "亿": 100_000_000}
_NUMBER = re.compile(r"-?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?")
_AMBIGUOUS_TAIL = re.compile(
    r"(?!roi)[a-z]|[\d%％万亿千百十元块角刀]|毛(?!利)|分(?!析)"
    r"|美[元金]|欧元|港[元币]|日元|英镑|韩元|泰铢"
    r"|[,，.．、~～至到或/+\-—–]\s*[¥￥]?\s*[\d.,，]",
    re.IGNORECASE,
)


def calculate_unit_roi(message: str) -> dict[str, Any] | None:
    """Read labelled amounts only; budgets, level numbers and days are not prices."""
    # One left-to-right scan consumes complete labels and each amount exactly once.
    labels = {
        "total": r"综合成本|总成本|全部成本",
        "combined": r"快递包材(?:成本|费)?|运费[及和与+、/]包材(?:成本|费)?",
        "shipping": r"运费成本|快递成本|快递费|运费|快递|物流费|包邮成本",
        "packaging": r"包材成本|包装成本|包装费|包材费|包材|包装",
        "cost": r"拿货成本|拿货价|进货价|供货价|采购成本|拿货|进货|成本",
        "price": r"零售价|售价|卖价|定价|卖|售",
        "commission": r"佣金|扣点|平台费率",
    }
    label_pattern = "|".join(f"(?P<{key}>{value})" for key, value in labels.items())
    amount = r"\s*(?:(?:改为|改成|大概|每单|是|为|价|约|：|:)\s*)?[¥￥]?\s*"
    # Consume all numeric groups before validating them, including malformed grouping.
    pattern = (
        rf"(?:{label_pattern}){amount}(?P<number>-?\.?\d+(?:[.,，]\d+)*)"
        r"\s*(?P<scale>[万亿千百kw])?\s*(?P<currency>元|块钱?)?\s*(?P<rate>[%％])?"
    )
    values: dict[str, Decimal] = {}
    commission_is_rate = False
    previous_end = 0
    for match in re.finditer(pattern, message, flags=re.IGNORECASE):
        key = next(key for key in labels if match.group(key) is not None)
        # Do not interpret an unknown qualified cost (e.g. 广告成本) as supply cost.
        if key == "cost" and match.group(key) == "成本" and match.start() != previous_end:
            prefix = message[: match.start()]
            if prefix and re.search(r"[a-zA-Z\u4e00-\u9fff]$", prefix):
                continue
        previous_end = match.end()
        number = match.group("number")
        if "," in number and "，" in number:
            return None
        number = number.replace("，", ",")
        if not _NUMBER.fullmatch(number) or _AMBIGUOUS_TAIL.match(message[previous_end:].lstrip()):
            return None
        scale = (match.group("scale") or "").lower()
        if match.group("rate") and (key != "commission" or scale or match.group("currency")):
            return None
        values[key] = Decimal(number.replace(",", "")) * _MONEY_FACTORS.get(scale, 1)
        if key == "commission":
            commission_is_rate = bool(match.group("rate"))
    price = values.get("price")
    cost = values.get("cost")
    total_given = values.get("total")
    if total_given is not None:
        cost = total_given
    if (
        price is None
        or cost is None
        or not (0 < price <= 1_000_000_000)
        or not (0 <= cost <= 1_000_000_000)
    ):
        return None
    shipping = values.get("shipping")
    packaging = values.get("packaging")
    combined = values.get("combined")
    # A combined total alongside separate components needs clarification.
    if combined is not None and (shipping is not None or packaging is not None):
        return None
    commission = values.get("commission")
    fee = Decimal(0)
    if commission is not None:
        fee = price * commission / 100 if commission_is_rate else commission
    extras = [v for v in (shipping, packaging, combined, commission) if v is not None]
    if any(v < 0 or v > 1_000_000_000 for v in extras):
        return None
    total = (
        cost
        if total_given is not None
        else cost + (shipping or 0) + (packaging or 0) + (combined or 0) + fee
    )
    profit = price - total
    margin = profit / price
    missing = [
        name
        for name, v in (("运费", shipping), ("包材", packaging), ("平台费用", commission))
        if v is None and not (combined is not None and name in ("运费", "包材"))
    ]
    missing += ["广告费", "退货损耗", "税费"]
    if total_given is not None:
        missing = ["需核对综合成本是否含广告费、退货损耗、税费"]
    return {
        "selling_price": float(price),
        "total_cost": float(total),
        "unit_profit": float(round(profit, 2)),
        "gross_margin_pct": float(round(margin * 100, 2)),
        "breakeven_roi": float(round(1 / margin, 2)) if margin > 0 else None,
        "retail_price_yuan": float(price),
        "supply_price_yuan": float(cost),
        "margin_rate_pct": float(round(margin * 100, 2)),
        "missing_costs": missing,
        "cost_breakdown": {"综合成本": float(total)}
        if total_given is not None
        else {
            name: float(value)
            for name, value in (
                ("拿货成本", cost),
                ("运费", shipping),
                ("包材", packaging),
                ("快递包材合计", combined),
                ("平台费用", fee if commission is not None else None),
            )
            if value is not None
        },
        "verdict": ("按提供的综合成本估算，" + missing[0])
        if total_given is not None
        else ("按已提供成本估算，尚未计入" + "、".join(missing)),
    }


def is_calculation_request(message: str) -> bool:
    """Keep open-ended writing, planning and scenario tasks with the model."""
    return bool(re.search(r"(?<!预)算|毛利|利润|roi", message, re.IGNORECASE)) and not any(
        word in message
        for word in (
            "文案",
            "笔记",
            "询价",
            "规划",
            "计划",
            "方案",
            "建议",
            "比较",
            "对比",
            "值不值得",
            "情景",
            "敏感性",
            "假设",
            "预算分配",
            "草稿",
            "保存",
            "审核",
            "写",
            "分析",
            "选品",
            "上架",
            "推广",
            "投放",
        )
    )


def calculation_reply(calculation: dict[str, Any]) -> str:
    """Render money from validated tool output, without model-invented scenarios."""
    rows = [
        "按你提供的数据核算：",
        "",
        "| 项目 | 金额 |",
        "| --- | ---: |",
        f"| 售价 | {calculation['selling_price']:.2f} 元 |",
    ]
    rows.extend(
        f"| {name} | {value:.2f} 元 |" for name, value in calculation["cost_breakdown"].items()
    )
    rows.extend(
        [
            f"| 已知成本合计 | {calculation['total_cost']:.2f} 元 |",
            f"| 每单差额（按已知成本） | {calculation['unit_profit']:.2f} 元 |",
            f"| 毛利率（按已知成本） | {calculation['gross_margin_pct']:.2f}% |",
        ]
    )
    if calculation["breakeven_roi"] is not None:
        rows.extend(
            [
                f"| 保本 ROI（按已知成本） | {calculation['breakeven_roi']:.2f} |",
                "",
                "保本 ROI = 售价 ÷ 每单差额，广告 ROI 指广告带来的销售额 ÷ 广告支出。"
                "这条保本线只基于目前已知成本，补齐其他费用后需要重新计算，超过它仍不保证盈利。",
            ]
        )
    else:
        rows.extend(["", "按已知成本已无正毛利，增加广告投放无法保本。"])
    rows.extend(
        [
            "",
            "待补充或核对：" + "、".join(calculation["missing_costs"]) + "。",
            "以上差额不是净利润。预算是周转资金，不作为售价或单件成本。"
            "把缺失费用补齐后，我们再核算；不会代入未提供的退货率或广告费。",
        ]
    )
    return "\n".join(rows)


def offline_reply(
    message: str,
    *,
    kind: str,
    conversation: list[dict[str, str]],
    citations: list[dict[str, Any]],
    level_guide: dict[str, Any],
) -> str:
    if kind == "greeting":
        return (
            "我在，我是小商，陪你把开店的想法一步步做出来。"
            "选方向、比较商品、写文案或看数据都可以。你现在最想解决哪件事？"
        )
    if kind == "acknowledgement":
        return "好，需要时随时叫我。也可以把刚才那一步的结果发来，我们接着看。"
    if kind == "repair":
        previous = [m["content"] for m in conversation if m["role"] == "user"]
        subject = f"你上一条问的是「{previous[-1][:90]}」。" if previous else ""
        return (
            subject + "刚才的回复没有对上你的问题。目前智能对话暂不可用；我会保留上下文。"
            "可以稍后重试，或先告诉我你希望拿到结论、具体步骤还是一份文案。"
        )
    if kind == "support":
        return (
            "先缓一缓，不用一次解决所有事。是预算压力、一直没订单，还是不知道下一步做什么？"
            "挑最困扰的一件说，我们先把它拆成今天能做的小事。"
        )
    if any(w in message for w in ("没流量", "没订单", "卖不出去", "没人买")):
        return (
            "先看看顾客卡在哪一步：曝光少，看流量来源；有人看到却不点，看封面和标题；"
            "有人点进却不买，再查价格、详情和评价。把同一时间段的曝光、点击、订单数发给我，"
            "先定位最值得改的一环。"
        )
    if any(w in message for w in ("下一步", "怎么开始", "从哪里开始", "拆成", "先做什么")):
        return (
            f"先做一件事：{level_guide['checklist'][0]}。"
            "把你已有的材料或卡住的地方发给我，我帮你继续拆成可操作的步骤。"
        )
    if (
        citations
        and any(
            w in message
            for w in (
                "怎么",
                "如何",
                "什么",
                "哪些",
                "区别",
                "多少",
                "限制",
                "步骤",
                "教程",
                "规则",
                "挂载",
            )
        )
        and not any(w in message for w in ("帮我写", "写一", "文案", "计划", "哪一步"))
    ):
        hit = citations[0]
        points = [str(p).strip() for p in hit.get("key_points", []) if str(p).strip()]
        guidance = "；".join(points[:2]) if points else str(hit.get("summary") or "")[:220]
        return (
            "智能对话暂不可用，先给你相关资料中的操作要点："
            + guidance
            + f"。参考《{hit['title']}》。你已经做到哪一步，具体卡在哪里？"
        )
    return (
        "目前智能对话暂不可用，也没有检索到足够相关的资料，我还不能可靠地回答这个问题。"
        "这条消息和前文会保留供本次对话继续使用，可以稍后重试。"
    )
