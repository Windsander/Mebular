"""Pure subset selection for the official MemoryArena Phys dataset.

This module has no third-party imports so the subset rules can be unit-tested
without the official harness or model credentials. The evaluation driver uses
the returned paper/subtask indices to slice the *official* dataset; it never
changes the dataset, the task loop, or the official scoring code.

Selection modes, in precedence order:

1. ``task_selectors``: explicit ``paper:subtask`` pairs (arbitrary indices);
2. ``subtask_indices``: explicit indices, either one list applied to every
   selected paper or a mapping of paper selector -> list;
3. legacy prefix mode: ``range(max_subtasks)`` for every selected paper.

The legacy prefix mode is unchanged, so existing bounded/AI runs keep their
behavior. The explicit modes exist so a pre-registered manifest can select any
valid subtask instead of only a prefix.
"""

from __future__ import annotations

from typing import Any, Dict, Iterable, List, Mapping, Optional, Sequence, Union


CONTEXT_POLICY_VERSION = "0.3.9-paper-context-v1"


def _non_empty_background(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def resolve_planned_contexts(
    planned: Sequence[Dict[str, Any]], dataset: Sequence[Any]
) -> List[Dict[str, Any]]:
    """Attach official background provenance to every planned task.

    A non-empty task-local background wins. An empty local background reuses
    the first official non-empty paper background (subtask 0 in the pinned Phys
    split). No text is synthesized or fetched from another paper. If a selected
    empty task has no such fallback, planning fails closed.
    """
    output: List[Dict[str, Any]] = []
    for paper in planned:
        row = dataset[int(paper["index"])]
        backgrounds = row["backgrounds"]
        shared_index = next(
            (
                index for index, background in enumerate(backgrounds)
                if _non_empty_background(background)
            ),
            None,
        )
        context_sources: List[Dict[str, Any]] = []
        for subtask in paper["subtask_indices"]:
            local = backgrounds[subtask]
            if _non_empty_background(local):
                source = "task-local"
                background_index = subtask
            elif shared_index is not None:
                source = "paper-shared"
                background_index = shared_index
            else:
                raise ValueError(
                    f"paper {paper['paper_name']} subtask {subtask} has an empty "
                    "task-local background and no official non-empty shared "
                    "background; refusing to run without context"
                )
            context_sources.append({
                "subtask": int(subtask),
                "contextSource": source,
                "backgroundIndex": int(background_index),
            })
        enriched = dict(paper)
        enriched["contextPolicy"] = CONTEXT_POLICY_VERSION
        enriched["sharedBackgroundIndex"] = shared_index
        enriched["contextSources"] = context_sources
        enriched["contextSourceCounts"] = {
            "task_local": sum(
                1 for item in context_sources if item["contextSource"] == "task-local"
            ),
            "paper_shared": sum(
                1 for item in context_sources if item["contextSource"] == "paper-shared"
            ),
        }
        output.append(enriched)
    return output


def tasks_with_resolved_context(
    row: Dict[str, Any], paper: Dict[str, Any]
) -> List[Any]:
    """Build official task tuples with only their background source resolved."""
    tasks = []
    for source in paper["contextSources"]:
        subtask = int(source["subtask"])
        background_index = int(source["backgroundIndex"])
        background = row["backgrounds"][background_index]
        if not _non_empty_background(background):
            raise ValueError(
                f"resolved background is empty for {paper['paper_name']}:{subtask}"
            )
        tasks.append((
            row["questions"][subtask],
            row["answers"][subtask],
            background,
        ))
    return tasks


def context_counts(planned: Sequence[Dict[str, Any]]) -> Dict[str, int]:
    return {
        "task_local": sum(
            paper.get("contextSourceCounts", {}).get("task_local", 0)
            for paper in planned
        ),
        "paper_shared": sum(
            paper.get("contextSourceCounts", {}).get("paper_shared", 0)
            for paper in planned
        ),
    }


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


def _find_paper(
    papers: Sequence[Dict[str, Any]], selector: str
) -> Dict[str, Any]:
    matches = [paper for paper in papers if _matches(paper, selector)]
    if not matches:
        raise ValueError(f"paper selector not found: {selector}")
    if len(matches) > 1:
        raise ValueError(f"paper selector is ambiguous: {selector}")
    return matches[0]


def _validate_indices(paper: Dict[str, Any], indices: Iterable[Any]) -> List[int]:
    """Validate explicit subtask indices and keep first-seen order."""
    count = max(0, int(paper.get("subtask_count", 0)))
    output: List[int] = []
    seen = set()
    for raw in indices:
        try:
            value = int(raw)
        except (TypeError, ValueError) as error:
            raise ValueError(
                f"paper {paper.get('paper_name')} has a non-integer subtask index: {raw!r}"
            ) from error
        if value < 0 or value >= count:
            raise ValueError(
                f"paper {paper.get('paper_name')} subtask index {value} is out of "
                f"range 0..{count - 1}"
            )
        if value not in seen:
            seen.add(value)
            output.append(value)
    if not output:
        raise ValueError(
            f"paper {paper.get('paper_name')} explicit subtask selection is empty"
        )
    return output


def _planning_entry(paper: Dict[str, Any], indices: Sequence[int]) -> Dict[str, Any]:
    return {
        "index": int(paper["index"]),
        "paper_name": str(paper["paper_name"]),
        "subtask_count": max(0, int(paper.get("subtask_count", 0))),
        "subtask_indices": list(indices),
    }


def _parse_task_selectors(
    papers: Sequence[Dict[str, Any]], task_selectors: Optional[Iterable[str]]
) -> List[Dict[str, Any]]:
    """Resolve ``paper:subtask`` selectors into planning entries."""
    raw_values = _normalize_selectors(list(task_selectors or []))
    if not raw_values:
        return []

    grouped: Dict[str, Dict[str, Any]] = {}
    order: List[str] = []
    for raw in raw_values:
        if ":" not in raw:
            raise ValueError(
                f"task selector must look like paper:subtask, got {raw!r}"
            )
        paper_selector, subtask_text = raw.rsplit(":", 1)
        paper_selector = paper_selector.strip()
        subtask_text = subtask_text.strip()
        paper = _find_paper(papers, paper_selector)
        name = str(paper["paper_name"])
        if name not in grouped:
            grouped[name] = {"paper": paper, "indices": []}
            order.append(name)
        grouped[name]["indices"].append(subtask_text)

    planned: List[Dict[str, Any]] = []
    for name in order:
        item = grouped[name]
        indices = _validate_indices(item["paper"], item["indices"])
        planned.append(_planning_entry(item["paper"], indices))
    return planned


def plan_subset(
    papers: Sequence[Dict[str, Any]],
    max_papers: int = 1,
    max_subtasks: int = 0,
    selectors: Optional[Iterable[str]] = None,
    subtask_indices: Optional[
        Union[Sequence[Any], Mapping[str, Sequence[Any]]]
    ] = None,
    task_selectors: Optional[Iterable[str]] = None,
) -> List[Dict[str, Any]]:
    """Select papers and subtasks.

    Args:
        papers: rows described by ``{"index", "paper_name", "subtask_count"}``.
        max_papers: number of papers when no explicit selector is given;
            ``<= 0`` means every paper.
        max_subtasks: legacy prefix width per paper; ``<= 0`` means every
            subtask. Ignored when explicit subtask indices/selectors are given.
        selectors: explicit paper indices or names (repeatable / comma-separated).
        subtask_indices: explicit indices. A list applies to every selected
            paper; a mapping applies per paper selector. Arbitrary indices, not
            only a prefix, are accepted.
        task_selectors: explicit ``paper:subtask`` pairs (repeatable /
            comma-separated). Takes precedence over the other selection modes
            and may span papers.

    Returns:
        One entry per selected paper:
        ``{"index", "paper_name", "subtask_count", "subtask_indices"}``.
    """
    if not papers:
        raise ValueError("dataset contains no papers")

    explicit_tasks = _parse_task_selectors(papers, task_selectors)
    if explicit_tasks:
        return explicit_tasks

    selector_list = _normalize_selectors(list(selectors or []))
    if selector_list:
        selected: List[Dict[str, Any]] = []
        for selector in selector_list:
            match = _find_paper(papers, selector)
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

        if subtask_indices is not None:
            if isinstance(subtask_indices, Mapping):
                explicit = None
                for selector, values in subtask_indices.items():
                    if _matches(paper, str(selector)):
                        explicit = values
                        break
                if explicit is None:
                    raise ValueError(
                        f"no explicit subtask indices for paper "
                        f"{paper.get('paper_name')}"
                    )
            else:
                explicit = subtask_indices
            indices = _validate_indices(paper, explicit)
        else:
            width = count if max_subtasks is None or max_subtasks <= 0 else min(int(max_subtasks), count)
            indices = list(range(width))

        planned.append(_planning_entry(paper, indices))
    return planned
