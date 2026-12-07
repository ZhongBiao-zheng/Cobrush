export const isRunningHubMedia = (protocol?: string | null) =>
  protocol === 'runninghub-workflow' || protocol === 'runninghub-app';
export const isRunningHubModel = (id?: string | null) => /^runninghub-(wf|app)-/.test(id ?? '');
export const runningHubBilling = '按 RunningHub 实际扣费';
export function runningHubCharge(money?: number | null, coins?: number | null) {
  return [money != null && `账户扣款 ${money}`, coins != null && `${coins} RH 币`].filter(Boolean).join(' · ');
}
