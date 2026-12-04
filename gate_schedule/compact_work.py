"""Compile the final, optional minute-based improvement into the existing CP model."""
from .domain import member_available, member_flight_participation, member_work_minutes, task_work_interval, work_time_segments


def compact_objectives(model, scenario, variables, participation, baseline):
    selected = {(a.member_id, a.task_id) for a in baseline}
    unknown = {t.id for t in scenario.tasks if task_work_interval(t) is None}
    frozen_people = {a.member_id for a in baseline if a.task_id in unknown}
    people = [m for m in scenario.members if member_available(m) and not m.team_leader
              and m.id not in frozen_people]
    targets = {m.id for m in people}
    flight_counts = member_flight_participation(scenario, baseline)
    # Preserve actual duties, flight participation counts, and every task's coverage.
    # This is an improvement boundary, never a new business validity rule.
    for member in scenario.members:
        choices = [v for (mid, _), v in variables.items() if mid == member.id]
        model.add(sum(choices) == sum(mid == member.id for mid, tid in selected))
        model.add(sum(v for (mid, _), v in participation.items() if mid == member.id) == len(flight_counts[member.id]))
    for task in scenario.tasks:
        model.add(sum(v for (mid, tid), v in variables.items() if tid == task.id)
                  == sum(tid == task.id for mid, tid in selected))
    for key, value in variables.items():
        if key[0] not in targets or key[1] in unknown:
            model.add(value == int(key in selected))

    intervals = [task_work_interval(t) for t in scenario.tasks if task_work_interval(t) is not None]
    if not people or not intervals:
        return ()
    origin = min(a for a, b in intervals)
    horizon = max(b for a, b in intervals) - origin
    spans, waits = [], []
    for member in people:
        tasks = [t for t in scenario.tasks if (member.id, t.id) in variables and t.id not in unknown]
        if not tasks:
            continue
        choices = {t.id: variables[member.id, t.id] for t in tasks}
        present = model.new_bool_var(f'compact_present_{member.id}')
        model.add_max_equality(present, list(choices.values()))
        first = model.new_int_var(0, horizon, f'compact_first_{member.id}')
        last = model.new_int_var(0, horizon, f'compact_last_{member.id}')
        model.add_min_equality(first, [horizon-(horizon-(t.start-origin))*choices[t.id] for t in tasks])
        model.add_max_equality(last, [(t.end-origin)*choices[t.id] for t in tasks])
        span = model.new_int_var(0, horizon, f'compact_span_{member.id}')
        model.add(span == last-first+horizon*(1-present))
        busy = []
        for index, (start, end, ids) in enumerate(work_time_segments(tasks)):
            occupied = model.new_bool_var(f'compact_busy_{member.id}_{index}')
            model.add_max_equality(occupied, [choices[key] for key in ids])
            busy.append((end-start)*occupied)
        spans.append(span)
        waits.append(span-sum(busy))
    if not spans:
        return ()
    longest = model.new_int_var(0, horizon, 'compact_longest_span')
    model.add_max_equality(longest, spans)
    metrics = member_work_minutes(scenario, baseline)
    before = [metrics[m.id] for m in people]
    objectives = (longest, sum(spans), sum(waits))
    bounds = (max(s for s,w in before), sum(s for s,w in before), sum(w for s,w in before))
    for cost, bound in zip(objectives, bounds):
        model.add(cost <= bound)
    return objectives
