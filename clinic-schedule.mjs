// Executed in the authenticated clinic tab. Credentials and referral objects stay in that tab.
export async function readClinicSchedule({ requests, branches, dates, branchNames }) {
  if (location.origin !== 'https://lk.fdoctor.ru') return { signIn: true };
  const token = localStorage.getItem('auth-token');
  const pid = Number(localStorage.getItem('auth-pid'));
  const device = localStorage.getItem('deviceUuid');
  if (!token || !pid || !device) return { signIn: true };

  const api = 'https://lk-web-api.fdoctor.ru/api/fdma2/';
  const headers = {
    'Content-Type': 'application/json', Device: device, Platform: 'web', Version: '2.0.0', Build: '0.0.1',
    Long: '37,61556', Lat: '55,75222', pid: String(pid), AccessToken: token,
  };
  const normalize = (value = '') => String(value ?? '').toLocaleLowerCase('ru').replaceAll('ё', 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const selectedBranches = new Set(branches);
  const branchLabels = new Map(branchNames.map(([id, name]) => [normalize(name), id]));
  const requestedDates = new Set(dates);
  const nameOf = doctor => [doctor.last_name, doctor.first_name, doctor.middle_name].filter(Boolean).join(' ');
  const batches = [];
  for (let index = 0; index < dates.length; index += 7) batches.push(dates.slice(index, index + 7));
  let signedOut = false;

  async function read(path, query = {}, body) {
    const url = new URL(path, api);
    url.search = new URLSearchParams({ ...query, pid });
    let response;
    try {
      response = await fetch(url, {
        headers, method: body ? 'POST' : 'GET', redirect: 'error',
        body: body ? JSON.stringify({ ...body, pid }) : undefined,
        signal: AbortSignal.timeout(18000),
      });
    } catch {
      throw Object.assign(new Error('Clinic did not respond'), { retry: true });
    }
    const data = await response.json();
    if (response.status === 401 || response.status === 403 || data.error_code === 1) signedOut = true;
    if (!response.ok || data.error || !data.response) {
      throw Object.assign(new Error('Clinic request failed'), {
        retry: !signedOut && (response.status === 408 || response.status >= 500 || Number(data.error_code) === 4),
      });
    }
    return data.response;
  }

  async function readWithRetry(path, query, body) {
    try {
      return await read(path, query, body);
    } catch (error) {
      if (!error.retry || signedOut) throw error;
      await new Promise(resolve => setTimeout(resolve, 250));
      return read(path, query, body);
    }
  }

  function branchOf(clinic) {
    if (!clinic) return null;
    const label = normalize(clinic.title);
    if (branchLabels.has(label)) return branchLabels.get(label);
    if (/госпит/.test(label) || /^гц\b/i.test(clinic.abbr ?? '') || /^гц-/i.test(clinic.abbr ?? '')) return 'hospital';
    if (/^центр медицины 18$/.test(label) || /^цм-ф18$/i.test(clinic.abbr ?? '')) return '18';
    const number = /^(?:поликлиника|филиал) (\d+)(?: |$)/.exec(label)?.[1] || /^ф(\d+)$/i.exec(clinic.abbr ?? '')?.[1];
    return number ?? null;
  }

  const aliases = new Map([
    ['дерматолог', ['дерматолог косметолог', 'дерматолог косметолог космет центр', 'дерматовенеролог']],
    ['узи', ['узд', 'ультразвуковая диагностика']],
    ['экг', ['функц диагностика', 'кардиолог']],
    ['лор', ['оториноларинголог']],
    ['окулист', ['офтальмолог']],
    ['ортопед', ['травматолог ортопед']],
  ]);

  function durationValue(value) {
    const duration = Number(value);
    return Number.isInteger(duration) && duration > 0 && duration <= 360 ? duration : undefined;
  }

  function collect(response, request, groups) {
    for (const row of response.schedules ?? []) {
      if (!row.doctor || !row.specialty) continue;
      const doctor = nameOf(row.doctor);
      if (!doctor) continue;
      const years = String(row.doctor.experience ?? '').match(/\b(\d{1,2})\b\s*(?:лет|год)/i)?.[1];
      const value = Number(String(row.doctor.rating ?? '').replace(',', '.'));
      const rating = value > 0 && value <= 5 ? value : null;
      for (const quant of row.quants ?? []) {
        const branch = branchOf(quant.clinic);
        if (!selectedBranches.has(branch)) continue;
        const entries = [];
        for (const slot of quant.schedules ?? []) {
          const start = /^(\d{4}-\d\d-\d\d)T([01]\d|2[0-3]):([0-5]\d)/.exec(slot.dt_start ?? '');
          if (!start || !requestedDates.has(start[1])) continue;
          entries.push({ day: start[1], start: Number(start[2]) * 60 + Number(start[3]),
            duration: durationValue(slot.duration) ?? durationValue(response.duration) });
        }
        if (!entries.length) continue;
        const specialtyId = String(row.specialty.id);
        const key = JSON.stringify([request.id, specialtyId, branch, row.doctor.id ?? doctor]);
        if (!groups.has(key)) groups.set(key, { request: request.id, specialtyId, doctor, branch,
          experience: years == null ? null : Number(years), rating, entries: new Map() });
        const slots = groups.get(key).entries;
        for (const entry of entries) slots.set(`${entry.day}/${entry.start}/${entry.duration ?? ''}`, entry);
      }
    }
  }

  let catalog;
  try {
    const data = await readWithRetry('specs-personalized/');
    if (!Array.isArray(data.specs)) throw new Error('No clinic specialties');
    catalog = data.specs.filter(spec => spec.available !== false);
  } catch {
    return signedOut ? { signIn: true } : { unavailable: true };
  }

  const groups = new Map();
  const source = {};
  let partial = false;
  let completed = 0;
  const lookup = new Map();

  async function match(request) {
    const title = normalize(request.title);
    const query = normalize(request.specialty || request.title);
    const labels = new Set([query, ...(aliases.get(query) ?? [])]);
    const matches = catalog.filter(spec => labels.has(normalize(spec.title)));
    if (matches.length) return matches.map(spec => ({
      spec, service: query === 'экг' || (request.specialty && title !== query) ? title : ''
    }));

    const term = request.specialty || request.title;
    if (!lookup.has(query)) lookup.set(query, readWithRetry('scheduler/search/', { search: term, limit: 7, offset: 0 }));
    const data = await lookup.get(query);
    const doctors = (data.doctors ?? []).filter(row => row.doctor && normalize(nameOf(row.doctor)) === query);
    if (doctors.length) return doctors.flatMap(row => (row.specializations ?? [])
      .filter(spec => catalog.some(item => item.id === spec.id))
      .map(spec => ({ spec, doctor: row.doctor.id, service: '' })));
    const service = (data.services ?? []).find(item => normalize(item.title ?? item.name) === title);
    if (service) {
      const ids = new Set((service.specializations ?? []).map(spec => Number(spec.id ?? spec)));
      return catalog.filter(spec => ids.has(Number(spec.id))).map(spec => ({ spec, service: title }));
    }
    return [];
  }

  function selectReferral(referrals, service) {
    const usable = referrals.filter(item => !item.is_comment_required && !item.is_multi_select
      && !/платн|самооплат/.test(normalize(item.title)));
    if (service) return usable.find(item => normalize(item.title) === service);
    return usable.find(item => item.is_auto_select)
      ?? (usable.length === 1 ? usable[0] : usable.find(item => /^прием врача/.test(normalize(item.title))));
  }

  async function activeClinics(spec, doctor, referral) {
    try {
      const data = await read('clinics/v2/', {}, {
        specializations: [spec.id], doctor_id: doctor, referrals_list: [referral],
      });
      return Array.isArray(data.clinics) && data.clinics.length
        ? data.clinics.filter(clinic => selectedBranches.has(branchOf(clinic))).map(clinic => clinic.id).filter(Boolean)
        : null;
    } catch {
      return null;
    }
  }

  async function load(request) {
    let matched;
    try {
      matched = await match(request);
    } catch {
      partial = true;
      source[request.id] = 'Не удалось загрузить специальности. Повторите подбор.';
      return;
    }
    if (!matched.length) {
      completed++;
      source[request.id] = 'Уточните специальность или название обследования из кабинета.';
      return;
    }
    let hadReferral = false;
    let received = false;
    let failed = false;
    for (const { spec, doctor, service } of matched) {
      if (signedOut) break;
      try {
        const info = await readWithRetry('scheduler/v2/referrals/', { spec: spec.id, ...(doctor ? { doctor } : {}) });
        const referral = selectReferral(info.referrals ?? [], service);
        if (!referral) continue;
        hadReferral = true;
        const clinics = await activeClinics(spec, doctor, referral);
        if (clinics?.length === 0) continue;
        for (const batch of batches) {
          if (signedOut) break;
          try {
            const data = await readWithRetry('scheduler/v2/search_kvants/', {}, {
              specs: [spec.id], doctor, dates: batch, clinics: clinics ?? [], day_part: 0, referrals_list: [referral],
            });
            if (!Array.isArray(data.schedules)) throw new Error('No clinic schedules');
            received = true;
            collect(data, request, groups);
          } catch {
            failed = true;
          }
        }
      } catch {
        failed = true;
      }
    }
    if (failed) partial = true;
    if (received || !failed) completed++;
    source[request.id] = failed ? 'Не все данные клиники загрузились. Повторите подбор.'
      : hadReferral ? 'Кабинет не показал свободных визитов в выбранных филиалах и датах.'
      : 'В кабинете нужно уточнить услугу или основание для записи.';
  }

  let next = 0;
  await Promise.all(Array.from({ length: Math.min(2, requests.length) }, async () => {
    while (!signedOut && next < requests.length) await load(requests[next++]);
  }));
  if (signedOut) return { signIn: true };
  if (!completed && partial) return { unavailable: true };
  return { groups: [...groups.values()].map(group => ({ ...group, entries: [...group.entries.values()] })), source, partial };
}
