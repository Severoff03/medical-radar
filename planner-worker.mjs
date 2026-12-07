import { planVisits } from './planner.mjs';

self.addEventListener('message', event => {
  try {
    const input = event.data;
    const result = planVisits(input);
    const alternatives = input.sameAddressBranches ?? [];
    if (!result.visits.length && alternatives.length && input.groups.some(group => alternatives.includes(group.branch))) {
      const alternate = planVisits({ ...input, branches: [...input.branches, ...alternatives] });
      if (alternate.visits.length) {
        result.sameAddress = {
          branches: [...new Set(alternate.visits.map(visit => visit.branch).filter(id => alternatives.includes(id)))],
          count: alternate.visits.length,
          days: alternate.days,
        };
      }
    }
    self.postMessage({ result });
  } catch {
    self.postMessage({ error: 'Не удалось рассчитать план. Проверьте исходные данные.' });
  }
});
