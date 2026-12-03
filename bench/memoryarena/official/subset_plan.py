"""Pure subset selection for the official MemoryArena Phys dataset.

This module has no third-party imports so the subset rules can be unit-tested
without the official harness or model credentials. The evaluation driver uses
the returned paper/subtask indices to slice the *official* dataset; it never
changes the dataset, the task loop, or the official scoring code.
"""

from __future__ import annotations

from typing import Any, Dict, Iterable, List, Optional, Sequence


def _normalize_selectors(selectors: Optional[Sequence[str]]) -> List[str]:
    if not selectors:
        return []
    output: List[str] = []
    for entry in selectors:
        for piece in str(entry).split(","):
            value = piece.strip()
            if value:
                output.append(value)
    return output


def _matches(paper: Dict[str, Any], selector: str) -> bool:
    name = str(paper.get("paper_name", ""))
    index = paper.get("index")
    return selector == name or selector == str(index)


def plan_subset(
    papers: Sequence[Dict[str, Any]],
    max_papers: int = 1,
    max_subtasks: int = 0,
    selectors: Optional[Iterable[str]] = None,
) -> List[Dict[str, Any]]:
    """Select papers and a bounded prefix of each paper's subtasks.

    Args:
        papers: rows described by ``{"index", "paper_name", "subtask_count"}``.
        max_papers: number of papers when no explicit selector is given;
            ``<= 0`` means every paper.
        max_subtasks: subtasks per paper; ``<= 0`` means every subtask.
        selectors: explicit paper indices or names (repeatable / comma-separated).

    Returns:
        One entry per selected paper:
        ``{"index", "paper_name", "subtask_count", "subtask_indices"}``.
    """
    if not papers:
        raise ValueError("dataset contains no papers")

    selector_list = _normalize_selectors(list(selectors or []))
    if selector_list:
        selected: List[Dict[str, Any]] = []
        for selector in selector_list:
            matches = [paper for paper in papers if _matches(paper, selector)]
            if not matches:
                raise ValueError(f"paper selector not found: {selector}")
            for match in matches:
                if match not in selected:
                    selected.append(match)
    else:
        limit = len(papers) if max_papers is None or max_papers <= 0 else min(int(max_papers), len(papers))
        selected = list(papers[:limit])

    if not selected:
        raise ValueError("subset selection is empty")

    planned: List[Dict[str, Any]] = []
    for paper in selected:
        count = max(0, int(paper.get("subtask_count", 0)))
        if count == 0:
            raise ValueError(f"paper {paper.get('paper_name')} has no subtasks")
        width = count if max_subtasks is None or max_subtasks <= 0 else min(int(max_subtasks), count)
        planned.append({
            "index": int(paper["index"]),
            "paper_name": str(paper["paper_name"]),
            "subtask_count": count,
            "subtask_indices": list(range(width)),
        })
    return planned
