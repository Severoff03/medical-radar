const moscow = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function clinicNow(date = new Date()) {
  const [day, clock] = moscow.format(date).split(' ');
  return { day, minute: parseTime(clock) };
}

export function addDays(day, offset) {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

export function weekDay(day) {
  return (new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7;
}

export function parseTime(value) {
  if (!/^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(value)) return NaN;
  const [hour, minute] = value.split(':').map(Number);
  return hour * 60 + minute;
}

export function clock(minutes) {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

export function addInterval(intervals, from, to) {
  const merged = [];
  for (const item of [...intervals, [from, to]].sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && last[1] >= item[0]) last[1] = Math.max(last[1], item[1]);
    else merged.push([...item]);
  }
  return merged;
}

export function parseSlots(text) {
  const entries = [];
  const errors = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!line.trim()) return;
    const match = line.trim().match(/^(\d{4}-\d\d-\d\d|\d{1,2}\.\d{1,2}\.\d{4})[\s,;]+(.+)$/);
    const parts = match?.[1].split('.');
    const day = parts?.length === 3
      ? `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`
      : match?.[1];
    const date = new Date(`${day}T12:00:00Z`);
    const time = match?.[2].trim().split(/[\s,;]+/).map(parseTime);
    if (!day || Number.isNaN(+date) || date.toISOString().slice(0, 10) !== day || time.some(Number.isNaN)) {
      errors.push(index + 1);
      return;
    }
    entries.push(...time.map(start => ({ day, start })));
  });
  const unique = new Map(entries.map(entry => [`${entry.day}/${entry.start}`, entry]));
  return { entries: [...unique.values()], errors };
}

const normalize = value => value.toLocaleLowerCase('ru').replaceAll('ё', 'е').trim().replace(/\s+/g, ' ');
export const MAX_VISIT_GAP = 40;
export const DEFAULT_EXPERIENCE = 2;
export const DEFAULT_RATING = 4.8;
export const FALLBACK_RATING = 4.7;

function score(count, days, largestDay, relaxed, waiting, dateCost) {
  return [-count, days, -largestDay, relaxed, waiting, dateCost];
}

