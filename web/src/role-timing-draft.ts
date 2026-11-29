export type RoleTimingInput = { start: string; end: string };
export type RoleTimingDraft = Map<string, RoleTimingInput>;

export function roleTimingPayload(draft: RoleTimingDraft) {
  return {roles: [...draft].map(([roleName, input]) => {
    const startText=input.start.trim(), endText=input.end.trim();
    if (!endText) return {roleName, relativeTiming:null};
    const start=Number(startText || '0'), end=Number(endText);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
        || end<=start || end-start>1440) {
      throw new Error(`${roleName}：请填写整数分钟，结束须晚于开始，时段不超过24小时；开始默认0，结束留空表示完整航班时间。`);
    }
    return {roleName, relativeTiming:{anchor:'arrival', offsetMinutes:start, durationMinutes:end-start}};
  })};
}
