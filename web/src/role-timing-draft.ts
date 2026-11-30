export type RoleTimingInput = { start: string; end: string; roleName?: string; flightNo?: string; inherit?: boolean };
export type RoleTimingDraft = Map<string, RoleTimingInput>;

export function roleTimingPayload(draft: RoleTimingDraft) {
  return {roles: [...draft].map(([key, input]) => {
    const roleName=input.roleName ?? key;
    const scope=input.flightNo ? {flightNo:input.flightNo} : {};
    if (input.inherit) return {roleName,...scope,relativeTiming:null,inherit:true};
    const startText=input.start.trim(), endText=input.end.trim();
    if (!endText) return {roleName,...scope,relativeTiming:null};
    const start=Number(startText || '0'), end=Number(endText);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
        || end<=start || end-start>1440) {
      throw new Error(`${roleName}：请填写整数分钟，结束须晚于开始，时段不超过24小时；开始默认0，结束留空表示完整航班时间。`);
    }
    return {roleName,...scope,relativeTiming:{anchor:'arrival', offsetMinutes:start, durationMinutes:end-start}};
  })};
}