function compare(left, right) {
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

export function planVisits({ requests, groups, branches, availability, from, to, now = clinicNow(), source }, budgetMs = 2400) {
  const endTime = performance.now() + budgetMs;
  const candidates = requests.map(() => []);
  const explanations = requests.map(() => ({ imported: 0, upcoming: 0, branch: 0, qualified: 0 }));
  const indexes = new Map(requests.map((request, index) => [request.id, index]));
  for (const group of groups) {
    const index = indexes.get(group.request);
    if (index === undefined) continue;
    const request = requests[index];
    const stats = explanations[index];
    const minimumRating = request.rating === DEFAULT_RATING && request.allowRatingFallback ? FALLBACK_RATING : request.rating;
    for (const slot of group.entries) {
      stats.imported++;
      if (slot.day < from || slot.day > to || slot.day < now.day || (slot.day === now.day && slot.start <= now.minute)) continue;
      stats.upcoming++;
      if (!branches.includes(group.branch)) continue;
      stats.branch++;
      if (request.experience > 0 && (group.experience == null || group.experience < request.experience)) continue;
      if (minimumRating > 0 && (group.rating == null || group.rating < minimumRating)) continue;
      stats.qualified++;
      const end = slot.start + (slot.duration ?? group.duration ?? request.duration);
      if (!availability[weekDay(slot.day)].some(([start, stop]) => start <= slot.start && end <= stop)) continue;
      candidates[index].push({ ...slot, doctor: group.doctor, profile: group.profile, branch: group.branch,
        experience: group.experience, rating: group.rating, end, gap: request.gap,
        request: request.id, title: request.title, specialty: group.specialtyId || normalize(request.specialty || request.title),
        relaxedRating: group.rating != null && group.rating < request.rating,
        dateCost: (Date.parse(slot.day) - Date.parse(from)) / 86400000 * 1440 + slot.start });
    }
  }

  const tasks = candidates.filter(slots => slots.length).map(slots => {
    const equivalent = new Map();
    for (const slot of slots) {
      const key = JSON.stringify([slot.day, slot.branch, slot.start, slot.end, slot.specialty]);
      const other = equivalent.get(key);
      if (!other || (slot.rating ?? 0) > (other.rating ?? 0)) equivalent.set(key, slot);
    }
    return [...equivalent.values()].sort((a, b) => a.dateCost - b.dateCost || Number(a.relaxedRating) - Number(b.relaxedRating));
  }).sort((a, b) => a.length - b.length);
  const minDates = Array(tasks.length + 1).fill(0);
  for (let i = tasks.length - 1; i >= 0; i--) {
    minDates[i] = minDates[i + 1] + tasks[i][0].dateCost;
  }

  const byDay = new Map();
  const selected = [];
  let best = [];
  let bestScore = score(0, 0, 0, 0, 0, 0);
  let interrupted = false;
  let steps = 0;

  function search(index, largestDay, relaxed, waiting, wideGaps, dateCost) {
    if ((steps++ & 255) === 0 && performance.now() > endTime) interrupted = true;
    if (interrupted) return;
    const current = score(selected.length, byDay.size, largestDay, relaxed, waiting, dateCost);
    if (!wideGaps && compare(current, bestScore) < 0) {
      best = [...selected];
      bestScore = current;
    }
    const remaining = tasks.length - index;
    const possible = selected.length + remaining;
    if (!remaining || possible < best.length || wideGaps > remaining) return;
    if (possible === best.length && byDay.size > bestScore[1]) return;
    if (possible === best.length && byDay.size === bestScore[1]) {
      const largestPossible = largestDay + remaining;
      if (largestPossible < -bestScore[2]) return;
      if (largestPossible === -bestScore[2] && relaxed > bestScore[3]) return;
      if (largestPossible === -bestScore[2] && relaxed === bestScore[3] && bestScore[4] === 0
        && dateCost + minDates[index] >= bestScore[5]) return;
    }

    const slots = tasks[index];
    for (const existingDay of [true, false]) {
      if (!existingDay && possible === best.length && byDay.size >= bestScore[1]) break;
      for (const slot of slots) {
        if (interrupted) return;
        const visits = byDay.get(slot.day);
        if (Boolean(visits) !== existingDay || (visits && visits[0].branch !== slot.branch)) continue;
        if (visits?.some(visit => visit.specialty === slot.specialty)) continue;
        const nextIndex = visits?.findIndex(visit => visit.start >= slot.start) ?? -1;
        const position = nextIndex < 0 ? (visits?.length ?? 0) : nextIndex;
        const before = visits?.[position - 1];
        const after = visits?.[position];
        if (before && before.end + before.gap > slot.start) continue;
        if (after && slot.end + slot.gap > after.start) continue;
        const waitBefore = before ? slot.start - before.end : 0;
        const waitAfter = after ? after.start - slot.end : 0;
        const previousWait = before && after ? after.start - before.end : 0;
        const nextWideGaps = wideGaps + Number(waitBefore > MAX_VISIT_GAP) + Number(waitAfter > MAX_VISIT_GAP)
          - Number(previousWait > MAX_VISIT_GAP);
        if (visits) visits.splice(position, 0, slot);
        else byDay.set(slot.day, [slot]);
        selected.push(slot);
        search(index + 1, Math.max(largestDay, visits?.length ?? 1), relaxed + Number(slot.relaxedRating),
          waiting + waitBefore + waitAfter - previousWait, nextWideGaps, dateCost + slot.dateCost);
        selected.pop();
        if (visits) visits.splice(position, 1);
        else byDay.delete(slot.day);
      }
    }
    search(index + 1, largestDay, relaxed, waiting, wideGaps, dateCost);
  }

  search(0, 0, 0, 0, 0, 0);
  best.sort((a, b) => a.day.localeCompare(b.day) || a.start - b.start);
  const planned = new Set(best.map(visit => visit.request));
  const missing = requests.flatMap((request, index) => {
    if (planned.has(request.id)) return [];
    const stats = explanations[index];
    const reason = !stats.imported ? (source?.[request.id] || 'Клиника не вернула свободное время для этого визита.')
      : !stats.upcoming ? 'Нет будущих вариантов в выбранном периоде.'
      : !stats.branch ? 'Нет вариантов в выбранных филиалах.'
      : !stats.qualified ? 'Стаж или рейтинг не проходит фильтр.'
      : !candidates[index].length ? 'Приём целиком не помещается в свободное время.'
      : 'Варианты не помещаются в план с заданными паузами и филиалами.';
    return [{ title: request.title, reason }];
  });
  return { visits: best, missing, days: bestScore[1], waiting: bestScore[4], relaxed: bestScore[3], interrupted };
}
