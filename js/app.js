/* 프로젝트 차량 배차표 - 예약 로직
 * - 데이터: Table API `dispatch_bookings` (date, vehicle, seat, name)
 * - 예약 오픈: 당일 06:30 (KST)
 * - 퇴근 시간대(범위): 차량별 windowStart ~ windowEnd, 예약 마감은 windowEnd (모닝은 자유퇴근 / 선착순)
 * - 운전수: 해당 차량·날짜의 예약 중 가장 먼저 생성된 예약자 (자동 판정, 🚗 표시)
 * - 주의: 이름 기반 식별이므로 보안 인증이 아닌 편의 기능입니다.
 */
(function () {
  'use strict';

  const TABLE = 'dispatch_bookings';
  const OPEN_MIN = 6 * 60 + 30;      // 06:30 예약 오픈
  const REFRESH_MS = 30 * 1000;      // 30초 자동 새로고침
  const NAME_KEY = 'dispatch.myName';

  /** 차량 설정 (표시 순서대로) */
  const VEHICLES = [
    { id: 'carnival3', name: '카니발 #3호차', type: 'carnival', capacity: 6, windowStart: '17:30', windowEnd: '18:00', windowEndMin: 18 * 60, css: '' },
    { id: 'carnival4', name: '카니발 #4호차', type: 'carnival', capacity: 6, windowStart: '18:30', windowEnd: '19:00', windowEndMin: 19 * 60, css: 'c4' },
    { id: 'carnival7', name: '카니발 #7호차', type: 'carnival', capacity: 6, windowStart: '18:00', windowEnd: '18:30', windowEndMin: 18 * 60 + 30, css: '' },
    { id: 'morning', name: '모닝', type: 'morning', capacity: 2, windowStart: null, windowEnd: null, windowEndMin: null, css: 'morning' }
  ];

  const state = {
    date: '',          // 조회 중인 배차 날짜 (YYYY-MM-DD)
    dateManual: false, // 사용자가 날짜를 직접 고른 경우 true (오늘이 아닐 때만)
    today: '',         // 오늘 (KST)
    nowMin: 0,         // 현재 시각 (분, KST)
    bookings: [],      // 전체 예약 레코드
    busy: false        // 예약/취소 처리 중 여부
  };

  const $ = (sel) => document.querySelector(sel);
  const el = {
    clock: $('#clock'),
    myName: $('#myName'),
    dateInput: $('#dateInput'),
    refreshBtn: $('#refreshBtn'),
    copyBtn: $('#copyBtn'),
    dayLabel: $('#dayLabel'),
    dayStatus: $('#dayStatus'),
    notice: $('#loadNotice'),
    grid: $('#vehicleGrid'),
    toast: $('#toast')
  };

  /* ---------- 시간 유틸 (한국 시간 기준) ---------- */
  function getKstNow() {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    }).formatToParts(new Date());
    const p = {};
    parts.forEach((x) => { p[x.type] = x.value; });
    return {
      date: `${p.year}-${p.month}-${p.day}`,
      hour: Number(p.hour),
      minute: Number(p.minute),
      second: Number(p.second)
    };
  }

  function fmtTime(min) {
    return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
  }

  function weekdayLabel(dateStr) {
    const d = new Date(`${dateStr}T12:00:00+09:00`);
    return new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', weekday: 'short' }).format(d);
  }

  function formatDateKo(dateStr) {
    const [y, m, d] = dateStr.split('-').map(Number);
    return `${y}년 ${m}월 ${d}일 (${weekdayLabel(dateStr)})`;
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  /* ---------- 상태 계산 ---------- */
  /** 차량의 해당 날짜 예약 가능 상태 */
  function getVehicleStatus(vehicle, date) {
    if (date < state.today) return { key: 'past', label: '마감', open: false };
    if (date > state.today) return { key: 'upcoming', label: '당일 06:30 오픈', open: false };
    if (state.nowMin < OPEN_MIN) return { key: 'upcoming', label: '06:30 오픈 예정', open: false };
    if (vehicle.windowEndMin !== null && state.nowMin >= vehicle.windowEndMin) {
      return { key: 'closed', label: '퇴근 마감', open: false };
    }
    return vehicle.type === 'morning'
      ? { key: 'open', label: '선착순 예약 가능', open: true }
      : { key: 'open', label: `${vehicle.windowStart}~${vehicle.windowEnd} 퇴근 · 예약 가능`, open: true };
  }

  function getMyName() {
    return el.myName.value.trim();
  }

  /** 오늘 내가 이미 예약한 레코드 (1인 1좌석) */
  function getMyTodayBooking(name) {
    if (!name) return null;
    return state.bookings.find((b) => b.date === state.today && b.name === name) || null;
  }

  function bookingsFor(date, vehicleId) {
    return state.bookings.filter((b) => b.date === date && b.vehicle === vehicleId);
  }

  /** 운전수 판정: 해당 차량·날짜에서 가장 먼저 예약된 레코드의 id (없으면 null) */
  function getDriverId(date, vehicleId) {
    const list = bookingsFor(date, vehicleId).slice().sort((a, b) =>
      (a.created_at - b.created_at) || (a.id < b.id ? -1 : 1));
    return list.length ? list[0].id : null;
  }

  /* ---------- API 호출 ---------- */
  async function fetchAllBookings() {
    const all = [];
    let page = 1;
    const limit = 500;
    // 전체 페이지를 모두 읽어 날짜별 필터링에 사용
    while (true) {
      const res = await fetch(`tables/${TABLE}?page=${page}&limit=${limit}`);
      if (!res.ok) throw new Error(`조회 실패 (${res.status})`);
      const json = await res.json();
      all.push(...json.data);
      if (json.data.length === 0 || all.length >= json.total || page >= 100) break;
      page += 1;
    }
    return all;
  }

  async function loadBookings() {
    state.bookings = await fetchAllBookings();
  }

  async function createBooking(payload) {
    const res = await fetch(`tables/${TABLE}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!res.ok) throw new Error(`예약 저장 실패 (${res.status})`);
    return res.json();
  }

  async function deleteBooking(id) {
    const res = await fetch(`tables/${TABLE}/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!res.ok) throw new Error(`취소 실패 (${res.status})`);
  }

  /* ---------- 렌더링 ---------- */
  function renderHeader() {
    el.dayLabel.textContent = `${formatDateKo(state.date)} 배차표`;
    if (state.date === state.today) {
      el.dayStatus.textContent = '오늘 배차 · 06:30 오픈 / 각 차량 퇴근 시간까지 예약 가능';
    } else if (state.date < state.today) {
      el.dayStatus.textContent = '지난 배차표입니다 (열람 전용)';
    } else {
      el.dayStatus.textContent = '예약 예정 배차표 · 당일 06:30에 예약이 오픈됩니다';
    }
  }

  function renderVehicle(vehicle) {
    const myName = getMyName();
    const isToday = state.date === state.today;
    const list = bookingsFor(state.date, vehicle.id);
    const driverId = getDriverId(state.date, vehicle.id);
    const status = getVehicleStatus(vehicle, state.date);
    const full = list.length >= vehicle.capacity;
    const badge = (status.open && full) ? { key: 'full', label: '정원 마감' } : status;
    const myToday = getMyTodayBooking(myName);
    const canBookNow = isToday && status.open && !full;

    const seats = [];
    for (let seat = 1; seat <= vehicle.capacity; seat += 1) {
      const b = list.find((x) => Number(x.seat) === seat);
      if (b) {
        const mine = !!myName && b.name === myName;
        const canCancel = mine && isToday && status.open;
        const action = canCancel
          ? `<button type="button" class="btn small danger" data-action="cancel" data-id="${escapeHtml(b.id)}">취소</button>`
          : '';
        const isDriver = b.id === driverId;
        seats.push(`
          <li class="seat taken${mine ? ' mine' : ''}${isDriver ? ' driver' : ''}">
            <div class="seat-info">
              <span class="seat-no">${seat}번 좌석${mine ? ' · 내 예약' : ''}</span>
              <span class="seat-name">${isDriver ? '<span class="driver-icon" title="운전수" aria-label="운전수">🚗</span> ' : ''}${escapeHtml(b.name)}${isDriver ? ' <span class="driver-tag">운전수</span>' : ''}</span>
            </div>
            <div class="seat-action">${action}</div>
          </li>`);
      } else {
        let action = '';
        if (canBookNow) {
          const disabled = !myName || !!myToday;
          const title = !myName ? '이름을 먼저 입력하세요' : (myToday ? '오늘은 이미 예약하셨습니다' : '');
          action = `<button type="button" class="btn small" data-action="book" data-vehicle="${vehicle.id}" data-seat="${seat}"
              ${disabled ? 'disabled' : ''} ${title ? `title="${title}"` : ''}>예약하기</button>`;
        }
        seats.push(`
          <li class="seat empty">
            <div class="seat-info">
              <span class="seat-no">${seat}번 좌석</span>
              <span class="seat-name">빈 좌석</span>
            </div>
            <div class="seat-action">${action}</div>
          </li>`);
      }
    }

    const departureText = vehicle.windowStart ? `퇴근 ${vehicle.windowStart}~${vehicle.windowEnd}` : '자유퇴근 (선착순)';
    return `
      <article class="vehicle-card ${vehicle.css}" aria-labelledby="title-${vehicle.id}">
        <div class="vehicle-head">
          <div>
            <h3 id="title-${vehicle.id}">${vehicle.name}</h3>
            <p class="vehicle-meta">정원 ${vehicle.capacity}명 · ${departureText}</p>
          </div>
          <span class="badge ${badge.key}">${badge.label}</span>
        </div>
        <ul class="seat-list">${seats.join('')}</ul>
        <p class="vehicle-foot">예약 ${list.length} / ${vehicle.capacity}명</p>
      </article>`;
  }

  function renderAll() {
    renderHeader();
    el.grid.innerHTML = VEHICLES.map(renderVehicle).join('');
  }

  function renderClock() {
    const now = getKstNow();
    const pad = (n) => String(n).padStart(2, '0');
    el.clock.textContent = `${pad(now.hour)}:${pad(now.minute)}:${pad(now.second)}`;
    return now;
  }

  function syncNow() {
    const now = getKstNow();
    state.today = now.date;
    state.nowMin = now.hour * 60 + now.minute;
    // 날짜를 직접 고르지 않았으면 항상 오늘을 따른다 (자정 넘김 포함)
    if (!state.dateManual || !state.date) state.date = now.date;
    if (el.dateInput.value !== state.date) el.dateInput.value = state.date;
    return now;
  }

  function showToast(message, ms = 2800) {
    el.toast.textContent = message;
    el.toast.hidden = false;
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => { el.toast.hidden = true; }, ms);
  }

  function showNotice(message) {
    el.notice.textContent = message;
    el.notice.hidden = !message;
  }

  /* ---------- 데이터 갱신 ---------- */
  async function refresh() {
    if (state.busy) return;
    try {
      syncNow();
      await loadBookings();
      renderAll();
      showNotice('');
    } catch (err) {
      console.error(err);
      showNotice('배차 정보를 불러오지 못했습니다. 잠시 후 다시 시도해주세요.');
    }
  }

  /* ---------- 예약 / 취소 ---------- */
  async function bookSeat(vehicleId, seat) {
    const vehicle = VEHICLES.find((v) => v.id === vehicleId);
    const name = getMyName();
    if (!vehicle) return;
    if (!name) { showToast('이름을 먼저 입력해주세요.'); el.myName.focus(); return; }
    if (state.busy) return;

    state.busy = true;
    try {
      // 최신 상태 확인 후 예약
      syncNow();
      await loadBookings();
      if (state.date !== state.today) { showToast('오늘 배차만 예약할 수 있습니다.'); return; }
      const status = getVehicleStatus(vehicle, state.today);
      if (!status.open) { showToast(`${vehicle.name}은(는) 현재 예약할 수 없습니다. (${status.label})`); renderAll(); return; }
      if (bookingsFor(state.today, vehicle.id).some((b) => Number(b.seat) === seat)) {
        showToast('이미 예약된 좌석입니다.'); renderAll(); return;
      }
      if (getMyTodayBooking(name)) { showToast('오늘은 이미 좌석을 예약하셨습니다. (1인 1좌석)'); renderAll(); return; }

      const created = await createBooking({ date: state.today, vehicle: vehicle.id, seat, name });

      // 동시 예약 충돌 확인: 같은 좌석/같은 사람의 레코드 중 가장 먼저 생성된 것만 유효
      await loadBookings();
      const seatRecs = state.bookings
        .filter((b) => b.date === state.today && b.vehicle === vehicle.id && Number(b.seat) === seat)
        .sort((a, b) => a.created_at - b.created_at);
      const myRecs = state.bookings
        .filter((b) => b.date === state.today && b.name === name)
        .sort((a, b) => a.created_at - b.created_at);
      const lostSeat = seatRecs.length > 0 && seatRecs[0].id !== created.id;
      const duplicateSelf = myRecs.length > 1 && myRecs[0].id !== created.id;
      if (lostSeat || duplicateSelf) {
        await deleteBooking(created.id);
        await loadBookings();
        showToast(lostSeat
          ? '다른 팀원이 먼저 예약했습니다. 다른 좌석을 선택해주세요.'
          : '이미 오늘 예약이 있어 이번 예약은 취소되었습니다.');
      } else {
        showToast(`${vehicle.name} ${seat}번 좌석 예약 완료`);
      }
    } catch (err) {
      console.error(err);
      showToast(`예약 처리 중 오류: ${err.message}`);
    } finally {
      state.busy = false;
      renderAll();
    }
  }

  async function cancelBooking(id) {
    const name = getMyName();
    const booking = state.bookings.find((b) => b.id === id);
    if (!booking || booking.name !== name) {
      showToast('본인이 예약한 좌석만 취소할 수 있습니다. (이름 확인)');
      return;
    }
    if (!window.confirm('예약을 취소하시겠습니까?')) return;
    if (state.busy) return;

    state.busy = true;
    try {
      await deleteBooking(id);
      await loadBookings();
      showToast('예약이 취소되었습니다.');
    } catch (err) {
      console.error(err);
      showToast(`취소 처리 중 오류: ${err.message}`);
    } finally {
      state.busy = false;
      renderAll();
    }
  }

  /* ---------- 복사 ---------- */
  function buildShareText() {
    const lines = [`[프로젝트 차량 배차표] ${formatDateKo(state.date)}`];
    VEHICLES.forEach((v) => {
      const list = bookingsFor(state.date, v.id);
      const driverId = getDriverId(state.date, v.id);
      const seats = [];
      for (let s = 1; s <= v.capacity; s += 1) {
        const b = list.find((x) => Number(x.seat) === s);
        let label = '(빈자리)';
        if (b) label = (b.id === driverId ? '🚗 ' : '') + b.name + (b.id === driverId ? ' (운전수)' : '');
        seats.push(`${s}. ${label}`);
      }
      const dep = v.windowStart ? `퇴근 ${v.windowStart}~${v.windowEnd}` : '자유퇴근';
      lines.push(`\n■ ${v.name} (${dep})`);
      lines.push(seats.join(' / '));
    });
    return lines.join('\n');
  }

  async function copyShareText() {
    const text = buildShareText();
    try {
      await navigator.clipboard.writeText(text);
      showToast('배차표를 클립보드에 복사했습니다.');
    } catch (err) {
      console.error(err);
      showToast('복사에 실패했습니다. 브라우저 권한을 확인해주세요.');
    }
  }

  /* ---------- 이벤트 ---------- */
  function bindEvents() {
    // 이름 저장 (편의용, 브라우저에만 저장)
    const savedName = localStorage.getItem(NAME_KEY);
    if (savedName) el.myName.value = savedName;
    el.myName.addEventListener('input', () => {
      localStorage.setItem(NAME_KEY, el.myName.value.trim());
      renderAll();
    });

    el.dateInput.addEventListener('change', () => {
      if (!el.dateInput.value) { syncNow(); renderAll(); return; }
      state.date = el.dateInput.value;
      // 오늘을 고르면 다시 자동 추적 모드로 돌아감
      state.dateManual = state.date !== state.today;
      renderAll();
    });

    el.refreshBtn.addEventListener('click', refresh);
    el.copyBtn.addEventListener('click', copyShareText);

    el.grid.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn || btn.disabled) return;
      if (btn.dataset.action === 'book') {
        bookSeat(btn.dataset.vehicle, Number(btn.dataset.seat));
      } else if (btn.dataset.action === 'cancel') {
        cancelBooking(btn.dataset.id);
      }
    });
  }

  /* ---------- 초기화 ---------- */
  let lastMinute = -1;
  function startClock() {
    setInterval(() => {
      const now = renderClock();
      const minute = now.hour * 60 + now.minute;
      // 분이 바뀌면 (06:30, 퇴근시간 등) 상태를 다시 계산
      if (minute !== lastMinute) {
        lastMinute = minute;
        const before = state.today;
        syncNow();
        if (before !== state.today) { refresh(); } else { renderAll(); }
      }
    }, 1000);
  }

  function init() {
    syncNow();
    renderClock();
    bindEvents();
    startClock();
    refresh();
    setInterval(refresh, REFRESH_MS);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
