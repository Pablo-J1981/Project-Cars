/* 프로젝트 차량 배차표 - 예약 로직
 * - 데이터: Table API `dispatch_bookings` (date, vehicle, seat, name)
 * - 예약 오픈: 당일 06:30 (KST)
 * - 퇴근 시간대(범위): 차량별 windowStart ~ windowEnd (표시용). 예약 마감은 시간이 아니라 정원 기준(배차마감)
 * - 운전수: 퇴근 시간대 시작 시각(windowStart) 또는 그 전에 정원이 다 차면 즉시, 해당 차량 예약자 중 무작위 1명 추첨
 *   (dispatch_drivers에 기록, 🚗 표시, DRAW_START_DATE부터 적용)
 * - 취소 잠금: 카니발은 퇴근 시간대 시작 시각부터 취소 불가. 시작 전에는 운전수가 먼저 추첨되었더라도 취소 가능
 *   (추첨된 운전수가 취소하면 기록을 정리하고, 다시 정원이 차거나 시작 시각이 되면 재추첨)
 * - 주의: 이름 기반 식별이므로 보안 인증이 아닌 편의 기능입니다.
 */
(function () {
  'use strict';

  // ★ Supabase 설정: Project Settings > API 에서 복사해 붙여넣으세요
  const SUPABASE_URL = 'https://dvvoylvbyraolmipvqhx.supabase.co';
  const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImR2dm95bHZieXJhb2xtaXB2cWh4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTY3MzM3NzQsImV4cCI6MjExMjMwOTc3NH0.HgatAoDZKxWgxVXC5wgDT4Zye7eKb-J7_q8xJ1gzRzw';

  const TABLE = 'dispatch_bookings';
  const OPEN_MIN = 6 * 60 + 30;      // 06:30 예약 오픈
  const REFRESH_MS = 3 * 1000;       // 3초 간격 자동 갱신 (준실시간 폴링)
  const NAME_KEY = 'dispatch.myName';
  const DRIVER_TABLE = 'dispatch_drivers';  // 운전수 추첨 결과 (차량·날짜당 1건)
  const DRAW_START_DATE = '2026-12-09';     // 운전수 추첨 및 취소 잠금 시행일

  /** 차량 설정 (표시 순서대로) */
  const VEHICLES = [
    { id: 'carnival3', name: '카니발 #3호차', type: 'carnival', capacity: 6, windowStart: '17:30', windowEnd: '18:00', css: '' },
    { id: 'carnival4', name: '카니발 #4호차', type: 'carnival', capacity: 6, windowStart: '18:30', windowEnd: '19:00', css: 'c4' },
    { id: 'carnival7', name: '카니발 #7호차', type: 'carnival', capacity: 6, windowStart: '18:00', windowEnd: '18:30', css: '' },
    { id: 'morning', name: '모닝', type: 'morning', capacity: 2, windowStart: null, windowEnd: null, css: 'morning' }
  ];

  const state = {
    date: '',          // 조회 중인 배차 날짜 (YYYY-MM-DD)
    dateManual: false, // 사용자가 날짜를 직접 고른 경우 true (오늘이 아닐 때만)
    today: '',         // 오늘 (KST)
    nowMin: 0,         // 현재 시각 (분, KST)
    bookings: [],      // 전체 예약 레코드
    drivers: [],       // 운전수 추첨 결과 레코드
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
    // 시간 제한 없음: 정원이 다 차면 배차마감
    if (bookingsFor(date, vehicle.id).length >= vehicle.capacity) {
      return { key: 'full', label: '배차마감', open: false };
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

  /** "HH:MM" -> 분 단위 숫자 */
  function toMin(hhmm) {
    const [h, m] = hhmm.split(':').map(Number);
    return h * 60 + m;
  }

  /** created_at을 숫자(ms)로 변환: 미리보기는 숫자, 라이브 DB는 ISO 문자열 */
  function toTime(value) {
    if (typeof value === 'number') return value;
    const t = Date.parse(value);
    return Number.isNaN(t) ? 0 : t;
  }

  /** 해당 차량·날짜의 운전수 기록 전체 (저장 순) */
  function driverRecordsFor(date, vehicleId) {
    return state.drivers
      .filter((d) => d.date === date && d.vehicle === vehicleId)
      .sort((a, b) => (toTime(a.created_at) - toTime(b.created_at)) || (a.id < b.id ? -1 : 1));
  }

  /** 운전수 추첨 결과: 가장 먼저 저장된 기록 (시행일 이전 날짜는 무시, 없으면 null) */
  function getDriverRecord(date, vehicleId) {
    if (date < DRAW_START_DATE) return null;
    return driverRecordsFor(date, vehicleId)[0] || null;
  }

  /** 운전수 기록이 있고, 그 예약이 아직 존재하는지 */
  function hasValidDriver(date, vehicleId) {
    const rec = getDriverRecord(date, vehicleId);
    return !!rec && bookingsFor(date, vehicleId).some((b) => b.id === rec.booking_id);
  }

  /** 운전수로 확정된 예약 id (없으면 null) */
  function getDriverBookingId(date, vehicleId) {
    const d = getDriverRecord(date, vehicleId);
    return d ? d.booking_id : null;
  }

  /**
   * 취소 잠금 여부: 카니발이고 시행일 이후이며 퇴근 시간대 시작 시각이 지났으면 잠금.
   * 시작 전에는 정원 마감으로 운전수가 먼저 추첨되었더라도 취소 가능.
   */
  function isCancelLocked(vehicle, date) {
    if (vehicle.type !== 'carnival' || date < DRAW_START_DATE) return false;
    if (date < state.today) return true;
    if (date > state.today) return false;
    return state.nowMin >= toMin(vehicle.windowStart);
  }

  /** 차량 카드 하단에 표시할 운전수 상태 문구 */
  function driverNote(vehicle, date, locked) {
    if (vehicle.type === 'morning') return '자유퇴근';
    if (date < DRAW_START_DATE) return '운전수 추첨은 퇴근시간 시작시 랜덤 선정';
    const hasDriver = hasValidDriver(date, vehicle.id);
    if (hasDriver && locked) return '운전수 확정 · 예약 취소 불가';
    if (hasDriver) return `운전수 추첨됨 · ${vehicle.windowStart} 전까지 취소 가능`;
    if (date < state.today) return '운전수 추첨 기록 없음';
    if (locked) return '예약자가 생기면 즉시 운전수 추첨 · 예약 취소 불가';
    return `${vehicle.windowStart} 또는 정원 마감 시 운전수 무작위 추첨`;
  }

  /* ---------- API 호출 (Supabase) ---------- */
  const db = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

  /** 조회 시작 날짜: 보고 있는 날짜와 오늘 중 빠른 날짜부터 (요청량 절약) */
  function fromDate() {
    return state.date && state.date < state.today ? state.date : state.today;
  }

  async function fetchRows(table) {
    const all = [];
    const size = 1000;
    for (let from = 0; ; from += size) {
      const { data, error } = await db.from(table).select('*')
        .gte('date', fromDate())
        .order('created_at', { ascending: true })
        .range(from, from + size - 1);
      if (error) throw new Error(`조회 실패 (${error.message})`);
      all.push(...data);
      if (data.length < size) break;
    }
    return all;
  }

  async function loadBookings() {
    state.bookings = await fetchRows(TABLE);
  }

  async function loadDrivers() {
    state.drivers = await fetchRows(DRIVER_TABLE);
  }

  /** 좌석 중복 / 1인 1좌석 위반(DB 고유 제약)이면 null 반환 */
  async function createBooking(payload) {
    const { data, error } = await db.from(TABLE).insert(payload).select().single();
    if (error) {
      if (error.code === '23505') return null;
      throw new Error(`예약 저장 실패 (${error.message})`);
    }
    return data;
  }

  async function deleteBooking(id) {
    const { error } = await db.from(TABLE).delete().eq('id', id);
    if (error) throw new Error(`취소 실패 (${error.message})`);
  }

  async function createDriver(payload) {
    const { data, error } = await db.from(DRIVER_TABLE).insert(payload).select().single();
    if (error) throw new Error(`운전수 추첨 저장 실패 (${error.message})`);
    return data;
  }

  async function deleteDriverRecord(id) {
    const { error } = await db.from(DRIVER_TABLE).delete().eq('id', id);
    if (error) throw new Error(`운전수 기록 삭제 실패 (${error.message})`);
  }

  /* ---------- 렌더링 ---------- */
  function renderHeader() {
    el.dayLabel.textContent = `${formatDateKo(state.date)} 배차표`;
    if (state.date === state.today) {
      el.dayStatus.textContent = '오늘 배차 · 06:30 오픈 / 차량 정원이 차면 배차마감';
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
    const driverId = getDriverBookingId(state.date, vehicle.id);
    const locked = isCancelLocked(vehicle, state.date);
    const status = getVehicleStatus(vehicle, state.date);
    const full = list.length >= vehicle.capacity;
    const badge = status;
    const myToday = getMyTodayBooking(myName);
    const canBookNow = isToday && status.open && !full;

    const seats = [];
    for (let seat = 1; seat <= vehicle.capacity; seat += 1) {
      const b = list.find((x) => Number(x.seat) === seat);
      if (b) {
        const mine = !!myName && b.name === myName;
        // 취소는 06:30 이후 당일 + 잠금 전(카니발은 퇴근 시간대 시작 전)일 때만 가능
        const canCancel = mine && isToday && state.nowMin >= OPEN_MIN && !locked;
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
        <p class="vehicle-foot">예약 ${list.length} / ${vehicle.capacity}명 · ${driverNote(vehicle, state.date, locked)}</p>
      </article>`;
  }

  /** 화면 렌더링 결과가 바뀌었는지 판단하기 위한 서명 */
  let lastSignature = '';
  function bookingSignature() {
    return JSON.stringify([
      state.date,
      state.today,
      state.bookings.map((b) => [b.id, b.date, b.vehicle, b.seat, b.name, b.created_at]),
      state.drivers.map((d) => [d.id, d.date, d.vehicle, d.booking_id, d.created_at])
    ]);
  }

  function renderAll() {
    renderHeader();
    el.grid.innerHTML = VEHICLES.map(renderVehicle).join('');
    lastSignature = bookingSignature();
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
  let refreshing = false;
  /** 최신 예약을 불러오고, 내용이 바뀐 경우에만 다시 그린다 (force면 항상 그림) */
  async function refresh(force = false) {
    if (state.busy || refreshing) return;
    refreshing = true;
    try {
      syncNow();
      // 운전수 기록을 먼저 읽어야, 방금 생긴 예약을 가리키는 기록을 무효로 오판하지 않는다
      await loadDrivers();
      await loadBookings();
      await drawDriversIfDue();
      if (force || bookingSignature() !== lastSignature) renderAll();
      showNotice('');
    } catch (err) {
      console.error(err);
      showNotice('배차 정보를 불러오지 못했습니다. 잠시 후 다시 시도해주세요.');
    } finally {
      refreshing = false;
    }
  }

  /* ---------- 운전수 무작위 추첨 ---------- */
  let drawing = false;
  /**
   * 오늘 카니발 차량의 운전수 추첨 (시행일부터).
   * - 추첨 조건: 예약자 있음 + 유효한 운전수 없음 + (퇴근 시간대 시작 시각 도래 또는 정원 마감)
   * - 운전수의 예약이 취소된 기록은 먼저 정리한다 (시작 전 취소 시 재추첨 대상)
   * - 여러 기기가 동시에 추첨하면 먼저 저장된 기록이 이긴다 (나머지 기록은 삭제)
   */
  async function drawDriversIfDue() {
    if (drawing || state.busy) return;
    const today = state.today;
    if (today < DRAW_START_DATE) return;

    drawing = true;
    try {
      // 1) 예약이 사라져 무효가 된 운전수 기록 정리
      for (const v of VEHICLES) {
        if (v.type !== 'carnival') continue;
        const recs = driverRecordsFor(today, v.id);
        if (recs.length && !hasValidDriver(today, v.id)) {
          for (const r of recs) await deleteDriverRecord(r.id);
          await loadDrivers();
        }
      }

      // 2) 추첨 대상 차량 선정
      const pending = VEHICLES.filter((v) => {
        if (v.type !== 'carnival' || getDriverRecord(today, v.id)) return false;
        const count = bookingsFor(today, v.id).length;
        return count > 0 && (state.nowMin >= toMin(v.windowStart) || count >= v.capacity);
      });

      for (const v of pending) {
        const candidates = bookingsFor(today, v.id);
        const pick = candidates[Math.floor(Math.random() * candidates.length)];
        const created = await createDriver({
          date: today,
          vehicle: v.id,
          booking_id: pick.id,
          driver_name: pick.name,
          candidate_count: candidates.length,
          drawn_at: new Date().toISOString()
        });
        await loadDrivers();
        const winner = getDriverRecord(today, v.id);
        if (winner && winner.id !== created.id) {
          // 다른 기기가 먼저 추첨했다 → 그 결과를 따르고 내 기록은 제거
          await deleteDriverRecord(created.id);
          await loadDrivers();
        } else if (winner) {
          showToast(`${v.name} 운전수 추첨: ${pick.name}`, 4000);
        }
      }
    } catch (err) {
      console.error(err);
    } finally {
      drawing = false;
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
      if (!created) {
        await loadBookings();
        showToast('다른 팀원이 먼저 예약했거나, 오늘 이미 예약이 있습니다.');
        return;
      }

      // 동시 예약 충돌 확인: 같은 좌석/같은 사람의 레코드 중 가장 먼저 생성된 것만 유효
      await loadBookings();
      const seatRecs = state.bookings
        .filter((b) => b.date === state.today && b.vehicle === vehicle.id && Number(b.seat) === seat)
        .sort((a, b) => toTime(a.created_at) - toTime(b.created_at));
      const myRecs = state.bookings
        .filter((b) => b.date === state.today && b.name === name)
        .sort((a, b) => toTime(a.created_at) - toTime(b.created_at));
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
      refresh(true);  // 정원 마감 시 운전수 추첨을 바로 실행
    }
  }

  async function cancelBooking(id) {
    const name = getMyName();
    const booking = state.bookings.find((b) => b.id === id);
    if (!booking || booking.name !== name) {
      showToast('본인이 예약한 좌석만 취소할 수 있습니다. (이름 확인)');
      return;
    }
    syncNow();
    const bookingVehicle = VEHICLES.find((v) => v.id === booking.vehicle);
    if (bookingVehicle && isCancelLocked(bookingVehicle, booking.date)) {
      showToast(`퇴근 시간대(${bookingVehicle.windowStart})가 시작되어 운전수가 확정되었습니다. 이 차량의 예약은 취소할 수 없습니다.`);
      renderAll();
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
      refresh(true);  // 운전수 기록 정리를 바로 반영
    }
  }

  /* ---------- 복사 ---------- */
  function buildShareText() {
    const lines = [`[프로젝트 차량 배차표] ${formatDateKo(state.date)}`];
    VEHICLES.forEach((v) => {
      const list = bookingsFor(state.date, v.id);
      const driverId = getDriverBookingId(state.date, v.id);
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
      refresh(true);
    });

    el.refreshBtn.addEventListener('click', () => refresh(true));

    // 탭으로 돌아오면 즉시 최신 상태를 가져옴
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) refresh();
    });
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
    refresh(true);
    startPolling();
  }

  /** 연속 폴링: 이전 요청이 끝난 뒤 REFRESH_MS 후 다시 요청, 백그라운드 탭에서는 쉼 */
  function startPolling() {
    const tick = async () => {
      if (!document.hidden) await refresh();
      setTimeout(tick, REFRESH_MS);
    };
    setTimeout(tick, REFRESH_MS);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
