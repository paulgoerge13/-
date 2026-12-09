import { useState, useEffect, useRef } from 'react'
import ManagerDashboard from '../components/ManagerDashboard'
import { BRANCHES, CORPS, CORP_ORDER, corpOf } from '../lib/branches'

// 직원 한 명의 소속 법인: 같은 지점이어도 work_data._corp 로 다른 법인(예: 마흐트)일 수 있다
function empCorpId(emp) {
  const v = emp && emp.workData && emp.workData._corp
  return (v && CORPS[v]) ? v : null
}
import { buildWorkCalendarHtml } from '../lib/workCalendar'
import { rowFingerprint } from '../lib/rowFingerprint'
import { isFirstMonthInsuranceFree, insuranceSkipped, insBaseOf, pensionBase, floor10, bizWithholding } from '../lib/insurance'
import { lookupSimpleTax, SIMPLE_TAX_MAX } from '../lib/simpleTaxTable'

// ── 전 지점 통합 관리(관리자) 마스터 비밀번호 — /manager 페이지와 동일 ──
const MASTER_PASSWORD = 'ejzhaak0080'

function calcBasic(h, w)        { return Math.round(h * w) }
function calcOvertime(h, w)     { return Math.round(h * w * 1.5) }
function calcNight(h, w)        { return Math.round(h * w * 0.5) }
function calcHoliday(h, w)      { return Math.round(h * w * 1.5) }
function calcHolidayOt(h, w)    { return Math.round(h * w * 0.5) } // 휴일근로(1.5배)에 이미 포함 → 8h 초과분 추가 가산 0.5배(합 2.0배)
function calcHolidayNight(h, w) { return Math.round(h * w * 0.5) }
function calcWeeklyHoliday(weekH, w) {
  if (weekH < 15) return 0
  return Math.round((weekH / 40) * 8 * w)
}

// ── 화면 표시용 주 묶기: 일요일 시작(일~토) ──
//   ※ 주휴수당 계산은 아래 getWeeksInMonth(월~일) 를 그대로 쓴다. 주의 정의를 바꾸면
//     주마다 묶이는 날이 달라져 주휴수당 금액이 바뀌기 때문. (표시만 바꾸는 것)
function getDisplayWeeks(year, month) {
  const lastDay = new Date(year, month, 0)
  const weeks = []
  let current = new Date(year, month - 1, 1)
  current = new Date(current.getTime() - current.getDay() * 86400000)   // 그 주 일요일로
  while (current <= lastDay) {
    const week = []
    for (let i = 0; i < 7; i++) {
      const d = new Date(current.getTime() + i * 86400000)
      week.push(d.getMonth() + 1 === month ? d.getDate() : null)
    }
    if (week.some(d => d !== null)) weeks.push(week)
    current = new Date(current.getTime() + 7 * 86400000)
  }
  return weeks
}

function getWeeksInMonth(year, month) {
  const lastDay = new Date(year, month, 0)
  const weeks = []
  let current = new Date(year, month - 1, 1)
  const dow = current.getDay()
  current = new Date(current.getTime() + (dow === 0 ? -6 : 1 - dow) * 86400000)
  while (current <= lastDay) {
    const week = []
    for (let i = 0; i < 7; i++) {
      const d = new Date(current.getTime() + i * 86400000)
      week.push(d.getMonth() + 1 === month ? d.getDate() : null)
    }
    if (week.some(d => d !== null)) weeks.push(week)
    current = new Date(current.getTime() + 7 * 86400000)
  }
  return weeks
}

// ── 수정 #2: 시간 문자열 자동 포맷 (9→09:00, 930→09:30, 18→18:00 등) ──
function formatTimeInput(raw) {
  const s = String(raw).replace(/[^0-9]/g, '')
  if (!s) return '00:00'
  if (s.length <= 2) {
    const h = parseInt(s, 10)
    return `${String(h).padStart(2, '0')}:00`
  }
  if (s.length === 3) {
    const h = parseInt(s.slice(0, 1), 10)
    const m = s.slice(1)
    return `${String(h).padStart(2, '0')}:${m}`
  }
  const h = parseInt(s.slice(0, 2), 10)
  const m = s.slice(2, 4)
  return `${String(h).padStart(2, '0')}:${m}`
}

// ── 수정 #2: 시작~종료 시간으로 기본 근무시간 자동 계산 ──
function calcAutoHours(startStr, endStr) {
  if (!startStr || !endStr) return null
  const parseTime = (t) => {
    const [h, m] = t.split(':').map(Number)
    return h + (m || 0) / 60
  }
  let start = parseTime(startStr)
  let end = parseTime(endStr)
  if (isNaN(start) || isNaN(end)) return null
  if (end <= start) end += 24 // 자정 넘기는 케이스
  const raw = end - start // 휴게 차감 없음 (수동 입력)
  return raw > 0 ? Math.round(raw * 2) / 2 : 0
}

// ── 시작~종료 시간을 주간/야간으로 자동 분리 ──
// 주간: 06:00~22:00 / 야간: 22:00~다음날 06:00
function calcDayNightHours(startStr, endStr) {
  if (!startStr || !endStr) return null
  const parseTime = (t) => { const [h, m] = t.split(':').map(Number); return h + (m || 0) / 60 }
  let s = parseTime(startStr)
  let e = parseTime(endStr)
  if (isNaN(s) || isNaN(e)) return null
  if (e === s) return { day: 0, night: 0, total: 0 } // 시작=종료 → 0시간
  if (e < s) e += 24 // 자정 넘기는 케이스
  const overlap = (a, b) => Math.max(0, Math.min(e, b) - Math.max(s, a))
  // 야간 구간: 매일 22:00~다음날 06:00 (전날/당일/다음날 반복)
  let night = 0
  for (let d = -1; d <= 1; d++) night += overlap(d * 24 + 22, d * 24 + 30)
  const total = e - s
  const r = (x) => Math.round(x * 2) / 2
  const nightR = r(night)
  return { day: r(total - night), night: nightR, total: r(total) }
}

// ── 휴게시간은 "실제 쉬는 시각"이 속한 시간대에서 차감 ──
// 직원은 보통 근무 시작 약 5시간 뒤에 1시간을 쉰다. 그 시각이
//   · 주간대(06:00~22:00)면 → 주간에서 먼저 차감
//   · 야간대(22:00~06:00)면 → 야간에서 먼저 차감
// 예) 14:00 시작 → 휴게 ≈19:00(주간) → 주간에서 차감 (주간8/야간2 + 휴게1 → 주간7/야간2)
// 예) 17:00 시작 → 휴게 ≈22:00(야간) → 야간에서 차감
// 예) 20:00~05:00 시작 → 휴게 ≈01:00(야간) → 야간에서 차감 (주간2/야간7 + 휴게1 → 주간2/야간6)
function restTakenFromNight(startStr) {
  const [h, m] = String(startStr || '').split(':').map(Number)
  if (isNaN(h)) return false
  const breakHour = (((h + (m || 0) / 60) + 5) % 24 + 24) % 24 // 시작 5시간 후 ≈ 휴게 시각
  return breakHour >= 22 || breakHour < 6
}
// day/night 에서 rest 를 위 규칙대로 빼고, 한쪽이 모자라면 다른 쪽에서 마저 뺀다.
// restFrom: 'auto'(시각으로 추정·기본) | 'day'(항상 주간에서) | 'night'(항상 야간에서)
//   야간 근무자라도 휴게를 주간대에 쓰는 사람이 있어, 직원별로 고정할 수 있게 열어둔다.
function applyRest(day, night, rest, startStr, restFrom) {
  const restH = Number(rest) || 0
  if (restH <= 0) return { day: Math.max(0, day), night: Math.max(0, night) }
  const fromNight = restFrom === 'night' ? true
    : restFrom === 'day' ? false
    : restTakenFromNight(startStr)
  if (fromNight) {
    const n = Math.max(0, night - restH)
    const leftover = Math.max(0, restH - night)
    return { day: Math.max(0, day - leftover), night: n }
  }
  const d = Math.max(0, day - restH)
  const leftover = Math.max(0, restH - day)
  return { day: d, night: Math.max(0, night - leftover) }
}
function netSplit(startStr, endStr, rest, restFrom) {
  const split = calcDayNightHours(startStr, endStr)
  if (!split) return null
  return applyRest(split.day, split.night, rest, startStr, restFrom)
}

// ── 주간/야간 보정 (보수적: 수동 입력값은 절대 안 건드림) ──
// 매니저가 직접 넣은 주간/야간 값을 시간 기준으로 덮어쓰면 안 됨(예: 박태주 5/16 주간8).
// 그래서 "명백히 비었거나(0/0) 물리적으로 불가능하거나 휴게 미반영"인 경우에만 보정한다.
// 멱등(idempotent) — 여러 번 돌려도 결과 동일.
function fixRestDeduction(d) {
  if (!d || typeof d !== 'object') return d
  const type = d.type || '평'
  if (type === '공' || type === '연' || type === '결') return d // 휴무·연차·결근은 시간 없음
  if (!d.timeStart || !d.timeEnd) return d      // 시간이 직접 저장된 날만 대상
  const gross = calcDayNightHours(d.timeStart, d.timeEnd)
  if (!gross || gross.total <= 0) return d       // 0시간(시작=종료)이면 손대지 않음

  const isHol = type === '휴'
  const dayKey   = isHol ? 'holidayDaytimeH' : 'daytimeH'
  const nightKey = isHol ? 'holidayNightH'   : 'nightH'
  const restKey  = isHol ? 'holidayRestH'    : 'restH'
  const sDay   = d[dayKey]   || 0
  const sNight = d[nightKey] || 0
  const rest   = d[restKey]  || 0

  // ★ 과거 저장 버그 정정(딱 한 가지 시그니처만): 주간 칸에 "전체 시계시간"이 통째로
  //   들어가고(주간 = 시계 총합) 야간도 따로 채워져, 주간+야간이 물리적으로 불가능해진 날.
  //   (예: 장태걸 5/1 21:30~06:30 → 시계 9h인데 저장 주간9/야간7 = 주간에 9가 통째로 들어감)
  //   이 경우만 시간 기준으로 다시 나눈다. 매니저가 0.5h 단위로 살짝 조정한 정상 입력
  //   (예: 이유리 4h 근무에 주간2.5/야간2)은 주간 ≠ 시계총합이라 건드리지 않는다. 멱등.
  if (Math.abs(sDay - gross.total) < 0.01 && sNight > 0.01) {
    const net2 = netSplit(d.timeStart, d.timeEnd, rest)
    if (net2) return { ...d, [dayKey]: net2.day, [nightKey]: net2.night }
  }

  // ★ 휴게 미차감 정정: 휴게를 입력했는데 주간+야간 합이 "실근무 시계시간"과 똑같으면
  //   = 휴게가 주간/야간에서 전혀 안 빠진 것(명백) → 휴게만큼 차감해 정정한다.
  //   (예: 09:30~18:30(9시간) 휴게1인데 주간9로 저장된 날 → 주간8. 야간에서 먼저 빼고 모자라면 주간.)
  //   매니저가 시간과 다르게 직접 늘리거나 줄인 값(합 ≠ 시계시간)은 건드리지 않는다. 멱등.
  if (rest > 0 && Math.abs((sDay + sNight) - gross.total) < 0.001) {
    const r = applyRest(sDay, sNight, rest, d.timeStart) // 휴게 발생 시각대(주간/야간)에서 차감
    return { ...d, [dayKey]: r.day, [nightKey]: r.night }
  }

  // ★ 누락(0)된 쪽만 시간 기준으로 채워 복구한다. 매니저가 넣은 0 아닌 값은 보존.
  //   - 둘 다 0: 둘 다 시간 기준으로 채움 (예: 휴일 09:30~15:30인데 0/0 → 주간6/야간0)
  //   - 한쪽만 0: 0인 쪽만 채움 (예: 주안점 김진아 5/5 휴주0/휴야3.5 → 휴주4.5/휴야3.5,
  //     누락된 주간 4.5h 복구). 0 아닌 야간3.5는 그대로 둔다.
  //   - 둘 다 0 아니면(예: 김민경 7/2) 그대로 둠 = 매니저 분할 존중. 멱등.
  const net = netSplit(d.timeStart, d.timeEnd, rest)
  if (!net) return d
  const newDay   = sDay   === 0 ? net.day   : sDay
  const newNight = sNight === 0 ? net.night : sNight
  if (newDay === sDay && newNight === sNight) return d
  return { ...d, [dayKey]: newDay, [nightKey]: newNight }
}

// ── 구버전 데이터 마이그레이션 ──
// 예전 버전은 평일 근무를 basicH(주간+야간 합), 휴일을 holidayH 에 저장했음.
// 새 버전은 daytimeH(주간)/nightH(야간), holidayDaytimeH/holidayNightH 로 분리해 계산함.
// 5월 등 기존 입력 데이터가 새 계산식에서도 동일하게 나오도록 옛 필드를 새 필드로 접어 넣음.
// 멱등(idempotent): 이미 변환된 데이터는 basicH/holidayH 가 0 이라 그대로 통과.
function migrateWorkData(workData) {
  if (!workData || typeof workData !== 'object') return workData || {}
  const out = {}
  for (const [ds, d] of Object.entries(workData)) {
    let nd
    if (d && ((d.basicH || 0) > 0 || (d.holidayH || 0) > 0)) {
      const night = d.nightH || 0
      // 옛 필드(basicH/holidayH)가 권위 있는 값이므로 새 필드를 "덮어쓰기"(누적 X)
      nd = {
        ...d,
        daytimeH: Math.max(0, (d.basicH || 0) - night),
        nightH: night,
        holidayDaytimeH: (d.holidayH || 0),
        holidayNightH: d.holidayNightH || 0,
        basicH: 0,
        holidayH: 0,
      }
    } else {
      nd = d
    }
    out[ds] = fixRestDeduction(nd) // 시간 기준 주간/야간 자동 재계산
  }
  return out
}

// ── 근무기록 엑셀 파싱 헬퍼 ──
const pad2 = (n) => String(n).padStart(2, '0')

function parseExcelDate(v) {
  if (v == null || v === '') return null
  if (v instanceof Date) return { year: v.getFullYear(), month: v.getMonth() + 1, day: v.getDate() }
  const m = String(v).match(/(\d{4})[-./](\d{1,2})[-./](\d{1,2})/)
  return m ? { year: +m[1], month: +m[2], day: +m[3] } : null
}

function parseExcelTime(v) {
  if (v == null || v === '') return null
  if (v instanceof Date) return `${pad2(v.getHours())}:${pad2(v.getMinutes())}`
  const s = String(v)
  const m = s.match(/(\d{1,2}):(\d{2})/) // "20:48" 또는 "2026-05-01 20:48:00"
  if (m) return `${pad2(+m[1])}:${m[2]}`
  const num = Number(s) // 엑셀 시간 소수 (0~1)
  if (!isNaN(num) && num >= 0 && num < 1) {
    const totalMin = Math.round(num * 24 * 60)
    return `${pad2(Math.floor(totalMin / 60))}:${pad2(totalMin % 60)}`
  }
  return null
}

function parseExcelHours(v) {
  if (!v) return 0
  if (v instanceof Date) return v.getHours() + v.getMinutes() / 60
  const s = String(v).trim()
  const colon = s.match(/(\d{1,2}):(\d{2})/) // "01:00" → 1.0
  if (colon) return +colon[1] + (+colon[2]) / 60
  // 한글 형식: "1시간 30분", "90분", "30분", "1시간"
  if (s.includes('시간') || s.includes('분')) {
    const hM = s.match(/(\d+)\s*시간/)
    const mM = s.match(/(\d+)\s*분/)
    return (hM ? +hM[1] : 0) + (mM ? +mM[1] / 60 : 0)
  }
  const num = Number(s)
  if (!isNaN(num)) return num // 숫자만 있으면 시간 단위로 간주 (예: 0.5 → 30분)
  return 0
}

// 이름 정규화: "더콤마 김현준님", "임병우P2", "김진아G" → 핵심 이름(김현준·임병우·김진아)
function normName(s) {
  return String(s || '')
    .replace(/더콤마라운지|더콤마|라운지/g, '')   // 브랜드 접두 제거
    .replace(/님$/,'')                             // 존칭 제거
    .replace(/\s+/g, '')                            // 공백 제거
    .replace(/[A-Za-z]+\d*$/,'')                    // 끝의 마커(P2·P4·G 등) 제거
    .trim()
}
// 지점명 매칭: "더콤마라운지 광명점" ↔ "광명GIDC점"
function normBranch(s) { return String(s || '').replace(/더콤마라운지|점|\s/g, '') }
function branchMatches(appName, wsName) {
  const a = normBranch(appName), w = normBranch(wsName)
  return !!(a && w && (a.includes(w) || w.includes(a)))
}

const EMPTY_EMP = {
  name: '', residentId: '', phone: '', email: '',
  accountNumber: '',
  empType: '알바',
  useBasicCalc: false,  // 직원일 때 기본/주휴 계산기 켜기
  hourlyWage: 10320,                          // ── 수정 A: 기본 시급 변경 ──
  defaultTimeStart: '00:00', defaultTimeEnd: '00:00', // ── 수정 A: 기본 시간 00:00 ──
  workData: {}, specialNote: '',
  salaryType: 'hourly',    // 직원 기본급 방식: 'hourly'(시급×209 자동) | 'monthly'(월급 직접입력)
  staffBasicHours: 209,    // 직원 시급제 기본급 기준 시간 (기본 209 = 주휴 포함). 직원별로 다르게 설정 가능(예: 183)
  monthlySalary: 0,        // 월급제(salaryType='monthly')일 때 월 기본급. 통상시급 = 월급 ÷ 209 로 환산해 수당 계산
  manualBasic: 0, manualWeeklyHoliday: 0, manualOvertime: 0,
  manualNight: 0, manualHoliday: 0, manualHolidayOt: 0, manualHolidayNight: 0,
  deductionType: 'none',   // 공제 방식: 'none' | '3.3' | '4대'
  incomeTaxMode: 'table',  // 소득세 입력 방식: 'table'(간이세액표 자동·기본) | 'amount'(금액 직접) | 'rate'(비율 %)
  incomeTaxRate: 0,        // 소득세 비율(%) — incomeTaxMode='rate'일 때 과세급여 × 이 % 로 자동 계산
  dependents: 1,           // 공제대상가족 수(본인 포함) — incomeTaxMode='table'일 때 간이세액표 조회 기준
  manualIncomeTax: 0,      // 4대보험 모드일 때 소득세(세무사 안내값 수동입력)
  retroIncomeTax: 0,       // 소급 소득세 — 지난달 미징수분을 이번 달에 추가 공제 (그 달에만 적용, 다음 달로 안 넘어감)
  mealAllowance: 0,        // 식대 (비과세) — 4대보험·소득세 산정에서 제외
  mealFromBasic: false,    // 시급제 직원: 식대를 기본급 안에서 분리(총액 불변, 과세만 −식대). 끄면 식대를 별도 추가.
  severancePay: 0,         // 퇴직금 — 4대보험·소득세 제외, 지급액·실수령액에만 합산 (퇴직소득세 별도)
  birthDate: '',           // 생년월일 (명세서용, 비우면 주민번호 앞자리에서 자동)
  hireDate: '',            // 입사일 (YYYY-MM-DD) — 직원 기본급 일할계산용. 비우면 월초부터 만근
  resignDate: '',          // 퇴사일 (YYYY-MM-DD) — 직원 기본급 일할계산용. 비우면 월말까지 만근
  year: new Date().getFullYear(), month: new Date().getMonth() + 1,
}

// ── DB에 컬럼이 없는 '직원 고정 설정' 영구 저장 ──
// 공제방식·소득세·식대·생년월일·입사일·퇴사일은 Supabase payroll 테이블에 컬럼이 없어서
// DB에서 다시 불러올 때 매번 초기화됐다(=리셋 버그). 이 값들은 지점별·직원이름별로
// 별도 localStorage 키에 따로 저장해 두고, DB 로드 후 다시 덮어 씌워 유지한다.
const EMP_SETTINGS_FIELDS = ['deductionType', 'incomeTaxMode', 'incomeTaxRate', 'dependents', 'manualIncomeTax', 'mealAllowance', 'mealFromBasic', 'severancePay', 'birthDate', 'hireDate', 'resignDate', 'salaryType', 'monthlySalary', 'staffBasicHours']
function empSettingsKey(branchName) { return `payroll_empsettings_${branchName}` }
function loadAllEmpSettings(branchName) {
  if (typeof window === 'undefined' || !branchName) return {}
  try { return JSON.parse(localStorage.getItem(empSettingsKey(branchName)) || '{}') } catch { return {} }
}
function saveEmpSettings(branchName, empName, emp) {
  if (typeof window === 'undefined' || !branchName || !empName) return
  const all = loadAllEmpSettings(branchName)
  const patch = {}
  EMP_SETTINGS_FIELDS.forEach(f => { patch[f] = emp[f] })
  all[empName] = patch
  localStorage.setItem(empSettingsKey(branchName), JSON.stringify(all))
}
function applyEmpSettings(emp, settingsMap) {
  const s = settingsMap[emp.name]
  if (!s) return emp
  const out = { ...emp }
  EMP_SETTINGS_FIELDS.forEach(f => { if (s[f] !== undefined && s[f] !== '') out[f] = s[f] })
  return out
}
// 소득세 방식 결정: 비율·간이세액표는 그대로, '금액'은 실제 금액을 넣은 경우만 유지, 그 외(미지정·금액0)는 간이세액표 기본
function resolveTaxMode(mode, manualAmt) {
  if (mode === 'rate' || mode === 'table') return mode
  if (mode === 'amount' && (Number(manualAmt) || 0) > 0) return 'amount'
  return 'table'
}

// ── 날짜 문자열(YYYY-MM-DD) → Date (시각 0시), 못 읽으면 null ──
function parseYMD(s) {
  if (!s) return null
  const m = String(s).match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
  if (!m) return null
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
}

// ── 관리자 전용 인원 숨기기 ──
// work_data._adminOnly 인 사람은 지점 화면 명단에 띄우지 않는다. 급여대장·이체에는
// 그대로 들어가지만 지점에서 근무표를 짜지 않는 사람(예: 익산점 이태서)용.
// 브라우저에 남아 있는 옛 명단에도 섞여 있을 수 있어 복원할 때마다 걸러낸다.
function dropAdminOnly(list) {
  if (!Array.isArray(list)) return []
  return list.filter(e => !(e && e.workData && e.workData._adminOnly))
}

// ── 입사일 이전 / 퇴사일 이후 근무표 칸 제거 (퇴사자 정리) ──
// 입사일·퇴사일을 입력하면 그 범위 밖의 날짜 데이터를 깔끔하게 비운다.
//   알바는 입·퇴사일이 기록용이라(급여에 관여 X) 근무표를 지우지 않는다.
function pruneWorkDataToEmployment(workData, hireDate, resignDate, empType) {
  if (!workData || typeof workData !== 'object') return workData || {}
  if (empType !== undefined && empType !== '직원') return workData
  const hire = parseYMD(hireDate)
  const resign = parseYMD(resignDate)
  if (!hire && !resign) return workData
  const out = {}
  for (const [ds, d] of Object.entries(workData)) {
    const dd = parseYMD(ds)
    if (dd && hire && dd < hire) continue        // 입사 전 → 제거
    if (dd && resign && dd > resign) continue     // 퇴사 후 → 제거
    out[ds] = d
  }
  return out
}

// ── 직원 중도 입·퇴사 일할계산: 해당 월의 재직일수 / 그 달 총일수 비율 ──
// hireDate/resignDate가 해당 월 범위에 걸치면 재직일수를 역일(달력일) 기준으로 계산.
// 반환: { ratio, activeDays, monthDays } — 만근이면 ratio 1
function calcProration(emp) {
  const monthDays = new Date(emp.year, emp.month, 0).getDate()
  // 알바는 입·퇴사일이 기록용 — 일할계산하지 않는다
  if (emp.empType !== '직원') return { ratio: 1, activeDays: monthDays, monthDays }
  const monthStart = new Date(emp.year, emp.month - 1, 1)
  const monthEnd   = new Date(emp.year, emp.month - 1, monthDays)
  const hire = parseYMD(emp.hireDate)
  const resign = parseYMD(emp.resignDate)
  // 입사일이 이 달 이후이거나, 퇴사일이 이 달 이전이면 재직 0일
  if (hire && hire > monthEnd) return { ratio: 0, activeDays: 0, monthDays }
  if (resign && resign < monthStart) return { ratio: 0, activeDays: 0, monthDays }
  const start = hire && hire > monthStart ? hire : monthStart
  const end   = resign && resign < monthEnd ? resign : monthEnd
  if (end < start) return { ratio: 0, activeDays: 0, monthDays }
  const activeDays = Math.round((end - start) / 86400000) + 1 // 양끝 포함
  // 만근(둘 다 월 범위 밖)이면 그대로 1
  const isFull = (!hire || hire <= monthStart) && (!resign || resign >= monthEnd)
  return { ratio: isFull ? 1 : activeDays / monthDays, activeDays, monthDays, partial: !isFull }
}

// 공제 방식: 4대보험 / 3.3% 원천징수 / 공제없음 — work_data._dedType 으로 그 달만 바꿀 수 있다
const DED_TYPES = ['4대', '3.3', 'none']

// ── 4대보험 요율 (2026년 기준 · 근로자 부담분) ──
// 매년 변동될 수 있어, 필요 시 이 숫자만 수정하면 전체에 반영됩니다.
const RATE_PENSION    = 0.0475   // 국민연금 4.75% (2026: 9.5%의 절반)
const RATE_HEALTH     = 0.03595  // 건강보험 3.595% (2026: 7.19%의 절반)
const RATE_CARE       = 0.1314   // 장기요양 (건강보험료의 약 13.14% = 0.9448% ÷ 7.19%)
const RATE_EMPLOYMENT = 0.009    // 고용보험 0.9% (2026 동결)

// ── 공제 계산: 세전 총액(gross) 기준으로 항목별 공제액 산출 ──
function calcDeductions(gross, emp) {
  // 직원=4대보험, 알바=3.3% 를 항상 자동 적용 (이체·명세서와 동일하게 입력화면 미리보기도 강제)
  //   단 work_data._dedType 이 있으면 그 달만 그 방식으로 (예: 직원이지만 9월만 3.3% 원천징수).
  //   신분(직원/알바)은 그대로 두고 공제 방식만 바꾸는 용도 — 매달 이어지지 않게 그 달에만 저장한다.
  const dt = DED_TYPES.includes(emp.workData?._dedType) ? emp.workData._dedType
    : ((emp.empType === '직원') ? '4대' : '3.3')
  let pension = 0, health = 0, care = 0, employment = 0, incomeTax = 0, localTax = 0, bizTax = 0
  // 소급 소득세: 지난달 미징수분을 이번 달에 추가 공제 (공제 대상자에게만)
  const retroTax = (dt !== 'none') ? (Number(emp.retroIncomeTax) || 0) : 0
  if (dt === '4대') {
    // 입사 첫 달(1일 입사 제외)은 국민연금·건강보험·장기요양을 떼지 않는다
    const freeMonth = (emp.empType === '직원' && isFirstMonthInsuranceFree(emp.year, emp.month, emp.hireDate)) || insuranceSkipped(emp.workData)
    // 국민연금·건강보험은 신고된 보수월액이 있으면 그 금액으로 (없으면 그 달 과세급여)
    const ib = insBaseOf(emp.workData, gross)
    // 국민연금은 기준소득월액(천원 미만 절사·상하한 적용) 기준 — 건강보험은 절사하지 않는다
    pension    = freeMonth ? 0 : floor10(pensionBase(ib.pension, emp.year, emp.month) * RATE_PENSION, emp.year, emp.month, !!(emp.workData || {})._legacyRound)   // 10원 미만 절사
    health     = freeMonth ? 0 : floor10(ib.health * RATE_HEALTH, emp.year, emp.month, !!(emp.workData || {})._legacyRound)
    care       = freeMonth ? 0 : floor10(health * RATE_CARE, emp.year, emp.month, !!(emp.workData || {})._legacyRound)
    employment = floor10((gross + Math.max(0, Math.round(Number((emp.workData || {})._empTaxableAdd) || 0))) * RATE_EMPLOYMENT, emp.year, emp.month, !!(emp.workData || {})._legacyRound)
    // 소득세: 간이세액표 자동조회(기본) / 비율(%) 자동 / 금액 직접입력
    const taxMode = emp.incomeTaxMode || 'table'   // 미지정이면 간이세액표 기본
    // 세무사가 정한 소득세(work_data._incomeTaxFixed)가 있으면 그 금액 그대로 — 지점 화면에서 다시 저장해도 안 바뀌게
    //   (예: 김현준 10월 — 알바분을 합친 금액으로 낸 소득세 141,890)
    const fixedTax = Number((emp.workData || {})._incomeTaxFixed)
    if (fixedTax > 0) {
      incomeTax = Math.round(fixedTax)
    } else if (taxMode === 'table') {
      const t = lookupSimpleTax(gross, emp.dependents || 1)   // 과세급여 + 부양가족수 → 간이세액표
      incomeTax = (t === null) ? (emp.manualIncomeTax || 0) : t // 표 범위 초과(월 1,000만원↑)면 직접입력값 사용
    } else if (taxMode === 'rate') {
      incomeTax = floor10(gross * (Number(emp.incomeTaxRate) || 0) / 100, emp.year, emp.month, !!(emp.workData || {})._legacyRound)
    } else {
      incomeTax = (emp.manualIncomeTax || 0)
    }
    localTax   = floor10(incomeTax * 0.1, emp.year, emp.month, !!(emp.workData || {})._legacyRound)
    // 세무사 확정 소득세·지방세(_incomeTaxFix / _localTaxFix): 중도퇴사 연말정산 환급처럼 음수일 수 있고
    //   지방세가 소득세의 10%와 딱 맞지 않아 그대로 쓴다. 지점에서 다시 저장해도 안 바뀌게 work_data 에 둔다.
    const fixI = (emp.workData || {})._incomeTaxFix, fixL = (emp.workData || {})._localTaxFix
    if (fixI !== undefined && fixI !== null && fixI !== '') incomeTax = Math.round(Number(fixI) || 0)
    if (fixL !== undefined && fixL !== null && fixL !== '') localTax = Math.round(Number(fixL) || 0)
  } else if (dt === '3.3') {
    // 사업소득세 3% · 지방소득세 — 9월분부터 세무사 방식(10원 미만 절사), 그 전 달은 예전 방식 그대로
    const w33  = bizWithholding(gross, emp.year, emp.month)
    bizTax     = w33.tax
    localTax   = w33.local
  }
  // 공단 정산·기타공제(_adjPension/_adjHealth/_adjCare/_adjEmp/_adjEtc) — 관리자 화면·이체와 같은 금액이 되도록 직원만 더한다
  const wdA = emp.workData || {}
  const adjTotal = dt === '4대'
    ? ['_adjPension', '_adjHealth', '_adjCare', '_adjEmp', '_adjEtc'].reduce((s, k) => s + Math.round(Number(wdA[k]) || 0), 0) : 0
  const total = pension + health + care + employment + incomeTax + localTax + bizTax + retroTax + adjTotal
  return { dt, pension, health, care, employment, incomeTax, localTax, bizTax, retroTax, adjTotal, total, net: gross - total }
}

// ── 개인정보 마스킹: 평소엔 가리고, 입력칸을 클릭하면 전체가 보이게 ──
//   주민번호: 생년월일 6자리 + 성별 1자리만 보이고 뒤 6자리는 *
function maskResident(v) {
  const s = String(v || '')
  if (!s) return ''
  const digits = s.replace(/[^0-9]/g, '')
  if (digits.length <= 7) return s   // 아직 입력 중이면 그대로
  const front = digits.slice(0, 6)
  const gender = digits.slice(6, 7)
  return `${front}-${gender}******`
}
//   계좌번호: 은행명 등 글자는 두고, 숫자는 마지막 3자리만 남기고 * 처리
function maskAccount(v) {
  const s = String(v || '')
  if (!s) return ''
  const digitCount = (s.match(/[0-9]/g) || []).length
  if (digitCount <= 3) return s
  let seen = 0
  const totalToMask = digitCount - 3
  return s.replace(/[0-9]/g, d => (seen++ < totalToMask ? '*' : d))
}

// 평소엔 마스킹 표시, 포커스(클릭) 시 실제 값으로 바뀌어 수정 가능한 입력칸
function MaskedInput({ value, onChange, maskFn, placeholder }) {
  const [focused, setFocused] = useState(false)
  return (
    <input
      type="text"
      value={focused ? (value || '') : maskFn(value)}
      onChange={e => onChange(e.target.value)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      placeholder={placeholder}
      autoComplete="off"
    />
  )
}

// ── 법정공휴일 (참고용 시각 표시 · 급여 계산에는 영향 없음) ──
// 휴일근로 수당은 달력에서 직접 '휴' 유형으로 지정해야 적용됩니다.
const HOLIDAYS = {
  '2025-01-01': '신정', '2025-01-28': '설날', '2025-01-29': '설날', '2025-01-30': '설날',
  '2025-03-01': '삼일절', '2025-03-03': '대체휴일', '2025-05-05': '어린이날·석가탄신일', '2025-05-06': '대체휴일',
  '2025-06-06': '현충일', '2025-08-15': '광복절', '2025-10-03': '개천절',
  '2025-10-05': '추석', '2025-10-06': '추석', '2025-10-07': '추석', '2025-10-08': '대체휴일',
  '2025-10-09': '한글날', '2025-12-25': '성탄절',
  '2026-01-01': '신정', '2026-02-16': '설날', '2026-02-17': '설날', '2026-02-18': '설날',
  '2026-03-01': '삼일절', '2026-03-02': '대체휴일', '2026-05-05': '어린이날', '2026-05-24': '석가탄신일', '2026-05-25': '대체휴일',
  '2026-06-06': '현충일', '2026-08-15': '광복절', '2026-08-17': '대체휴일', '2026-09-24': '추석', '2026-09-25': '추석', '2026-09-26': '추석',
  '2026-10-03': '개천절', '2026-10-05': '대체휴일', '2026-10-09': '한글날', '2026-12-25': '성탄절',
}

export default function Home() {
  const [step, setStep] = useState('branch')        // branch → (login) → main  (재고는 별도 사이트로 분리돼 홈 화면 폐지)
  // ── 계약서 고정 조건 패널: 지점 화면에 그냥 두면 그 사람 계약 내용(고정 야간시간·전환 전 시급·
  //   결근 공제액)이 지점 담당자에게 다 보인다. 본사만 아는 내용이라 평소엔 숨기고,
  //   주소 뒤에 ?opt=1 을 붙여 들어왔을 때만 보이게 한다. (설정값 자체는 숨겨도 그대로 계산에 적용된다)
  const [showContractOpts, setShowContractOpts] = useState(false)
  useEffect(() => {
    try { setShowContractOpts(new URLSearchParams(window.location.search).get('opt') === '1') } catch (e) {}
  }, [])
  const [authed, setAuthed] = useState(false)       // 이 지점 급여 비밀번호 통과 여부
  const [selectedBranch, setSelectedBranch] = useState(null)
  // 명세서·근무표에 찍는 회사명: 그 사람의 소속 법인(_corp) 우선, 없으면 지점 법인
  const empCorp = (emp) => CORPS[empCorpId(emp)] || corpOf(selectedBranch?.name)
  const [pw, setPw] = useState('')
  const [pwError, setPwError] = useState(false)
  const [employees, setEmployees] = useState([{ ...EMPTY_EMP, id: Date.now() }])
  const [activeEmpId, setActiveEmpId] = useState(null)
  const [deleteConfirm, setDeleteConfirm] = useState(null)
  // 이번 달 기록이 아직 없어 지난달 기록을 띄운 상태 — { shownY, shownM, curY, curM } | null
  const [prevMonthNotice, setPrevMonthNotice] = useState(null)
  const [tooltipInfo, setTooltipInfo] = useState(null)
  // ── 수정 #2: 시간 입력 임시 상태 (셀별) ──
  const [timeInputs, setTimeInputs] = useState({}) // { [ds]: { start, end } }
  const [applyDows, setApplyDows] = useState([1, 2, 3, 4, 5]) // 일괄 적용할 요일 (0=일 … 6=토, 기본 월~금)
  const [importing, setImporting] = useState(false)
  const [saving, setSaving] = useState(null)   // null | {done, total} 전원 저장 진행상황
  const [branchLogs, setBranchLogs] = useState([])      // 이 지점 수정 이력
  const [logsLoading, setLogsLoading] = useState(false)
  const [showLogs, setShowLogs] = useState(false)       // 이력 패널 펼침/접힘
  const importInputRef = useRef(null)
  const saveTimer = useRef(null)
  const skipPushRef = useRef(false)   // popstate(뒤로가기)로 인한 step 변경 시 히스토리 재등록 방지

  // ── 이 지점 수정 이력 불러오기 (실패해도 화면 안 깨지게) ──
  async function loadBranchLogs(branchName) {
    if (!branchName) return
    setLogsLoading(true)
    try {
      const res = await fetch(`/api/log?branch=${encodeURIComponent(branchName)}&limit=50`)
      const result = await res.json()
      setBranchLogs(result.logs || [])
    } catch (e) {
      setBranchLogs([])
    } finally {
      setLogsLoading(false)
    }
  }

  const fmtLogTime = (iso) => {
    if (!iso) return ''
    try {
      const d = new Date(iso)
      const p = n => String(n).padStart(2, '0')
      return `${d.getFullYear().toString().slice(2)}.${p(d.getMonth() + 1)}.${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
    } catch (e) { return '' }
  }

  useEffect(() => {
    const saved = localStorage.getItem('payroll_backup')
    if (saved) {
      try {
        const parsed = JSON.parse(saved)
        setEmployees(dropAdminOnly(parsed).map(e => ({ ...e, workData: migrateWorkData(e.workData) })))
      } catch (e) {}
    }
  }, [])

  useEffect(() => {
    localStorage.setItem('payroll_backup', JSON.stringify(employees))
  }, [employees])

  // ── 브라우저 뒤로가기 = 단계(step) 뒤로가기 ──
  // step 변경 시 브라우저 히스토리에 한 칸 쌓고, 뒤로가기(popstate)를 누르면 이전 단계로 복원한다.
  useEffect(() => {
    if (typeof window === 'undefined') return
    window.history.replaceState({ step: 'home' }, '')
    const onPop = (e) => {
      const s = (e.state && e.state.step) || 'home'
      skipPushRef.current = true   // 이 변경은 이미 히스토리에 있으므로 다시 push 하지 않음
      setStep(s)
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined') return
    if (skipPushRef.current) { skipPushRef.current = false; return }
    if (window.history.state && window.history.state.step === step) return
    window.history.pushState({ step }, '')
  }, [step])

  // ── 버그픽스: empId를 인자로 받아 클로저 stale 문제 해결 ──
  async function loadData(branchName, empName, yr, mo, empId) {
    if (!branchName || !empName) return
    const targetId = empId || activeEmpId
    try {
      const res = await fetch(`/api/load?branch=${encodeURIComponent(branchName)}&name=${encodeURIComponent(empName)}&year=${yr}&month=${mo}`)
      const result = await res.json()
      if (result.success && result.data) {
        // 소득세·식대·공제·입퇴사일 등 고정 설정은 localStorage에 따로 보관 → DB 로드 후 다시 덮어씌워 유지
        const settingsMap = loadAllEmpSettings(branchName)
        setEmployees(prev => prev.map(e => {
          if (e.id !== targetId) return e
          if (e._dirty) return e   // 엑셀로 불러온/미저장 데이터는 덮어쓰지 않음
          const r = result.data
          const s = settingsMap[r.emp_name] || settingsMap[e.name] || {}
          // parseEmployeesFromDB와 동일: DB값 우선, 비어있으면 브라우저 저장값, 그래도 없으면 기존 값
          const pick = (dbVal, lsVal, cur) => {
            if (dbVal !== undefined && dbVal !== null && dbVal !== '') return dbVal
            if (lsVal !== undefined && lsVal !== null && lsVal !== '') return lsVal
            return cur
          }
          const merged = {
            ...e,
            _dbName: r.emp_name || e._dbName || e.name,
            workData: migrateWorkData(r.work_data || {}),
            specialNote: r.special_note || '',
            hourlyWage: r.hourly_wage || 10320,
            // 급여방식은 그 달 DB값이 우선. 브라우저 저장값은 DB가 비었을 때만 쓴다.
            //   (예전엔 브라우저값이 먼저라, 관리자가 DB에서 고쳐둔 방식이 지점에서 저장할 때마다
            //    옛 설정으로 되돌아갔다 — 이수림 8월 '실근무 시급제'가 209로 반복해서 풀린 원인)
            salaryType:    pick(r.salary_type, s.salaryType, e.salaryType || 'hourly'),
            monthlySalary: pick(r.monthly_salary, s.monthlySalary, e.monthlySalary || 0),
            // 기본급 시간: DB(work_data._basicHours) 우선 → 브라우저 저장값 → 기존값 (209 되돌아감 방지)
            staffBasicHours: (Number((r.work_data || {})._basicHours) > 0)
              ? Number((r.work_data || {})._basicHours)
              : pick(undefined, s.staffBasicHours, e.staffBasicHours || 209),
            hireDate:        pick(r.hire_date, s.hireDate, e.hireDate || ''),
            resignDate:      pick(r.resign_date, s.resignDate, e.resignDate || ''),
            birthDate:       pick(r.birth_date, s.birthDate, e.birthDate || ''),
            deductionType:   pick(r.deduction_type, s.deductionType, e.deductionType || 'none'),
            // 소득세 방식/비율은 DB 컬럼이 없어 localStorage 전용 → 반드시 복원
            incomeTaxMode:   resolveTaxMode(s.incomeTaxMode, s.manualIncomeTax),
            incomeTaxRate:   pick(undefined, s.incomeTaxRate, e.incomeTaxRate || 0),
            dependents:      pick(undefined, s.dependents, e.dependents || 1),
            manualIncomeTax: pick(r.income_tax, s.manualIncomeTax, e.manualIncomeTax || 0),
            // 소급 소득세는 그 달(DB 행)에만 저장 → localStorage 보조 없이 DB값만 사용
            retroIncomeTax:  (r.retro_income_tax !== undefined && r.retro_income_tax !== null) ? Number(r.retro_income_tax) : (e.retroIncomeTax || 0),
            mealAllowance:   pick(r.meal_allowance, s.mealAllowance, e.mealAllowance || 0),
            mealFromBasic:   (s.mealFromBasic !== undefined ? s.mealFromBasic : (e.mealFromBasic || false)),  // 식대 기본급 분리(localStorage 전용)
            severancePay:    pick(r.severance_pay, s.severancePay, e.severancePay || 0),
          }
          merged.workData = pruneWorkDataToEmployment(merged.workData, merged.hireDate, merged.resignDate, r.emp_type || merged.empType || '')
          return merged
        }))
      }
      // 데이터 없으면 workData 빈 상태 유지 (이미 초기화됐으므로 OK)
    } catch (e) { console.error('데이터 로드 실패:', e) }
  }

  const activeEmp = employees.find(e => e.id === activeEmpId) || employees[0]

  useEffect(() => {
    if (step === 'main' && selectedBranch && activeEmp?.name) {
      loadData(selectedBranch.name, activeEmp.name, activeEmp.year, activeEmp.month, activeEmpId)
    }
  }, [activeEmpId, activeEmp?.month, activeEmp?.year])

  // 지점 메인 화면 진입 시 그 지점의 수정 이력 로드
  useEffect(() => {
    if (step === 'main' && selectedBranch) loadBranchLogs(selectedBranch.name)
  }, [step, selectedBranch])

  useEffect(() => {
    if (selectedBranch) {
      const storageKey = `payroll_backup_${selectedBranch.name}`
      const saved = localStorage.getItem(storageKey)
      if (saved) {
        try {
          const parsed = dropAdminOnly(JSON.parse(saved))
          setEmployees(parsed.map(e => ({ ...e, workData: migrateWorkData(e.workData) })))
          if (parsed.length > 0) setActiveEmpId(parsed[0].id)
        } catch (e) {}
      } else {
        const initialEmp = [{ ...EMPTY_EMP, id: Date.now() }]
        setEmployees(initialEmp)
        setActiveEmpId(initialEmp[0].id)
      }
    }
  }, [selectedBranch])

  useEffect(() => {
    if (selectedBranch && employees.length > 0) {
      const storageKey = `payroll_backup_${selectedBranch.name}`
      localStorage.setItem(storageKey, JSON.stringify(employees))
    }
  }, [employees, selectedBranch])

  const handleBranchChange = () => {
    if (confirm('지점을 변경하시겠습니까? 현재 입력 중인 내용은 이 지점에 자동 저장됩니다.')) {
      setStep('branch')
      setSelectedBranch(null)
      setAuthed(false)
      setPw('')
      setPwError(false)
    }
  }

  function updateEmp(field, value) {
    setEmployees(prev => prev.map(e => {
      if (e.id !== activeEmpId) return e
      const next = { ...e, [field]: value, _dirty: true } // 미저장 수정 표시 → 직원 전환 시 DB값으로 안 덮어쓰게
      // 입사일/퇴사일을 바꾸면 그 범위 밖의 근무표 칸을 즉시 정리(퇴사자 정리)
      if (field === 'hireDate' || field === 'resignDate') {
        next.workData = pruneWorkDataToEmployment(next.workData, next.hireDate, next.resignDate, next.empType || '')
      }
      // DB 컬럼이 없는 고정 설정(입·퇴사일·공제·식대 등)은 별도 키에 영구 저장 → 리셋 방지
      if (EMP_SETTINGS_FIELDS.includes(field) && selectedBranch && next.name) {
        saveEmpSettings(selectedBranch.name, next.name, next)
      }
      return next
    }))
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => autoSave(), 1500)
  }

  // ── 월/연도 변경: 직원마다 따로가 아니라 "전체 직원"에 한 번에 적용 ──
  async function handleMonthChange(newMonth) {
    const emp = employees.find(e => e.id === activeEmpId) || employees[0]
    await changeAllPeriod(emp?.year || new Date().getFullYear(), newMonth)
  }

  async function handleYearChange(newYear) {
    const emp = employees.find(e => e.id === activeEmpId) || employees[0]
    await changeAllPeriod(newYear, emp?.month || (new Date().getMonth() + 1))
  }

  function updateWorkDay(dateStr, field, value) {
    setEmployees(prev => prev.map(e => {
      if (e.id !== activeEmpId) return e
      return {
        ...e,
        _dirty: true, // 미저장 수정 표시 → 직원 전환 시 DB값으로 안 덮어쓰게
        workData: {
          ...e.workData,
          [dateStr]: {
            type: '평', basicH: 0, restH: 0, overtimeH: 0, nightH: 0,
            holidayH: 0, holidayRestH: 0, holidayOtH: 0, holidayNightH: 0,
            timeStart: e.defaultTimeStart, timeEnd: e.defaultTimeEnd,
            ...e.workData[dateStr], [field]: value
          }
        }
      }
    }))
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => autoSave(), 1500)
  }

  // ── 기본 근무 시간을 그 달 평일(월~금) 전체에 일괄 적용 ──
  //   휴무·연차·결근·휴일로 이미 지정한 날은 건드리지 않는다.
  function applyDefaultToWeekdays() {
    const start = activeEmp.defaultTimeStart, end = activeEmp.defaultTimeEnd
    if (!start || !end || start === end) { alert('먼저 위 "기본 근무 시간"을 입력해주세요. (예: 09:00 ~ 18:00)'); return }
    if (!applyDows.length) { alert('적용할 요일을 하나 이상 선택해주세요.'); return }
    const y = activeEmp.year, m = activeEmp.month
    const split = netSplit(start, end, 0, activeEmp.workData?._restFrom)
    const daysInMonth = new Date(y, m, 0).getDate()
    const wd0 = activeEmp.workData || {}

    // ── 휴무('공')는 덮어쓸지 먼저 확인 ──
    //   엑셀 근무기록을 불러오면 근무 없는 날이 전부 '휴무'로 깔린다. 예전에는 휴무도
    //   무조건 보존해서, 그런 달은 선택한 요일이 전부 휴무 → 0일 적용 = "눌러도 적용이 안 됨".
    //   → 휴무가 걸린 날 수를 세어 사용자에게 물어보고, 원하면 덮어쓴다.
    //   (연차·결근·휴일근로는 실제 사건 기록이라 항상 보존)
    const KEEP_TYPES = ['연', '결', '휴']   // 항상 보존
    let dayOffCount = 0
    for (let d = 1; d <= daysInMonth; d++) {
      const dow = new Date(y, m - 1, d).getDay()
      if (!applyDows.includes(dow)) continue
      const ds = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
      if (wd0[ds] && wd0[ds].type === '공') dayOffCount++
    }
    let overwriteDayOff = false
    if (dayOffCount > 0) {
      overwriteDayOff = confirm(
        `선택한 요일 중 ${dayOffCount}일이 "휴무"로 지정돼 있어요.\n\n` +
        `확인 = 그 휴무일도 ${start}~${end} 근무로 바꿉니다.\n` +
        `취소 = 휴무일은 그대로 두고, 나머지 날에만 적용합니다.\n\n` +
        `(연차·결근·휴일근로로 지정한 날은 어느 쪽이든 그대로 둡니다)`
      )
    }

    const newDays = {}
    let count = 0
    for (let d = 1; d <= daysInMonth; d++) {
      const dow = new Date(y, m - 1, d).getDay()
      if (!applyDows.includes(dow)) continue   // 선택한 요일만
      const ds = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
      const cur = wd0[ds]
      if (cur && KEEP_TYPES.includes(cur.type)) continue          // 연차·결근·휴일근로는 항상 보존
      if (cur && cur.type === '공' && !overwriteDayOff) continue   // 휴무는 사용자가 원할 때만 덮어씀
      newDays[ds] = {
        type: '평', basicH: 0, restH: 0, overtimeH: 0,
        holidayH: 0, holidayRestH: 0, holidayOtH: 0, holidayNightH: 0,
        timeStart: start, timeEnd: end,
        daytimeH: split ? split.day : 0, nightH: split ? split.night : 0,
      }
      count++
    }
    setEmployees(prev => prev.map(e => e.id === activeEmpId
      ? { ...e, workData: { ...e.workData, ...newDays }, _dirty: true } : e))
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => autoSave(), 1500)
    const dowLabel = [...applyDows].sort().map(x => ['일','월','화','수','목','금','토'][x]).join('·')
    if (count === 0) {
      alert(
        `적용된 날이 없어요.\n\n` +
        `${dowLabel}요일이 모두 연차·결근·휴일근로로 지정돼 있거나` +
        (dayOffCount > 0 ? `, 휴무 ${dayOffCount}일을 그대로 두기로 하셨어요.\n\n다시 눌러서 "확인"을 선택하면 휴무일에도 적용됩니다.` : ` 해당 요일이 이 달에 없어요.`)
      )
      return
    }
    alert(`${dowLabel}요일 ${count}일에 ${start}~${end} 를 적용했어요.\n(연차·결근·휴일근로로 지정한 날은 그대로 뒀어요)\n확인 후 저장하세요.`)
  }

  // ── 수정 #2: 시간 입력 포커스 아웃 시 자동 포맷 + 기본시간 자동계산 ──
  function handleTimeBlur(dateStr, field, rawVal) {
    const formatted = formatTimeInput(rawVal)
    updateWorkDay(dateStr, field, formatted)

    const currentData = activeEmp.workData[dateStr] || {}
    const start = field === 'timeStart' ? formatted : (currentData.timeStart || activeEmp.defaultTimeStart)
    const end   = field === 'timeEnd'   ? formatted : (currentData.timeEnd   || activeEmp.defaultTimeEnd)

    const isHol = (currentData.type || '평') === '휴'
    const rest = isHol ? (currentData.holidayRestH || 0) : (currentData.restH || 0)
    const split = netSplit(start, end, rest, activeEmp.workData?._restFrom)
    if (split) {
      // 시작~종료 시간을 주간/야간으로 자동 분리 (휴일이면 휴일주간/휴일야간)
      if (isHol) {
        updateWorkDay(dateStr, 'holidayDaytimeH', split.day)
        updateWorkDay(dateStr, 'holidayNightH', split.night)
      } else {
        updateWorkDay(dateStr, 'daytimeH', split.day)
        updateWorkDay(dateStr, 'nightH', split.night)
        autoFixedOt(dateStr, split)
      }
    }
    // 임시 입력 상태 초기화
    setTimeInputs(prev => {
      const next = { ...prev }
      if (next[dateStr]) {
        delete next[dateStr][field === 'timeStart' ? 'start' : 'end']
      }
      return next
    })
  }

  // ── 고정 연장 계약 직원: 퇴근 시간을 늦게 적으면 하루 소정시간(기본 8h)을 넘긴 만큼을 '연장'에 자동 기록 ──
  //   달력에서 연장한 날이 바로 보이게 하고, 한 달 합계가 고정 연장시간을 넘으면 넘친 만큼만 추가 지급된다.
  //   (고정 연장 계약이 아닌 직원은 지금처럼 '연장' 칸을 직접 적는다)
  function autoFixedOt(dateStr, split) {
    const wd = activeEmp.workData || {}
    if (activeEmp.empType !== '직원') return
    if (!(Number(wd._fixedOtH) > 0 || Number(wd._fixedOtPay) > 0)) return
    const dayH = Math.max(0, Number(wd._dayHours) || 0) || 8
    const ot = Math.max(0, Math.round(((split.day || 0) + (split.night || 0) - dayH) * 2) / 2)
    updateWorkDay(dateStr, 'overtimeH', ot)
  }

  function handleTimeChange(dateStr, field, val) {
    setTimeInputs(prev => ({
      ...prev,
      [dateStr]: { ...prev[dateStr], [field === 'timeStart' ? 'start' : 'end']: val }
    }))
  }

  // ── 휴게시간 입력 시 야간에서 자동 차감 후 주간/야간 재계산 ──
  function handleRestChange(dateStr, val, isHol) {
    const restVal = Number(val) || 0
    const currentData = activeEmp.workData[dateStr] || {}
    const start = currentData.timeStart || activeEmp.defaultTimeStart
    const end   = currentData.timeEnd   || activeEmp.defaultTimeEnd
    if (isHol) {
      updateWorkDay(dateStr, 'holidayRestH', restVal)
      const split = netSplit(start, end, restVal, activeEmp.workData?._restFrom)
      if (split) {
        updateWorkDay(dateStr, 'holidayDaytimeH', split.day)
        updateWorkDay(dateStr, 'holidayNightH', split.night)
      }
    } else {
      updateWorkDay(dateStr, 'restH', restVal)
      const split = netSplit(start, end, restVal, activeEmp.workData?._restFrom)
      if (split) {
        updateWorkDay(dateStr, 'daytimeH', split.day)
        updateWorkDay(dateStr, 'nightH', split.night)
        autoFixedOt(dateStr, split)
      }
    }
  }

  // ── 기본 근무시간 입력 포커스 아웃 시 자동 포맷 ──
  function handleDefaultTimeBlur(field, rawVal) {
    const formatted = formatTimeInput(rawVal)
    updateEmp(field, formatted)
  }

  function toggleDayType(dateStr) {
    const current = activeEmp.workData[dateStr]?.type || '평'
    const isStaffEmp = activeEmp.empType === '직원'
    // 직원: 평일 → 휴일근로(휴) → 휴무(공) → 연차(연) → 결근(결) → 평일
    // 알바: 평일 → 휴무(공) → 연차(연) → 결근(결) → 평일  (알바는 휴일 자체가 없음 → '휴' 건너뜀)
    let nextType = '평'
    if (current === '평') nextType = isStaffEmp ? '휴' : '공'
    else if (current === '휴') nextType = '공'
    else if (current === '공') nextType = '연'
    else if (current === '연') nextType = '결'
    else nextType = '평'

    // ── 유형 전환 시 입력해 둔 시간을 그대로 유지 ──
    // 평일은 daytimeH/nightH/restH/overtimeH, 휴일은 holidayDaytimeH/holidayNightH/holidayRestH/holidayOtH
    // 로 칸 이름이 달라서, 그냥 type만 바꾸면 휴일로 전환했을 때 숫자가 0으로 보였음.
    // → 현재 유형에 들어있는 값을 읽어 양쪽 칸에 똑같이 써 둠. 시간(timeStart/timeEnd)은 공용이라 그대로.
    setEmployees(prev => prev.map(e => {
      if (e.id !== activeEmpId) return e
      const existing = e.workData[dateStr] || {}
      const fromHol = current === '휴'
      const h = {
        day:   fromHol ? (existing.holidayDaytimeH || 0) : (existing.daytimeH || 0),
        night: fromHol ? (existing.holidayNightH   || 0) : (existing.nightH   || 0),
        rest:  fromHol ? (existing.holidayRestH    || 0) : (existing.restH    || 0),
        ot:    fromHol ? (existing.holidayOtH      || 0) : (existing.overtimeH || 0),
      }
      return {
        ...e,
        _dirty: true, // 미저장 수정 표시 → 직원 전환 시 DB값으로 안 덮어쓰게
        workData: {
          ...e.workData,
          [dateStr]: {
            ...existing,
            type: nextType,
            daytimeH: h.day, nightH: h.night, restH: h.rest, overtimeH: h.ot,
            holidayDaytimeH: h.day, holidayNightH: h.night, holidayRestH: h.rest, holidayOtH: h.ot,
          }
        }
      }
    }))

    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => autoSave(), 1500)
  }

  // ── 기본급 차감(시간) 직접 입력: workData._deduct = {hours} 에 저장 (DB 컬럼 추가 없이 work_data로 동기화) ──
  function setDeductHours(val) {
    const hours = Math.max(0, parseFloat(val) || 0)
    setEmployees(prev => prev.map(e => {
      if (e.id !== activeEmpId) return e
      const wd = { ...e.workData }
      if (hours > 0) wd._deduct = { hours }
      else delete wd._deduct
      return { ...e, workData: wd, _dirty: true } // 미저장 수정 표시
    }))
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => autoSave(), 1500)
  }

  // ── 식대를 '하루 얼마'로 주기: workData._mealPerDay (근무일 × 금액, 비과세 20만원 한도) ──
  function setMealPerDay(val) {
    const amt = Math.max(0, Math.round(Number(val) || 0))
    setEmployees(prev => prev.map(e => {
      if (e.id !== activeEmpId) return e
      const wd = { ...e.workData }
      if (amt > 0) wd._mealPerDay = amt
      else delete wd._mealPerDay
      return { ...e, workData: wd, _dirty: true }
    }))
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => autoSave(), 1500)
  }

  // ── 휴게 차감 위치: workData._restFrom = 'day' | 'night' (없으면 자동) ──
  //   야간 근무자라도 휴게를 주간대에 쓰는 사람이 있어 직원별로 고정할 수 있게 한다.
  //   (야간에서 빼면 야간수당 0.5배가 줄고, 주간에서 빼면 야간수당이 유지된다)
  function setRestFrom(val) {
    setEmployees(prev => prev.map(e => {
      if (e.id !== activeEmpId) return e
      const wd = { ...e.workData }
      if (val === 'day' || val === 'night') wd._restFrom = val
      else delete wd._restFrom
      // 이미 입력된 날들의 주간/야간을 새 규칙으로 다시 나눈다
      for (const [ds, d] of Object.entries(wd)) {
        if (ds.startsWith('_') || !d || typeof d !== 'object') continue
        const isHol = d.type === '휴'
        const rest = isHol ? (d.holidayRestH || 0) : (d.restH || 0)
        if (!rest || !d.timeStart || !d.timeEnd) continue
        const ns = netSplit(d.timeStart, d.timeEnd, rest, wd._restFrom)
        if (!ns) continue
        wd[ds] = isHol
          ? { ...d, holidayDaytimeH: ns.day, holidayNightH: ns.night }
          : { ...d, daytimeH: ns.day, nightH: ns.night }
      }
      return { ...e, workData: wd, _dirty: true }
    }))
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => autoSave(), 1500)
  }

  // ── 주휴수당 차감(원): workData._whCut 에 저장 ──
  //   예) 마지막 주가 월말에 걸쳐 다음 주 근로가 없어 주휴를 빼야 할 때. 그 달에만 적용.
  function setWhCut(val) {
    const amt = Math.max(0, Math.round(Number(val) || 0))
    setEmployees(prev => prev.map(e => {
      if (e.id !== activeEmpId) return e
      const wd = { ...e.workData }
      if (amt > 0) wd._whCut = amt
      else delete wd._whCut
      return { ...e, workData: wd, _dirty: true }
    }))
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => autoSave(), 1500)
  }

  // ── 추가 지급(소급·미지급 정산): workData._retroPay 에 저장 (과세, 그 달만 적용, DB work_data로 동기화) ──
  function setRetroPay(val) {
    const amt = Math.max(0, Math.round(Number(val) || 0))
    setEmployees(prev => prev.map(e => {
      if (e.id !== activeEmpId) return e
      const wd = { ...e.workData }
      if (amt > 0) wd._retroPay = amt
      else delete wd._retroPay
      return { ...e, workData: wd, _dirty: true }
    }))
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => autoSave(), 1500)
  }

  // ── 기록용 제외: workData._recordOnly = true 면 관리자 이체·집계 총액에서 빼고 기록만 남긴다 ──
  //   (예: 같은 사람이 직원+pt 로 나뉜 경우, pt는 기록만 남기고 금액은 직원에 합산) ──
  function setRecordOnly(on) {
    setEmployees(prev => prev.map(e => {
      if (e.id !== activeEmpId) return e
      const wd = { ...e.workData }
      if (on) wd._recordOnly = true
      else delete wd._recordOnly
      return { ...e, workData: wd, _dirty: true }
    }))
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => autoSave(), 1500)
  }

  // ── 수습 감액(%): workData._probationPct 에 저장 (예: 90 = 임금 90% 지급, 그 달만) ──
  function setProbationPct(val) {
    const p = Math.max(0, Math.min(100, Math.round(Number(val) || 0)))
    setEmployees(prev => prev.map(e => {
      if (e.id !== activeEmpId) return e
      const wd = { ...e.workData }
      if (p > 0 && p < 100) wd._probationPct = p
      else delete wd._probationPct
      return { ...e, workData: wd, _dirty: true }
    }))
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => autoSave(), 1500)
  }

  // ── 고정 야간시간(월): workData._fixedNightH ──
  //   근로계약서에 "야간근로수당(고정) = 13h × 0.5 × 통상시급" 처럼 야간수당을 미리 정액으로 넣어둔 경우.
  //   → 그 시간만큼은 매달 고정으로 주고, 실제 야간이 그 시간을 '넘긴 만큼만' 추가로 준다.
  //   (예: 고정 13h인데 실제 야간이 6.5h면 추가 0원, 16h면 3h 분만 추가)
  function setFixedNightH(val) {
    const h = Math.max(0, Number(val) || 0)
    setEmployees(prev => prev.map(e => {
      if (e.id !== activeEmpId) return e
      const wd = { ...e.workData }
      if (h > 0) wd._fixedNightH = h
      else delete wd._fixedNightH
      return { ...e, workData: wd, _dirty: true }
    }))
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => autoSave(), 1500)
  }

  // ── 계약서 고정 금액: workData._fixedBasic(고정 기본급) · _fixedOtH(고정 연장시간) · _fixedOtPay(고정 연장수당) ──
  //   0이나 빈칸이면 지워서 평소 계산(시급×시간)으로 돌아간다.
  function setContractNum(key, val) {
    const n = Math.max(0, Number(val) || 0)
    setEmployees(prev => prev.map(e => {
      if (e.id !== activeEmpId) return e
      const wd = { ...e.workData }
      if (n > 0) wd[key] = n
      else delete wd[key]
      return { ...e, workData: wd, _dirty: true }
    }))
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => autoSave(), 1500)
  }

  // ── 공제 방식 그 달만 바꾸기: workData._dedType ('4대' | '3.3') ──
  //   신분은 직원 그대로 두고 공제만 3.3%로 하는 경우. 비우면 평소대로(직원 4대 / 알바 3.3).
  //   달이 바뀌어도 안 따라간다(KEEP_SETTINGS 에 넣지 않음) — 한 달짜리 예외라서.
  function setDedType(val) {
    const v = String(val || '')
    setEmployees(prev => prev.map(e => {
      if (e.id !== activeEmpId) return e
      const wd = { ...e.workData }
      if (v === '4대' || v === '3.3') wd._dedType = v
      else delete wd._dedType
      return { ...e, workData: wd, _dirty: true }
    }))
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => autoSave(), 1500)
  }

  // ── 4대보험 기준 보수월액: workData._insBasePension / _insBaseHealth ──
  //   국민연금·건강보험은 그 달 급여가 아니라 공단에 '신고된 보수월액'으로 부과된다.
  //   세무사 급여대장과 금액을 맞추려면 그 값을 여기 적어둔다. (비우면 그 달 과세급여 기준)
  function setInsBase(which, val) {
    const v = Math.max(0, Math.round(Number(val) || 0))
    const key = which === 'health' ? '_insBaseHealth' : '_insBasePension'
    setEmployees(prev => prev.map(e => {
      if (e.id !== activeEmpId) return e
      const wd = { ...e.workData }
      if (v > 0) wd[key] = v
      else delete wd[key]
      return { ...e, workData: wd, _dirty: true }
    }))
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => autoSave(), 1500)
  }

  // ── 1일 소정근로시간: workData._dayHours (결근 공제 기준, 비우면 8시간) ──
  //   주 40시간(209h)이면 하루 8시간이지만, 주 37시간(193h) 계약이면 하루 7.4시간이다.
  //   결근 1일당 8시간을 빼면 그만큼 과다공제가 되므로 계약에 맞춰 지정한다.
  function setDayHours(val) {
    const h = Math.max(0, Number(val) || 0)
    setEmployees(prev => prev.map(e => {
      if (e.id !== activeEmpId) return e
      const wd = { ...e.workData }
      if (h > 0 && h !== 8) wd._dayHours = h
      else delete wd._dayHours
      return { ...e, workData: wd, _dirty: true }
    }))
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => autoSave(), 1500)
  }

  // ── 월급(기본급) 적용 시작일: workData._salaryFrom (YYYY-MM-DD) ──
  //   알바로 먼저 일하다 달 중간에 직원으로 전환된 경우. 입사일이 아니라 '이 날'부터 기본급을 일할한다.
  //   그 전 근무일은 전환 전 시급(_preWage, 비우면 현재 시급)으로 따로 계산해 더한다.
  function setSalaryFrom(val) {
    const v = String(val || '').trim()
    setEmployees(prev => prev.map(e => {
      if (e.id !== activeEmpId) return e
      const wd = { ...e.workData }
      if (/^\d{4}-\d{2}-\d{2}$/.test(v)) wd._salaryFrom = v
      else delete wd._salaryFrom
      return { ...e, workData: wd, _dirty: true }
    }))
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => autoSave(), 1500)
  }

  // ── 전환 전 시급: workData._preWage (_salaryFrom 이전 근무일에 쓸 시급) ──
  function setPreWage(val) {
    const w = Math.max(0, Math.round(Number(val) || 0))
    setEmployees(prev => prev.map(e => {
      if (e.id !== activeEmpId) return e
      const wd = { ...e.workData }
      if (w > 0) wd._preWage = w
      else delete wd._preWage
      return { ...e, workData: wd, _dirty: true }
    }))
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => autoSave(), 1500)
  }

  // ── 식대 일할 안 함: workData._mealFlat (중도 입·퇴사여도 식대는 정액 전액) ──
  function toggleMealFlat() {
    setEmployees(prev => prev.map(e => {
      if (e.id !== activeEmpId) return e
      const wd = { ...e.workData }
      if (wd._mealFlat) delete wd._mealFlat
      else { wd._mealFlat = true; delete wd._mealAttend }
      return { ...e, workData: wd, _dirty: true }
    }))
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => autoSave(), 1500)
  }

  // ── 소속 법인: workData._corp (같은 지점이어도 다른 법인 소속인 사람. 비우면 지점 법인) ──
  //   지점 화면에서는 그대로 같은 지점에 보이고, 관리자 대장·회사 납부액·원천세는 이 법인으로 따로 묶인다.
  function setEmpCorp(val) {
    setEmployees(prev => prev.map(e => {
      if (e.id !== activeEmpId) return e
      const wd = { ...e.workData }
      if (val && CORPS[val]) wd._corp = val
      else delete wd._corp
      return { ...e, workData: wd, _dirty: true }
    }))
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => autoSave(), 1500)
  }

  // ── 식대 출근일 기준 일할: workData._mealAttend ──
  //   계약서 "식대 정액·출근일 기준 일할" → 월 식대 × (재직일 − 결근일) ÷ 그 달 일수. 결근 없는 만근 달은 전액.
  function toggleMealAttend() {
    setEmployees(prev => prev.map(e => {
      if (e.id !== activeEmpId) return e
      const wd = { ...e.workData }
      if (wd._mealAttend) delete wd._mealAttend
      else { wd._mealAttend = true; delete wd._mealFlat }
      return { ...e, workData: wd, _dirty: true }
    }))
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => autoSave(), 1500)
  }

  // ── 기본급 기준시간: workData._basicHours 에 저장 ──
  //   예) 근로계약은 하루 8시간(209h)인데 실근무 7시간이면 183h 로 낮춰 자동 차감.
  //   예전엔 localStorage 에만 있어 재로그인·마감·다른 기기에서 209로 되돌아갔다(식대 분리와 같은 문제).
  //   → DB work_data 에 저장해 항상 유지되게 한다. 209(기본값)면 저장하지 않는다.
  function setBasicHours(val) {
    const h = Math.max(0, Number(val) || 0)
    setEmployees(prev => prev.map(e => {
      if (e.id !== activeEmpId) return e
      const wd = { ...e.workData }
      if (h > 0 && h !== 209) wd._basicHours = h
      else delete wd._basicHours
      // 화면 표시용 필드도 같이 맞춰둔다 (기존 localStorage 보조 저장도 유지)
      const next = { ...e, workData: wd, staffBasicHours: h > 0 ? h : 209, _dirty: true }
      if (selectedBranch && next.name) saveEmpSettings(selectedBranch.name, next.name, next)
      return next
    }))
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => autoSave(), 1500)
  }

  // ── 식대를 기본급에서 분리: workData._mealFromBasic 에 저장 (DB work_data → 마감·재로그인·타 기기 유지) ──
  function setMealFromBasic(on) {
    setEmployees(prev => prev.map(e => {
      if (e.id !== activeEmpId) return e
      const wd = { ...e.workData }
      if (on) wd._mealFromBasic = true
      else delete wd._mealFromBasic
      return { ...e, workData: wd, _dirty: true }
    }))
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => autoSave(), 1500)
  }

  function addEmployee(empType = '알바') {
    const newEmp = {
      ...EMPTY_EMP, id: Date.now(),
      empType,
      year: activeEmp.year, month: activeEmp.month,
      hourlyWage: activeEmp.hourlyWage,
      defaultTimeStart: activeEmp.defaultTimeStart,
      defaultTimeEnd: activeEmp.defaultTimeEnd,
    }
    setEmployees(prev => [...prev, newEmp])
    setActiveEmpId(newEmp.id)
  }

  // ── 수정 이력 기록 (실패해도 본 기능에 영향 없게 fire-and-forget) ──
  function logChange({ action, emp_name, year, month, grand_total, detail }) {
    try {
      fetch('/api/log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          branch: selectedBranch?.name || '',
          actor: selectedBranch?.name || '관리자',
          emp_name, year, month, action, grand_total, detail,
        }),
      }).then(() => {
        // 기록 후 이 지점 이력 새로고침 (살짝 지연: insert 반영 대기)
        if (selectedBranch) setTimeout(() => loadBranchLogs(selectedBranch.name), 600)
      }).catch(() => {})
    } catch (e) {}
  }

  function confirmDelete(id) { setDeleteConfirm(id) }

  async function doDelete() {
    if (!deleteConfirm || employees.length === 1) { setDeleteConfirm(null); return }
    const target = employees.find(e => e.id === deleteConfirm)
    // DB에 저장된 적이 있는 직원이면(이 달 레코드 존재) DB에서도 그 달 레코드를 삭제
    // → 안 그러면 재로그인 시 DB에서 다시 불러와 되살아남
    const dbName = (target?._dbName || target?.name || '').trim()
    if (target && dbName && selectedBranch) {
      try {
        const r = await fetch('/api/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ branch: selectedBranch.name, empName: dbName, year: target.year, month: target.month }),
        })
        const rj = await r.json().catch(() => ({}))
        // 그 달엔 이 사람 기록이 아예 없음 (예: 8월 퇴사자가 9월 명단에 따라와 있는 경우)
        //   → DB에서 지울 게 없으니 명단에서만 빼면 된다. 다른 달 기록은 전혀 건드리지 않는다.
        if (r.status === 404 && rj.matches === 0) {
          const remaining = employees.filter(e => e.id !== deleteConfirm)
          setEmployees(remaining)
          if (activeEmpId === deleteConfirm) setActiveEmpId(remaining[0].id)
          setDeleteConfirm(null)
          alert(`${dbName} 님은 ${target.year}년 ${target.month}월에 저장된 기록이 없어 명단에서만 뺐어요.\n지난달 기록은 그대로 남아 있습니다.`)
          return
        }
        if (!r.ok) {
          // 이름이 달라 못 찾은 경우: 그 달에 있는 이름들을 보여줘 어떤 이름으로 저장돼 있는지 알려준다
          const cands = Array.isArray(rj.candidates) && rj.candidates.length
            ? `\n\n이 달 ${selectedBranch.name}에 저장된 이름:\n${rj.candidates.join(', ')}\n\n(이름을 DB와 똑같이 고쳐 저장한 뒤 다시 삭제해 주세요)`
            : ''
          alert(`'${dbName}' 삭제 실패: ${rj.error || '서버 오류'}${cands}`)
          setDeleteConfirm(null)
          return
        }
        if (rj.matchedName && rj.matchedName !== dbName) {
          alert(`'${rj.matchedName}' 으로 저장돼 있어 그 기록을 삭제했어요.`)
        }
        logChange({ action: '삭제', emp_name: dbName, year: target.year, month: target.month, detail: `${target.year}년 ${target.month}월 레코드 삭제` })
      } catch (e) {
        alert(`'${dbName}' 삭제 중 네트워크 오류가 발생했습니다.`)
        setDeleteConfirm(null)
        return
      }
    }
    const remaining = employees.filter(e => e.id !== deleteConfirm)
    setEmployees(remaining)
    if (activeEmpId === deleteConfirm) setActiveEmpId(remaining[0].id)
    setDeleteConfirm(null)
  }

  function calcWeekPay(week, emp) {
    // ── 주간/야간/휴게/연장 시간을 주별로 합산 (기본·휴일근로 칸 폐지) ──
    let weekDayH = 0, weekNightH = 0, weekRestH = 0, weekOtH = 0, weekRegH = 0
    // 휴일근무를 주간/야간/연장으로 분리해 집계 (연장은 주간/야간에 포함된 가산분이라 합계엔 안 더함)
    let weekHolidayDayH = 0, weekHolidayNightH = 0, weekHolidayOtH = 0
    let hasAbsent = false   // 이 주에 결근이 있으면 = 개근 아님 → 주휴수당 미발생
    week.forEach(day => {
      if (!day) return
      const ds = `${emp.year}-${String(emp.month).padStart(2,'0')}-${String(day).padStart(2,'0')}`
      const d = emp.workData[ds] || {}
      // 결근(결): 예전에 입력한 시간이 남아 있어도 절대 집계하지 않는다(월 집계와 동일).
      //   또한 결근이 있는 주는 소정근로일 개근이 아니므로 주휴수당이 발생하지 않는다.
      if (d.type === '결') { hasAbsent = true; return }
      if (d.type === '공' || d.type === '연') return // 휴무·연차 제외
      if (d.type === '휴' && emp.empType === '직원') {
        // 직원 휴일근로는 일반 주간/야간에 섞지 않고 휴일근무로만 집계 (중복 방지)
        weekHolidayDayH   += d.holidayDaytimeH || 0
        weekHolidayNightH += d.holidayNightH || 0
        weekHolidayOtH    += d.holidayOtH || 0   // 휴일 8시간 초과분(가산) — 위 시간에 포함됨
        weekRestH         += d.holidayRestH || 0
      } else {
        // 평일. (알바의 '휴'는 휴일 가산 없이 평일처럼 처리 → 휴일칸 값을 일반 근무로 합산)
        const albaHol = d.type === '휴'  // 여기 도달 = 알바인데 휴일
        const dDay   = albaHol ? (d.holidayDaytimeH || 0) : (d.daytimeH || 0)
        const dNight = albaHol ? (d.holidayNightH   || 0) : (d.nightH   || 0)
        const dRest  = albaHol ? (d.holidayRestH    || 0) : (d.restH    || 0)
        weekDayH   += dDay
        weekNightH += dNight
        weekRestH  += dRest
        weekOtH    += albaHol ? 0 : (d.overtimeH || 0)
        weekRegH   += dDay + dNight // 주휴 산정용 소정근로(주간+야간)
      }
    })
    const weekHolidayH = weekHolidayDayH + weekHolidayNightH  // 휴일근무 총합(연장은 포함분이라 제외)
    const weekWorkH = weekDayH + weekNightH + weekHolidayH // 휴게·연장 제외(연장은 주간/야간 안에 포함됨), 휴일 포함
    const isStaffNoCalc = (emp.empType === '직원' && emp.salaryType !== 'actual') || emp.salaryType === 'monthly' // 실근무 시급제는 주휴 별도 계산
    // 주휴수당: 소정근로(주간+야간) 시간 기준으로 계산
    return {
      weekDayH, weekNightH, weekRestH, weekOtH, weekWorkH, weekHolidayH,
      weekHolidayDayH, weekHolidayNightH, weekHolidayOtH,
      // 수습(_probationPct) 직원은 주휴도 수습 시급으로 (실근무 시급제 직원)
      weeklyHolidayPay: (isStaffNoCalc || hasAbsent) ? 0 : calcWeeklyHoliday(weekRegH,
        (emp.empType === '직원' && Number(emp.workData?._probationPct) > 0)
          ? Math.round((emp.hourlyWage || 0) * Number(emp.workData._probationPct) / 100) : emp.hourlyWage)
    }
  }

  // ── 수정 #5: 수동 입력 고정값 + 캘린더 계산값 합산 ──
  function calcTotal(emp) {
    const weeks = getWeeksInMonth(emp.year, emp.month)
    let totalWeeklyHoliday = 0
    // 주별 주휴수당 내역(화면 표시·마지막 주 제외용)
    const weeklyHolidayList = weeks.map((week, i) => {
      const p = calcWeekPay(week, emp).weeklyHolidayPay
      const days = week.filter(d => d !== null)
      return { idx: i, pay: p, from: days[0], to: days[days.length - 1] }
    })
    weeklyHolidayList.forEach(w => { totalWeeklyHoliday += w.pay })
    // 주휴수당 차감(원): workData._whCut — 마지막 주 주휴를 빼야 하는 경우 등 수동 조정
    const whCut = Math.max(0, Number(emp.workData?._whCut) || 0)
    totalWeeklyHoliday = Math.max(0, totalWeeklyHoliday - whCut)

    // ── 시간 집계 (기본·휴일근로 칸 폐지, 휴게는 근무시간에서 제외) ──
    let hoursDay = 0, hoursNight = 0, hoursRest = 0, hoursOvertime = 0
    let mDayH = 0, mNightH = 0, mOtH = 0, mHolidayDayH = 0, mHolidayNightH = 0, mHolidayOtH = 0
    let workDays = 0, offDays = 0, annualDays = 0, holidayDays = 0, absentDays = 0
    const absentWeekSet = new Set()  // 결근이 포함된 주(주휴 1회씩만 차감)
    Object.entries(emp.workData).forEach(([ds, d]) => {
      if (ds.startsWith('_')) return   // 메타데이터(근무일 아님) — _deduct·_retroPay·_basicHours·_fixedNightH·_salaryFrom 등
      if (d.type === '결') {                          // 결근
        absentDays++
        const dd = parseYMD(ds)
        if (dd) {
          const dayNum = dd.getDate()
          const wi = weeks.findIndex(w => w.includes(dayNum))
          if (wi >= 0) absentWeekSet.add(wi)
        }
        return
      }
      if (d.type === '공') { offDays++; return }     // 휴무
      if (d.type === '연') { annualDays++; return }   // 연차
      if (d.type === '휴' && emp.empType === '직원') {
        // 직원 휴일근로: 일반 주간/야간과 분리해서 휴일 항목으로만 집계 (중복 방지)
        const dh = (d.holidayDaytimeH || 0) + (d.holidayNightH || 0) + (d.holidayOtH || 0)
        if (dh > 0) { workDays++; holidayDays++ }
        hoursRest      += d.holidayRestH || 0
        mHolidayDayH   += d.holidayDaytimeH || 0
        mHolidayNightH += d.holidayNightH || 0
        mHolidayOtH    += d.holidayOtH || 0
      } else {
        // 평일. (알바의 '휴'는 휴일 가산 없이 평일처럼 처리 → 휴일칸 값을 일반 근무로 합산)
        const albaHol = d.type === '휴'  // 여기 도달 = 알바인데 휴일
        const dDay   = albaHol ? (d.holidayDaytimeH || 0) : (d.daytimeH || 0)
        const dNight = albaHol ? (d.holidayNightH   || 0) : (d.nightH   || 0)
        const dRest  = albaHol ? (d.holidayRestH    || 0) : (d.restH    || 0)
        const dOt    = albaHol ? 0 : (d.overtimeH || 0)
        const dh = dDay + dNight + dOt
        if (dh > 0) workDays++
        hoursDay      += dDay
        hoursNight    += dNight
        hoursRest     += dRest
        hoursOvertime += dOt
        mDayH   += dDay
        mNightH += dNight
        mOtH    += dOt
      }
    })
    // 휴일근무 시간(주간+야간) — 휴일근로수당(×1.5) 산정 기준
    const hoursHolidayWork = mHolidayDayH + mHolidayNightH
    // 총 근로시간: 일반(주간+야간) + 휴일(주간+야간), 휴게 제외.
    //   연장은 주간/야간 안에 포함된 시간이라 합계에 또 더하지 않는다.
    const hoursWork = hoursDay + hoursNight + hoursHolidayWork

    // ── 월급 적용 시작일(_salaryFrom) 이전 = '전환 전(알바) 기간' 분리 ──
    //   알바로 먼저 일하다 달 중간에 직원이 된 경우. 그 전 근무일은 기본급 일할에 넣지 않고
    //   전환 전 시급(_preWage)으로 따로 계산해 더한다. 아래 수당들도 전환 후 시간만 쓴다.
    const preFrom = String(emp.workData?._salaryFrom || '').trim()
    const hasPre  = /^\d{4}-\d{2}-\d{2}$/.test(preFrom)
    let preDayH = 0, preNightH = 0, preOtH = 0, preHolDayH = 0, preHolNightH = 0
    if (hasPre) {
      Object.entries(emp.workData).forEach(([ds, d]) => {
        if (ds.startsWith('_') || !d || typeof d !== 'object') return
        if (ds >= preFrom) return                                  // 전환일 이후는 평소대로
        if (d.type === '공' || d.type === '연' || d.type === '결') return
        // 위 집계 루프와 같은 기준으로 나눈다: 직원의 '휴' 만 휴일 주머니, 나머지는 일반
        if (d.type === '휴' && emp.empType === '직원') {
          preHolDayH   += (d.holidayDaytimeH || 0)
          preHolNightH += (d.holidayNightH   || 0)
        } else {
          const hol = d.type === '휴'
          preDayH   += hol ? (d.holidayDaytimeH || 0) : (d.daytimeH || 0)
          preNightH += hol ? (d.holidayNightH   || 0) : (d.nightH   || 0)
          preOtH    += hol ? 0 : (d.overtimeH || 0)
        }
      })
    }
    // 전환 후(= 월급 기간) 시간 — 수당은 전부 이 값으로 계산한다
    const mNightPost   = mNightH - preNightH
    const mOtPost      = mOtH - preOtH
    const mHolDayPost  = mHolidayDayH - preHolDayH
    const mHolNightPost = mHolidayNightH - preHolNightH
    const hoursHolidayWorkPost = mHolDayPost + mHolNightPost

    // ── 월급제(포괄임금제) 직원: 월급에 연장·야간·휴일수당이 이미 포함된 고정급 ──
    //    → 자동 수당을 위에 더하지 않는다(이중지급 방지). 결근·일할 공제 기준시급만 월급÷209로 환산.
    //    월급(총액)에는 식대(비과세)가 포함 → 과세 기본급 = 월급 − 식대. (시급제/알바는 시급 그대로)
    // 월급제(고정급): 직원뿐 아니라 알바(3.3% 대상)도 쓸 수 있다.
    //   근무기록 없이 '이 금액으로 정해진' 사람 — 시급×시간으로 재계산되면 안 되는 경우.
    const isMonthlySalary = emp.salaryType === 'monthly'
    // 'actual' = 직원인데 실근무 시간 × 시급 + 주휴수당 (계산은 알바식, 공제는 직원 4대보험)
    const isActualHours = emp.salaryType === 'actual'
    // 수습 감액: work_data._probationPct(예:90)면 임금(기본급·수당)을 그 %로 지급. 식대·퇴직금은 감액 안 함. (직원만)
    const probPct = (emp.empType === '직원' && Number(emp.workData?._probationPct) > 0) ? Number(emp.workData._probationPct) : 100
    const probMult = probPct / 100
    const monthlyTaxableBasic = isMonthlySalary
      ? Math.round(Math.max(0, (Number(emp.monthlySalary) || 0) - (emp.mealAllowance || 0)) * probMult)  // 과세 기본급 = (월급 − 식대) × 수습%
      : 0
    const baseWage = isMonthlySalary ? Math.round(monthlyTaxableBasic / 209) : Math.round((emp.hourlyWage || 0) * probMult)
    // 연장수당은 직원만. 포괄임금제면 월급에 포함되어 자동 가산 안 함.
    const autoOvertime        = (emp.empType === '직원' && !isMonthlySalary) ? calcOvertime(mOtPost, baseWage) : 0  // actual 도 직원이므로 연장 가산 적용
    // ── 고정 야간시간(_fixedNightH): 계약서에 야간수당을 월 정액으로 넣어둔 경우 ──
    //   예) "야간근로수당(고정) = 13h × 0.5 × 통상시급 = 74,945원"
    //   → 그 13시간분은 매달 고정으로 주고(중도 입·퇴사면 기본급과 같이 일할),
    //     실제 야간이 13시간을 '넘긴 만큼만' 추가로 준다. 넘지 않으면 추가 0원.
    //   ※ 휴일 야간도 같은 '야간' 이므로 한 주머니로 보고, 휴일야간 가산은 따로 주지 않는다(이중지급 방지).
    const fixedNightH = (emp.empType === '직원' && !isMonthlySalary)
      ? Math.max(0, Number(emp.workData?._fixedNightH) || 0) : 0
    const nightPoolH  = mNightPost + (fixedNightH > 0 ? mHolNightPost : 0)   // 고정 쓰면 휴일야간도 합산
    // 야간수당: 직원 = 야간시간 × 시급 × 0.5(가산). 알바 = 야간시간 × 시급 × 1.5. 포괄임금제면 0(월급 포함).
    const autoNight           = emp.empType === '직원'
      ? (isMonthlySalary ? 0 : (fixedNightH > 0 ? 0 : calcNight(mNightPost, baseWage)))
      : Math.round(mNightPost * emp.hourlyWage * 1.5)
    // 휴일근로수당: 휴일 전체 근무시간(주간+야간) × 시급 × 1.5. 포괄임금제면 0(월급 포함).
    const autoHoliday         = isMonthlySalary ? 0 : calcHoliday(hoursHolidayWorkPost, baseWage)
    const autoHolidayOtPay    = isMonthlySalary ? 0 : calcHolidayOt(mHolidayOtH, baseWage)
    // 휴일야간 가산: 휴일 야간시간 × 시급 × 0.5. 포괄임금제면 0(월급 포함).
    //   고정 야간시간을 쓰면 휴일야간도 위 '야간 주머니'에서 함께 보상되므로 여기선 0.
    const autoHolidayNightPay = (isMonthlySalary || fixedNightH > 0) ? 0 : calcHolidayNight(mHolNightPost, baseWage)

    const isStaff = emp.empType === '직원'
    const isStaffNoCalc = (isStaff && !isActualHours) || isMonthlySalary // 실근무 시급제는 주휴를 따로 계산한다
    // ── 중도 입·퇴사 일할계산 (직원만): 재직일수 / 그 달 총일수 ──
    //   월급(기본급) 적용 시작일이 따로 있으면(알바로 일하다 달 중간에 직원 전환) 그 날부터 일할한다.
    const salaryFrom = String(emp.workData?._salaryFrom || '').trim()
    const proration = calcProration(
      /^\d{4}-\d{2}-\d{2}$/.test(salaryFrom) && (!emp.hireDate || salaryFrom > emp.hireDate)
        ? { ...emp, hireDate: salaryFrom } : emp
    )
    // ── 기본수당: 직원 = 시급 × 209 (중도 입·퇴사 시 일할계산) / 알바 = 주간 근무 × 시급 (야간은 '야간근로' 줄에서 1.5배 별도) ──
    const hoursBaseAlba = mDayH
    // 월급제(포괄)면 과세 기본급 = 월급 − 식대, 시급제면 시급 × 기본급시간(직원별, 기본 209)
    // 기본급 기준시간: DB(work_data._basicHours) 우선 → 화면값 → 209(기본)
    const wdBasicH = Number(emp.workData?._basicHours) || 0
    const basicHours = wdBasicH > 0 ? wdBasicH
      : (Number(emp.staffBasicHours) > 0 ? Number(emp.staffBasicHours) : 209)
    // ── 계약서 고정 기본급(_fixedBasic): 기본급을 시급×시간이 아니라 계약서 금액 그대로 (식대 제외 금액) ──
    //   통상시급에 식대가 들어가 있어 시급×209 로는 계약 금액이 안 나오는 경우 (예: 안양 도주완 2,248,500)
    const fixedBasic = (isStaff && !isMonthlySalary) ? Math.max(0, Math.round(Number(emp.workData?._fixedBasic) || 0)) : 0
    // ── 고정급 계약의 수습: 기본급·고정 연장수당·휴일수당을 각각 수습%(예: 90%)로 지급, 식대는 전액 ──
    //   (사장님 확인 2026-11-05: 총액 기준 조정이 아니라 항목별 90%)
    const fixedOtPayRaw = (isStaff && !isMonthlySalary) ? Math.max(0, Math.round(Number(emp.workData?._fixedOtPay) || 0)) : 0
    const fixedMeal = Math.max(0, Number(emp.mealAllowance) || 0)
    const fixedProbMult = probMult
    const staffMonthlyBasic = isMonthlySalary ? Math.round(monthlyTaxableBasic)
      : fixedBasic > 0 ? Math.round(fixedBasic * fixedProbMult)
      : Math.round(baseWage * basicHours)
    // ── 결근 공제 (직원만): 결근 1일당 시급×하루치 + 결근이 든 주마다 시급×하루치(주휴) ──
    //   연차 없는 직원이 무단결근하면 기본급에서 하루치 + 그 주 주휴를 차감.
    //   하루치는 1일 소정근로시간(_dayHours, 비우면 8). 주 37시간(193h) 계약이면 7.4시간으로 넣어야
    //   8시간씩 빠져 과다공제되는 일이 없다.
    const dayHours = Math.max(0, Number(emp.workData?._dayHours) || 0) || 8
    const absentHours = isStaff ? (absentDays * dayHours + absentWeekSet.size * dayHours) : 0
    const absentDeduction = Math.round(absentHours * baseWage)
    // ── 기본급 수동 차감: 조퇴·지각 등 차감 시간(시간) × 시급을 기본급에서 차감 (직원·알바 공통) ──
    const manualDeductHours = (emp.workData?._deduct?.hours || 0)
    const manualDeduction = Math.round(manualDeductHours * baseWage)
    // ── 조퇴 공제 (직원 고정급만): 날짜별 earlyH(조퇴 시간)를 모아 기본급에서 뺀다.
    //   직원은 기본급이 209(또는 지정) 시간 고정이라, 일찍 간 시간이 저절로 빠지지 않는다 → 여기서 뺀다.
    //   알바·실근무 시급제는 '일한 시간 × 시급'이라 조퇴가 이미 반영돼 있으므로 빼지 않는다(이중 차감 방지).
    //   ※ 조퇴는 결근이 아니므로 주휴수당에는 영향을 주지 않는다(근로기준법상 개근으로 봄).
    const earlyDays = []
    Object.entries(emp.workData).forEach(([ds, d]) => {
      if (ds.startsWith('_') || !d || typeof d !== 'object') return
      if (d.type === '공' || d.type === '연' || d.type === '결') return
      const h = Number(d.earlyH) || 0
      if (h > 0) earlyDays.push({ date: ds, hours: h })
    })
    const earlyHours = earlyDays.reduce((s, x) => s + x.hours, 0)
    const earlyDeduction = (isStaff && !isActualHours) ? Math.round(earlyHours * baseWage) : 0
    // 시급제 직원: 식대를 기본급 안에서 분리(총액 불변). 과세 기본급 = 시급×209 − 식대. (월급제는 이미 월급−식대라 제외)
    const mealFromBasicOn = !!(emp.workData?._mealFromBasic || emp.mealFromBasic)
    // 식대를 기본급에서 분리할 때 빼는 금액은 '실제 지급하는 식대'와 같아야 한다.
    //   중도 입·퇴사로 식대를 일할 지급하는데 기본급에선 전액을 빼면 그 차액만큼 급여가 사라진다.
    //   (예: 양영주 7/14 입사 → 식대 116,130원만 주면서 기본급에선 200,000원을 빼 83,871원 증발)
    const mealCutFromBasic = (isStaff && !isMonthlySalary && mealFromBasicOn && fixedBasic === 0)   // 고정 기본급은 이미 식대를 뺀 금액
      ? Math.round((emp.mealAllowance || 0) * proration.ratio)
      : 0
    // ── 고정 야간수당: 고정시간 × 0.5 × 시급 (기본급과 같이 일할) + 고정시간을 넘긴 만큼만 추가 ──
    //   상한(고정시간)도 재직 비율만큼 본다 — 반달만 다녔으면 고정 13h 가 아니라 그 비율만큼이 기준.
    const fixedNightPay   = fixedNightH > 0 ? Math.round(Math.round(fixedNightH * 0.5 * baseWage) * proration.ratio) : 0
    const fixedNightLimit = fixedNightH > 0 ? fixedNightH * proration.ratio : 0
    const excessNightH    = fixedNightH > 0 ? Math.max(0, nightPoolH - fixedNightLimit) : 0
    const excessNightPay  = fixedNightH > 0 ? calcNight(excessNightH, baseWage) : 0
    // ── 고정 연장수당: 계약서의 고정 연장시간(_fixedOtH)분은 매달 정액, 실제 연장이 그 시간을 넘긴 만큼만 추가 ──
    //   금액(_fixedOtPay)을 적으면 그 금액 그대로(계약서가 100원 단위로 끊은 경우), 비우면 시간 × 1.5 × 통상시급.
    //   기본급과 같이 재직 비율·수습 비율로 일할한다.
    const fixedOtH       = (isStaff && !isMonthlySalary) ? Math.max(0, Number(emp.workData?._fixedOtH) || 0) : 0
    const fixedOtPayIn   = fixedOtPayRaw
    const hasFixedOt     = fixedOtH > 0 || fixedOtPayIn > 0
    const fixedOtPay     = !hasFixedOt ? 0 : Math.round((fixedOtPayIn > 0 ? Math.round(fixedOtPayIn * fixedProbMult) : calcOvertime(fixedOtH, baseWage)) * proration.ratio)
    const fixedOtLimit   = fixedOtH * proration.ratio
    const excessOtH      = hasFixedOt ? Math.max(0, mOtPost - fixedOtLimit) : 0
    const excessOtPay    = hasFixedOt ? calcOvertime(excessOtH, baseWage) : 0

    // ── 전환 전(알바) 기간 급여: 주간·야간시간 × 전환 전 시급 ──
    //   야간은 1배(기본급) + 0.5배(야간수당)로 나눠 넣는다 — 급여대장·명세서에서 항목이 맞도록.
    const preWage   = hasPre ? (Math.max(0, Number(emp.workData?._preWage) || 0) || (emp.hourlyWage || 0)) : 0
    const preHours  = preDayH + preNightH + preHolDayH + preHolNightH
    const preBasic  = hasPre ? Math.round(preHours * preWage) : 0
    const preNight  = hasPre ? Math.round((preNightH + preHolNightH) * preWage * 0.5) : 0

    const totalBasic           = (isActualHours || !(isStaff || isMonthlySalary))
      // 실근무 시급제 직원도 수습이면 수습 시급(baseWage)으로 — 알바는 probMult=1 이라 baseWage=시급 그대로
      ? Math.max(0, Math.round(hoursBaseAlba * (isMonthlySalary ? emp.hourlyWage : baseWage)) + (emp.manualBasic || 0) - manualDeduction)
      : Math.max(0, Math.round(staffMonthlyBasic * proration.ratio) - absentDeduction - manualDeduction - earlyDeduction - mealCutFromBasic) + preBasic
    const totalOvertime        = emp.empType === '직원' ? ((emp.manualOvertime || 0) + (hasFixedOt ? fixedOtPay + excessOtPay : autoOvertime)) : 0
    const totalNight           = (emp.manualNight || 0) + autoNight + fixedNightPay + excessNightPay + preNight
    const totalHoliday         = (emp.manualHoliday || 0) + autoHoliday   // 휴일 전체근무(주간+야간) × 시급 × 1.5 자동계산
    const totalHolidayOtPay    = (emp.manualHolidayOt || 0) + autoHolidayOtPay
    const totalHolidayNightPay = (emp.manualHolidayNight || 0) + autoHolidayNightPay
    const totalWeeklyFinal     = isStaffNoCalc ? (emp.manualWeeklyHoliday || 0) : (emp.manualWeeklyHoliday || 0) + totalWeeklyHoliday
    // 추가 지급(소급·미지급 정산): 과세 급여에 포함 → 3.3%/4대보험 원천징수 적용 (그 달만)
    const retroPay = Math.max(0, Math.round(Number(emp.workData?._retroPay) || 0))
    const grandTotal = totalBasic + totalWeeklyFinal + totalOvertime + totalNight + totalHoliday + totalHolidayOtPay + totalHolidayNightPay + retroPay

    const hoursWeekly = emp.hourlyWage > 0 ? Math.round((totalWeeklyFinal / emp.hourlyWage) * 10) / 10 : 0

    // ── 식대(비과세) · 퇴직금 · 지급액계 · 공제 · 실수령액 ──
    // 식대 일할: 직원 중도 입·퇴사면 근무일 비례로 식대도 줄임 (기본급 일할과 동일 비율). 만근이면 그대로.
    // 식대: 기본은 '월 고정액'(중도 입·퇴사면 일할). _mealPerDay 가 있으면 '근무일 × 하루 금액'으로 준다.
    //   (예: 하루 1만원씩 실제 나온 날만 지급 — 비과세 한도 월 20만원은 넘지 않게 자른다)
    const mealPerDay = Math.max(0, Number(emp.workData?._mealPerDay) || 0)
    const mealAttend = isStaff && !!emp.workData?._mealAttend
    const mealAttendDays = mealAttend ? Math.max(0, (proration.activeDays || 0) - absentDays) : 0
    // _probMeal: 수습 감액을 식대에도 적용 (계약이 '월 지급 총액의 90%'인 사람 — 김진희·김현우). 그 달만.
    const mealProb = (isStaff && emp.workData?._probMeal) ? probMult : 1
    const meal = mealPerDay > 0
      ? Math.min(200000, Math.round(mealPerDay * workDays))
      : mealAttend
      ? Math.round((emp.mealAllowance || 0) * mealProb * mealAttendDays / (proration.monthDays || 30))
      : Math.round((emp.mealAllowance || 0) * mealProb * ((isStaff && !emp.workData?._mealFlat) ? proration.ratio : 1))
    const severance = emp.severancePay || 0                   // 퇴직금 (4대보험·소득세 제외)
    const grossPay = grandTotal + meal + severance            // 지급액계 (과세 + 비과세 + 퇴직금)
    const deductions = calcDeductions(grandTotal, emp)        // 공제는 과세급여(식대·퇴직금 제외) 기준
    const netPay = grossPay - deductions.total                // 실지급액

    return { totalBasic, totalWeeklyHoliday: totalWeeklyFinal, totalOvertime, totalNight, totalHoliday, totalHolidayOtPay, totalHolidayNightPay, grandTotal,
      retroPay, basicHours,
      meal, mealPerDay, mealAttendDays, severance, grossPay,
      hoursDay, hoursNight, hoursRest, hoursOvertime, hoursWork, hoursWeekly, hoursBaseAlba, isStaff, isActualHours,
      hoursOvertimePay: mOtH, hoursNightPay: mNightH, hoursHolidayDay: mHolidayDayH, hoursHolidayOt: mHolidayOtH, hoursHolidayNight: mHolidayNightH,
      hoursHolidayWork, proration, staffMonthlyBasic, isMonthlySalary, baseWage,
      absentDays, absentWeeks: absentWeekSet.size, absentDeduction, dayHours,
      fixedNightH, fixedNightPay, fixedNightLimit, excessNightH, excessNightPay, nightPoolH,
      fixedBasic, hasFixedOt, fixedOtH, fixedOtPay, fixedOtLimit, excessOtH, excessOtPay, mOtPost, fixedProbMult, fixedMeal, fixedOtPayRaw,
      hasPre, preFrom, preWage, preHours, preDayH, preNightH, preBasic, preNight,
      manualDeductHours, manualDeduction, earlyHours, earlyDeduction, earlyDays,
      weeklyHolidayList, whCut, mealCutFromBasic,
      deductions, netPay, totalDeduction: deductions.total,
      workDays, offDays, annualDays, holidayDays }
  }

  // ── 출력 문서용 합계: 급여명세서·근무표 엑셀은 개별 '공제 방식' 설정과 무관하게
  //   이체 화면·요약과 동일하게 직원=4대보험 / 알바=3.3% 를 강제 적용한다.
  //   (그래야 명세서의 '실지급액'이 실제 이체액과 정확히 일치한다.)
  function docDedType(emp) {
    return DED_TYPES.includes(emp?.workData?._dedType) ? emp.workData._dedType
      : ((emp?.empType === '직원') ? '4대' : '3.3')
  }
  // 3.3%(사업소득)는 '지급명세서', 그 외는 '급여명세서'
  function slipName(emp) { return docDedType(emp) === '3.3' ? '지급명세서' : '급여명세서' }
  function calcTotalForDoc(emp) {
    const t = calcTotal(emp)
    const forcedType = docDedType(emp)
    const ded = calcDeductions(t.grandTotal, { ...emp, deductionType: forcedType })
    return { ...t, deductions: ded, totalDeduction: ded.total, netPay: t.grossPay - ded.total }
  }

  // ── 자동저장: 로컬스토리지에만 저장 (Supabase 호출 없음) ──
  function autoSave() {
    if (!selectedBranch) return
    const emp = employees.find(e => e.id === activeEmpId)
    if (!emp || !emp.name) return
    const storageKey = `payroll_backup_${selectedBranch.name}`
    localStorage.setItem(storageKey, JSON.stringify(employees))
  }

  // ── Supabase 저장: 임시저장/최종마감 버튼 클릭 시에만 호출 ──
  async function doSaveEmp(emp, status = 'saved') {
    if (!emp || !emp.name || !selectedBranch) return false
    // ── 이름이 바뀐 직원이면, 먼저 옛 이름 레코드를 새 이름으로 정리(전월 포함) → 중복 생성 방지 ──
    const newName = emp.name.trim()
    if (emp._dbName && emp._dbName.trim() && emp._dbName.trim() !== newName) {
      try {
        const rr = await fetch('/api/rename', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ branch: selectedBranch.name, oldName: emp._dbName.trim(), newName })
        })
        if (!rr.ok) {
          const ej = await rr.json().catch(() => ({}))
          alert(`'${emp._dbName.trim()}' → '${newName}' 이름 변경 실패: ${ej.error || '오류'}`)
          return false
        }
        logChange({ action: '이름변경', emp_name: newName, year: emp.year, month: emp.month, detail: `${emp._dbName.trim()} → ${newName}` })
        // 로컬 설정(입·퇴사일·식대 등) 키도 새 이름으로 이동
        try {
          const all = loadAllEmpSettings(selectedBranch.name)
          if (all[emp._dbName.trim()]) {
            all[newName] = all[emp._dbName.trim()]
            delete all[emp._dbName.trim()]
            localStorage.setItem(empSettingsKey(selectedBranch.name), JSON.stringify(all))
          }
        } catch (e) {}
      } catch (e) {
        alert('이름 변경 중 네트워크 오류가 발생했습니다.')
        return false
      }
    }
    const totals = calcTotal(emp)
    const payload = {
      branch: selectedBranch.name,
      emp_name: emp.name,
      emp_type: emp.empType || '알바',
      resident_id: emp.residentId || '',
      phone: emp.phone || '',
      email: emp.email || '',
      account_number: emp.accountNumber || '',
      hourly_wage: emp.hourlyWage,
      salary_type: emp.salaryType || 'hourly',
      monthly_salary: Number(emp.monthlySalary) || 0,
      scheduled_hours: emp.scheduledHours || 8,
      default_time: `${emp.defaultTimeStart}~${emp.defaultTimeEnd}`,
      year: emp.year,
      month: emp.month,
      work_data: emp.workData,
      special_note: emp.specialNote || '',
      status,
      totalBasic: totals.totalBasic,
      totalWeeklyHoliday: totals.totalWeeklyHoliday,
      totalOvertime: totals.totalOvertime,
      totalNight: totals.totalNight,
      totalHoliday: totals.totalHoliday,
      totalHolidayOtPay: totals.totalHolidayOtPay,
      totalHolidayNightPay: totals.totalHolidayNightPay,
      grandTotal: totals.grandTotal,
      // ── 여러 기기 공유용 고정 설정 (DB 저장) ──
      hire_date:      emp.hireDate || '',
      resign_date:    emp.resignDate || '',
      birth_date:     emp.birthDate || '',
      deduction_type: emp.deductionType || 'none',
      // 비율(%) 입력이면 과세급여 기준 계산된 소득세 금액을 저장 (관리자 화면·타 기기 일치용)
      income_tax:     totals.deductions.incomeTax,   // 계산된 소득세(간이세액표/비율/직접입력 공통) 그대로 저장
      retro_income_tax: Number(emp.retroIncomeTax) || 0,
      meal_allowance: emp.mealAllowance || 0,
      severance_pay:  emp.severancePay || 0,
      // 불러온 그 달·그 이름 기록일 때만 비교 (달을 옮겨 새로 만드는 기록은 비교할 게 없다)
      expected_fp: (emp._fp && emp._fpKey === `${emp.year}-${emp.month}-${emp.name.trim()}`) ? emp._fp : null,
    }
    try {
      const res = await fetch('/api/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      })
      if (res.status === 409) {
        alert(`⚠ ${emp.name.trim()} 님 기록이 이 화면을 연 뒤에 다른 곳에서 바뀌었습니다.\n\n지금 저장하면 바뀐 내용이 지워지므로 저장하지 않았습니다.\n새로고침(F5)해서 최신 내용을 불러온 뒤, 고칠 부분을 다시 입력해 주세요.`)
        return false
      }
      if (res.ok) {
        const saved = (await res.json().catch(() => ({}))).data
        const fp = saved ? rowFingerprint(saved) : null
        const fpKey = `${emp.year}-${emp.month}-${emp.name.trim()}`
        setEmployees(prev => prev.map(e => e.id === emp.id ? { ...e, status, _dbName: emp.name.trim(), _dirty: false, ...(fp ? { _fp: fp, _fpKey: fpKey } : {}) } : e))
        logChange({ action: status === 'final' ? '마감' : '저장', emp_name: emp.name.trim(), year: emp.year, month: emp.month, grand_total: totals.grandTotal })
        return true
      } else {
        const errData = await res.json()
        console.error('저장 API 오류:', errData)
        return false
      }
    } catch (e) {
      console.error('저장 실패:', e)
      return false
    }
  }

  async function doSave(emp, status = 'saved') {
    await doSaveEmp(emp, status)
  }


  // ── DB 레코드 → 화면용 직원 객체 변환 (초기 로드·기간 변경 공용) ──
  //   work_data._adminOnly 인 사람은 지점 화면 명단에서 빼고 관리자 페이지에만 보인다.
  //   (예: 익산점 이태서 — 급여대장·이체에는 들어가지만 지점에서 근무표를 짜지는 않는다)
  //   지점에서 저장·삭제는 사람 단위로만 일어나므로, 명단에서 빠져도 DB 기록은 그대로 남는다.
  function parseEmployeesFromDB(data, branchName, fallbackYr, fallbackMo, opts = {}) {
    const settingsMap = loadAllEmpSettings(branchName)
    // DB 값 우선, 비어있으면 브라우저 저장값(보조)으로 채움
    const pick = (dbVal, lsVal, dflt) => {
      if (dbVal !== undefined && dbVal !== null && dbVal !== '') return dbVal
      if (lsVal !== undefined && lsVal !== null && lsVal !== '') return lsVal
      return dflt
    }
    const rows = opts.includeAdminOnly ? (data || [])
      : (data || []).filter(r => !((r.work_data || {})._adminOnly))
    return rows.map(r => {
      const s = settingsMap[r.emp_name] || {}
      const emp = {
        ...EMPTY_EMP,
        id: Date.now() + Math.random(),
        name: r.emp_name || '',
        _dbName: r.emp_name || '',   // DB에 저장된 원래 이름 (이름 변경 감지용)
        // 불러온 순간의 기록 지문 — 저장 때 DB와 비교해 그사이 바뀌었으면 막는다 (옛 화면 덮어쓰기 방지)
        _fp: rowFingerprint(r),
        _fpKey: `${r.year}-${r.month}-${r.emp_name}`,
        residentId: r.resident_id || '',
        phone: r.phone || '',
        email: r.email || '',
        accountNumber: r.account_number || '',
        empType: r.emp_type || '알바',
        hourlyWage: r.hourly_wage || 10320,
        salaryType: pick(r.salary_type, s.salaryType, 'hourly'),        // 급여방식은 그 달 DB값 우선
        monthlySalary: pick(r.monthly_salary, s.monthlySalary, 0),
        // 기본급 시간: DB(work_data._basicHours) 우선 → 브라우저 저장값 → 209
        staffBasicHours: (Number((r.work_data || {})._basicHours) > 0)
          ? Number((r.work_data || {})._basicHours)
          : pick(undefined, s.staffBasicHours, 209),
        scheduledHours: r.scheduled_hours || 8,
        defaultTimeStart: r.default_time ? r.default_time.split('~')[0] : '00:00',
        defaultTimeEnd: r.default_time ? r.default_time.split('~')[1] : '00:00',
        workData: migrateWorkData(r.work_data || {}),
        specialNote: r.special_note || '',
        status: r.status || 'saved',
        year: r.year || fallbackYr,
        month: r.month || fallbackMo,
        // ── 고정 설정: DB 우선 + 브라우저 저장값 보조 ──
        hireDate:        pick(r.hire_date, s.hireDate, ''),
        resignDate:      pick(r.resign_date, s.resignDate, ''),
        birthDate:       pick(r.birth_date, s.birthDate, ''),
        deductionType:   pick(r.deduction_type, s.deductionType, 'none'),
        incomeTaxMode:   resolveTaxMode(s.incomeTaxMode, s.manualIncomeTax),
        incomeTaxRate:   pick(undefined, s.incomeTaxRate, 0),
        dependents:      pick(undefined, s.dependents, 1),
        manualIncomeTax: pick(r.income_tax, s.manualIncomeTax, 0),
        retroIncomeTax:  (r.retro_income_tax !== undefined && r.retro_income_tax !== null) ? Number(r.retro_income_tax) : 0,  // 소급 소득세는 그 달에만
        mealAllowance:   pick(r.meal_allowance, s.mealAllowance, 0),
        mealFromBasic:   (s.mealFromBasic !== undefined ? s.mealFromBasic : false),  // 식대 기본급 분리(localStorage 전용)
        severancePay:    pick(r.severance_pay, s.severancePay, 0),   // DB 우선 + 브라우저 저장값 보조 (여러 기기 공유)
      }
      // 퇴사일이 있으면 그 범위 밖 근무표도 정리
      emp.workData = pruneWorkDataToEmployment(emp.workData, emp.hireDate, emp.resignDate, emp.empType || '')
      return emp
    })
  }

  // ── 연도/월을 전체 직원에 한 번에 적용하고 그 기간 데이터를 모두 불러오기 ──
  //   (직원마다 따로 바꾸지 않고, 한 번 바꾸면 같은 지점 전 직원이 같은 기간으로 이동)
  async function changeAllPeriod(newYear, newMonth) {
    // 달을 바꾸면 '그 달에만 해당하는 값'은 비운다.
    //   근무표(workData) · 이달의 특이사항(specialNote) · 소급 소득세(retroIncomeTax)
    //   → 안 비우면 7월 특이사항이 8·9월에 그대로 따라붙어 그대로 저장돼 버린다.
    // 달이 바뀌어도 '그 사람의 설정'은 들고 간다. 근무표·그 달에만 쓰는 값만 버린다.
    //   들고 감: 휴게 빼는 위치(_restFrom) · 하루 식대(_mealPerDay) · 식대 기본급분리(_mealFromBasic) · 기본급 기준시간(_basicHours)
    //          · 고정 야간시간(_fixedNightH) · 고정 기본급(_fixedBasic) · 고정 연장(_fixedOtH/_fixedOtPay)
    //          · 1일 소정시간(_dayHours) · 식대 정액(_mealFlat)
    //   ※ 월급 시작일(_salaryFrom)·전환 전 시급(_preWage)은 그 달 한정이라 안 들고 간다
    //   버림  : 날짜별 근무기록 · 조퇴차감(_deduct) · 주휴차감(_whCut) · 추가지급(_retroPay) · 기록용(_recordOnly)
    //   ※ 수습 감액(_probationPct)은 일부러 안 들고 간다 — 3개월이 지나도 계속 깎이면 임금체불이 되므로
    //     매달 다시 확인해서 넣도록 한다.
    const KEEP_SETTINGS = ['_restFrom', '_mealPerDay', '_mealFromBasic', '_basicHours', '_fixedNightH', '_fixedBasic', '_fixedOtH', '_fixedOtPay', '_dayHours', '_mealFlat', '_mealAttend','_insBasePension', '_insBaseHealth', '_adminOnly', '_empCode', '_corp', '_noTransfer']
    const carrySettings = (wd) => {
      const out = {}
      for (const k of KEEP_SETTINGS) if (wd && wd[k] !== undefined && wd[k] !== null) out[k] = wd[k]
      return out
    }
    const freshMonth = (e) => ({ ...e, year: newYear, month: newMonth, workData: carrySettings(e.workData), specialNote: '', retroIncomeTax: 0 })
    setPrevMonthNotice(null)   // 직접 달을 고르면 '지난달 표시 중' 안내는 닫는다
    if (!selectedBranch) {
      setEmployees(prev => prev.map(freshMonth))
      return
    }
    const storageKey = `payroll_backup_${selectedBranch.name}`
    localStorage.setItem(storageKey, JSON.stringify(employees))
    const keepActiveName = (employees.find(e => e.id === activeEmpId) || employees[0])?.name
    try {
      const res = await fetch(`/api/load-all?branch=${encodeURIComponent(selectedBranch.name)}&year=${newYear}&month=${newMonth}`)
      const result = await res.json()
      const dbData = (result && result.success && Array.isArray(result.data)) ? result.data : []
      const parsed = parseEmployeesFromDB(dbData, selectedBranch.name, newYear, newMonth)
      const byName = {}
      parsed.forEach(p => { byName[p.name] = p })
      // 현재 로스터 유지 + DB값 병합 (DB에 없는 직원은 근무표만 비우고 기간만 바꿈)
      const merged = employees.map(e => {
        const hit = byName[e.name]
        if (hit) { delete byName[e.name]; return { ...hit, id: e.id } }
        return freshMonth(e)
      })
      // 현재 로스터에 없던 DB 직원은 새로 추가
      Object.keys(byName).forEach(n => merged.push(byName[n]))
      setEmployees(merged)
      const act = merged.find(e => e.name === keepActiveName) || merged[0]
      if (act) setActiveEmpId(act.id)
      try { localStorage.setItem(storageKey, JSON.stringify(merged)) } catch (e) {}
    } catch (e) {
      console.error('기간 변경 로드 실패:', e)
      setEmployees(prev => prev.map(freshMonth))
    }
  }

  // ── DB에서 해당 지점 이번달 전체 직원 데이터 불러오기 ──
  // ── 관리자 이체표에서 이름을 눌렀을 때: 그 사람의 근무 달력으로 바로 이동 ──
  //   지점·연월을 그대로 열고 해당 직원 탭을 선택한다. (관리자로 되돌아갈 수 있게 표시도 남김)
  const [fromAdmin, setFromAdmin] = useState(false)
  async function openEmployeeFromAdmin(branchName, empName, yr, mo) {
    const br = BRANCHES.find(b => b.name === branchName)
    if (!br) { alert(`'${branchName}' 지점을 찾을 수 없어요.`); return }
    try {
      const res = await fetch(`/api/load-all?branch=${encodeURIComponent(branchName)}&year=${yr}&month=${mo}`)
      const result = await res.json()
      const rows = (result && result.success && result.data) ? result.data : []
      if (!rows.length) { alert(`${branchName} ${yr}년 ${mo}월 기록이 없어요.`); return }
      // 관리자가 직접 이름을 눌러 연 것이므로 '관리자 전용'인 사람도 함께 띄운다
      const loaded = parseEmployeesFromDB(rows, branchName, yr, mo, { includeAdminOnly: true })
      // 이름 그대로 → 정규화(존칭·마커 제거) 순으로 찾는다
      const hit = loaded.find(e => e.name === empName)
        || loaded.find(e => normName(e.name) === normName(empName))
        || loaded[0]
      setEmployees(loaded)
      setActiveEmpId(hit.id)
      // 관리자 전용이 섞인 명단은 브라우저에 저장하지 않는다.
      //   저장하면 다음에 그 지점으로 그냥 로그인했을 때 명단이 되살아난다.
      const hasAdminOnly = rows.some(r => (r.work_data || {})._adminOnly)
      if (!hasAdminOnly) {
        try { localStorage.setItem(`payroll_backup_${branchName}`, JSON.stringify(loaded)) } catch (e) {}
      }
      setSelectedBranch(br)
      setAuthed(true)
      setFromAdmin(true)
      setStep('main')
      if (typeof window !== 'undefined') window.scrollTo({ top: 0 })
    } catch (e) {
      alert('직원 화면을 여는 중 오류가 났어요. 다시 시도해 주세요.')
    }
  }

  async function loadAllEmployees(branchName) {
    setPrevMonthNotice(null)   // 지점을 새로 열 때마다 초기화 (지난달을 띄울 때만 아래에서 다시 켬)
    const now = new Date()
    const yr = now.getFullYear()
    const mo = now.getMonth() + 1
    const parseEmployees = (data, fy, fm) => parseEmployeesFromDB(data, branchName, fy, fm)

    // DB에서 받은 데이터를 화면에 반영하고, 그 지점의 옛 임시저장값(localStorage)도
    // DB값으로 덮어써서 "옛날 잘못된 값이 화면을 가리는" 문제를 차단한다.
    const applyLoaded = (loaded) => {
      setEmployees(loaded)
      setActiveEmpId(loaded[0].id)
      try {
        localStorage.setItem(`payroll_backup_${branchName}`, JSON.stringify(loaded))
      } catch (e) {}
    }

    try {
      // 1) 현재 달 먼저 시도
      const res = await fetch(`/api/load-all?branch=${encodeURIComponent(branchName)}&year=${yr}&month=${mo}`)
      const result = await res.json()
      if (result.success && result.data && result.data.length > 0) {
        applyLoaded(parseEmployees(result.data, yr, mo))
        return true
      }

      // 2) 현재 달 데이터 없으면 이전 달 시도
      //    (월초엔 지난달 급여를 마무리하는 경우가 많아 지난달을 띄운다.
      //     단, 이번 달 화면인 줄 알고 지우거나 고치면 '지난달' 기록이 바뀌므로 화면 위에 크게 알린다)
      const prevMo = mo === 1 ? 12 : mo - 1
      const prevYr = mo === 1 ? yr - 1 : yr
      const res2 = await fetch(`/api/load-all?branch=${encodeURIComponent(branchName)}&year=${prevYr}&month=${prevMo}`)
      const result2 = await res2.json()
      if (result2.success && result2.data && result2.data.length > 0) {
        applyLoaded(parseEmployees(result2.data, prevYr, prevMo))
        setPrevMonthNotice({ shownY: prevYr, shownM: prevMo, curY: yr, curM: mo })
        return true
      }
    } catch (e) {
      console.error('직원 데이터 불러오기 실패:', e)
    }
    return false
  }

  async function handleManualSave(targetStatus) {
    if (saving) return  // 중복 클릭 방지
    // ── 이름이 있는 모든 직원을 한 번에 DB 저장 (예전엔 '선택된 한 명'만 저장돼 나머지가 사라졌음) ──
    const targets = employees.filter(e => e.name && e.name.trim())
    if (targets.length === 0) { alert('직원 이름을 입력해주세요.'); return }

    setSaving({ done: 0, total: targets.length })
    const failed = []
    for (let i = 0; i < targets.length; i++) {
      const emp = targets[i]
      // 임시저장은 이미 '최종마감'된 직원을 굳이 되돌리지 않음 / 최종마감은 전원 final
      const st = targetStatus === 'final' ? 'final' : (emp.status === 'final' ? 'final' : 'saved')
      const success = await doSaveEmp(emp, st)
      if (!success) failed.push(emp.name)
      setSaving({ done: i + 1, total: targets.length })
    }
    setSaving(null)

    if (failed.length > 0) {
      alert(`⚠️ ${targets.length}명 중 ${failed.length}명 저장 실패: ${failed.join(', ')}\n인터넷 연결을 확인하고 다시 시도해주세요.`)
    } else {
      alert(targetStatus === 'final'
        ? `✅ 전체 ${targets.length}명 최종 마감 완료!`
        : `💾 전체 ${targets.length}명 임시 저장 완료!`)
    }
  }

  // ── 직전 달 소득세(+지방세)를 이번 달 '소급 소득세'로 자동 입력 (직원 전체 · 부양가족 1명 기준) ──
  const [retroBusy, setRetroBusy] = useState(false)
  //   onlyActive=true 면 지금 보고 있는 직원 1명에게만 적용 (전체 일괄 적용과 분리)
  async function applyPrevMonthTaxRetro(onlyActive = false) {
    if (retroBusy || saving || !selectedBranch) return
    const cur = employees.find(e => e.id === activeEmpId) || employees[0]
    const staff = onlyActive
      ? (cur && cur.empType === '직원' && cur.name && cur.name.trim() ? [cur] : [])
      : employees.filter(e => e.empType === '직원' && e.name && e.name.trim())
    if (!staff.length) {
      alert(onlyActive ? '지금 선택된 사람이 이름이 있는 "직원"이 아니에요.' : '이 지점에 직원이 없습니다.')
      return
    }
    // 기본은 직전 달이지만, 몇 달 전 것을 못 뗀 경우도 있어(예: 5월분을 7월에) 월을 고를 수 있게 한다.
    let py = cur.year, pm = cur.month - 1
    if (pm < 1) { pm = 12; py -= 1 }
    const who = onlyActive ? `${staff[0].name} 님만` : `${staff.length}명 직원(지점 전체)의`
    const ans = prompt(
      `${who} 소득세(+지방소득세)를 ${cur.month}월 '소급 소득세'로 자동 입력합니다.\n` +
      `· 간이세액표 · 부양가족 1명 기준\n\n` +
      `몇 월분 소득세를 소급할까요? (숫자만, 예: 5)\n` +
      `※ 그 달 급여가 앱에 저장돼 있어야 계산됩니다.`,
      String(pm)
    )
    if (ans === null) return
    const want = Math.round(Number(String(ans).replace(/[^0-9]/g, '')))
    if (!(want >= 1 && want <= 12)) { alert('1~12 사이의 월을 입력해주세요.'); return }
    // 고른 달이 이번 달보다 크면 작년으로 본다 (예: 이번 8월인데 12월 선택 → 작년 12월)
    py = cur.year; pm = want
    if (want >= cur.month) py = cur.year - 1
    if (!confirm(`${who} ${py}년 ${pm}월 소득세(+지방소득세)를 ${cur.year}년 ${cur.month}월 '소급 소득세'로 넣습니다.\n\n계속할까요?`)) return
    setRetroBusy(true)
    // 1) 각 직원 직전 달 과세급여 → 소급액(소득세+지방세) 계산
    const results = []
    for (const e of staff) {
      let gross = 0, incomeTax = 0, localTax = 0, retro = 0, found = false
      // 직전 달 이름이 다를 수 있어(예: '손수형님g') 현재 이름 → _dbName 순으로 조회
      const tryNames = [e.name, e._dbName].filter((n, i, a) => n && n.trim() && a.indexOf(n) === i)
      for (const nm of tryNames) {
        try {
          const res = await fetch(`/api/load?branch=${encodeURIComponent(selectedBranch.name)}&name=${encodeURIComponent(nm)}&year=${py}&month=${pm}`)
          const r = await res.json()
          if (r.success && r.data) {
            found = true
            gross = Number(r.data.grand_total) || 0
            const t = gross > 0 ? lookupSimpleTax(gross, 1) : 0   // 부양가족 1명 고정
            incomeTax = (t === null || t === undefined) ? 0 : t
            localTax = floor10(incomeTax * 0.1, py, pm)     // 지방소득세 = 소득세 10% (그 달 기준 절사)
            retro = incomeTax + localTax
            break
          }
        } catch {}
      }
      results.push({ id: e.id, name: e.name, gross, incomeTax, localTax, retro, found })
    }
    // 2) 상태 반영 (소급 칸 채우기)
    const patched = employees.map(emp => {
      const hit = results.find(x => x.id === emp.id)
      return hit ? { ...emp, retroIncomeTax: hit.retro, _dirty: true } : emp
    })
    setEmployees(patched)
    // 3) 바로 저장까지 (직원 전원) — 버튼 한 번으로 계산+저장 완료
    setSaving({ done: 0, total: staff.length })
    let done = 0
    const failed = []
    for (const e of staff) {
      const emp = patched.find(x => x.id === e.id)
      const ok = await doSaveEmp(emp, emp.status === 'final' ? 'final' : 'saved')
      if (!ok) failed.push(e.name)
      setSaving({ done: ++done, total: staff.length })
    }
    setSaving(null)
    setRetroBusy(false)
    const lines = results.map(x => x.found
      ? `· ${x.name}: ${pm}월 과세급여 ${x.gross.toLocaleString()} → 소득세 ${x.incomeTax.toLocaleString()} + 지방세 ${x.localTax.toLocaleString()} = 소급 ${x.retro.toLocaleString()}원`
      : `· ${x.name}: ⚠️ ${pm}월 기록 없음 (그 달 입사 전이거나 이름이 다름 → 확인 후 다시 실행)`
    ).join('\n')
    const notFound = results.filter(x => !x.found).map(x => x.name)
    alert(
      (failed.length ? `⚠️ ${failed.length}명 저장 실패: ${failed.join(', ')}\n\n` : `✅ ${cur.month}월 소급 소득세 자동 적용 + 저장 완료 (${onlyActive ? staff[0].name + ' 님 1명' : '직원 ' + results.length + '명'})\n\n`) +
      lines +
      (notFound.length ? `\n\n※ ${pm}월 기록을 못 찾은 직원: ${notFound.join(', ')}\n   - 그 달 입사 전이면 소급 없음(정상)\n   - 이름이 달랐으면(예: 5월 '손수형님g') ${pm}월 탭에서 이름을 6월과 똑같이 정정·저장한 뒤 이 버튼을 다시 누르세요.` : '')
    )
  }

  // ── 소급 소득세 되돌리기(0원으로) — 잘못 눌렀을 때 취소용 ──
  //   onlyActive=true 면 지금 보고 있는 직원만, false 면 소급이 들어간 직원 전체
  async function clearPrevMonthTaxRetro(onlyActive = false) {
    if (retroBusy || saving || !selectedBranch) return
    const cur = employees.find(e => e.id === activeEmpId) || employees[0]
    // 소급이 실제로 들어가 있는 사람만 대상 (0원인 사람은 저장할 필요 없음)
    const targets = (onlyActive ? [cur] : employees)
      .filter(e => e && e.name && e.name.trim() && (Number(e.retroIncomeTax) || 0) !== 0)
    if (!targets.length) {
      alert(onlyActive
        ? `${cur?.name || '이 직원'} 님은 소급 소득세가 이미 0원이에요.`
        : '이 지점에 소급 소득세가 들어간 직원이 없어요.')
      return
    }
    const list = targets.map(e => `· ${e.name}: ${(Number(e.retroIncomeTax) || 0).toLocaleString()}원 → 0원`).join('\n')
    if (!confirm(`아래 ${targets.length}명의 소급 소득세를 0원으로 되돌리고 바로 저장합니다.\n\n${list}\n\n계속할까요?`)) return
    setRetroBusy(true)
    const ids = targets.map(e => e.id)
    const patched = employees.map(emp => ids.includes(emp.id) ? { ...emp, retroIncomeTax: 0, _dirty: true } : emp)
    setEmployees(patched)
    setSaving({ done: 0, total: targets.length })
    let done = 0
    const failed = []
    for (const t of targets) {
      const emp = patched.find(x => x.id === t.id)
      const ok = await doSaveEmp(emp, emp.status === 'final' ? 'final' : 'saved')
      if (!ok) failed.push(t.name)
      setSaving({ done: ++done, total: targets.length })
    }
    setSaving(null)
    setRetroBusy(false)
    alert(failed.length
      ? `⚠️ ${failed.length}명 저장 실패: ${failed.join(', ')}`
      : `✅ 소급 소득세를 0원으로 되돌렸어요 (${targets.length}명)\n\n${list}`)
  }

  function handleTabSwitch(id) {
    // 탭 전환 시 로컬스토리지만 저장 (Supabase 호출 없음)
    if (selectedBranch) {
      const storageKey = `payroll_backup_${selectedBranch.name}`
      localStorage.setItem(storageKey, JSON.stringify(employees))
    }
    setActiveEmpId(id)
  }

  function fmt(n) { return Math.round(n || 0).toLocaleString('ko-KR') }

  function numInput(val, onChange) {
    return (
      <input type="number" min="0" step="0.5"
        value={val || ''} placeholder="0"
        onChange={e => onChange(parseFloat(e.target.value) || 0)}
        className="hour-input"
      />
    )
  }

  // ── 수정 #8: 급여계산 페이지 엑셀 다운로드 ──
  // ── 근무기록 엑셀 업로드 → 현재 지점 직원들의 캘린더 자동 입력 ──
  async function handleExcelImport(file) {
    if (!selectedBranch) return
    setImporting(true)
    try {
      const XLSX = await import('xlsx')
      const buf = await file.arrayBuffer()
      const wb = XLSX.read(buf, { cellDates: true })

      const imported = []          // { name, year, month, workData, empType }
      const skippedBranches = new Set()
      let skippedSheets = 0

      wb.SheetNames.forEach(sheetName => {
        const ws = wb.Sheets[sheetName]
        const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '' })
        const hIdx = rows.findIndex(r => Array.isArray(r) && r.includes('날짜'))
        if (hIdx < 0) return
        const header = rows[hIdx]
        const ci = (label) => header.indexOf(label)
        const ciAny = (...labels) => { for (const l of labels) { const i = header.indexOf(l); if (i >= 0) return i } return -1 }
        const cDate = ci('날짜'), cWs = ciAny('워크스페이스명', '매장명', '지점', '매장', '워크스페이스'), cName = ci('이름')
        const cIn = ci('출근'), cOut = ci('퇴근'), cRest = ci('휴게시간'), cWage = ci('시급/월급')

        const dataRows = rows.slice(hIdx + 1).filter(r => parseExcelDate(r[cDate]))
        if (dataRows.length === 0) return

        // 지점 무관 — 어떤 엑셀이든 이름으로 매칭 (지점은 참고용으로만 기록)
        const wsBranch = cWs >= 0 ? dataRows[0][cWs] : ''
        const rawName = String(dataRows[0][cName] || sheetName.split('_')[0] || '').trim()
        const empName = normName(rawName) || rawName
        const empType = String(dataRows[0][cWage] || '').includes('월급') ? '직원' : '알바'
        const workData = {}
        const monthCount = {}
        dataRows.forEach(r => {
          const d = parseExcelDate(r[cDate]); if (!d) return
          const start = parseExcelTime(r[cIn]); const end = parseExcelTime(r[cOut])
          if (!start || !end) return
          const rest = parseExcelHours(r[cRest])
          const ds = `${d.year}-${pad2(d.month)}-${pad2(d.day)}`
          const split = netSplit(start, end, rest)
          workData[ds] = {
            type: '평', timeStart: start, timeEnd: end,
            daytimeH: split ? split.day : 0, nightH: split ? split.night : 0,
            restH: rest, overtimeH: 0,
            holidayDaytimeH: 0, holidayNightH: 0, holidayRestH: 0, holidayOtH: 0,
          }
          const mk = `${d.year}-${d.month}`
          monthCount[mk] = (monthCount[mk] || 0) + 1
        })
        if (Object.keys(workData).length === 0) return

        const dom = Object.entries(monthCount).sort((a, b) => b[1] - a[1])[0]
        const [yy, mm] = dom ? dom[0].split('-').map(Number) : [new Date().getFullYear(), new Date().getMonth() + 1]
        imported.push({ name: empName, year: yy, month: mm, workData, empType })
      })

      if (imported.length === 0) {
        const msg = skippedBranches.size > 0
          ? `현재 지점(${selectedBranch.name})에 해당하는 직원이 없습니다.\n파일에 있는 지점: ${[...skippedBranches].join(', ')}`
          : '불러올 근무기록을 찾지 못했습니다. 파일 형식을 확인해주세요.'
        alert(msg)
        return
      }

      // 기존 직원과 이름으로 매칭: 있으면 근무데이터 갱신, 없으면 새로 추가
      let firstId = null
      setEmployees(prev => {
        let next = [...prev]
        imported.forEach((imp, idx) => {
          const existIdx = next.findIndex(e => e.name && (e.name.trim() === imp.name || normName(e.name) === imp.name))
          if (existIdx >= 0) {
            next[existIdx] = { ...next[existIdx], workData: imp.workData, year: imp.year, month: imp.month, _dirty: true }
            if (idx === 0) firstId = next[existIdx].id
          } else {
            const id = Date.now() + idx
            next.push({ ...EMPTY_EMP, id, name: imp.name, empType: imp.empType, workData: imp.workData, year: imp.year, month: imp.month, _dirty: true })
            if (idx === 0) firstId = id
          }
        })
        // 빈 기본 직원(이름 미입력) 제거
        next = next.filter(e => e.name && e.name.trim())
        return next
      })
      if (firstId) setActiveEmpId(firstId)

      let msg = `✅ ${imported.length}명의 근무기록을 불러왔습니다.\n${imported.map(e => `· ${e.name} (${e.month}월, ${Object.keys(e.workData).length}일)`).join('\n')}`
      if (skippedBranches.size > 0) {
        msg += `\n\n다른 지점 ${skippedSheets}명은 건너뛰었습니다: ${[...skippedBranches].join(', ')}`
      }
      msg += `\n\n※ 이 엑셀은 휴게시간이 0이라 출퇴근 시계상 시간 그대로 들어왔어요.\n휴게가 필요한 날은 '휴게' 칸에 숫자만 넣으면 자동으로 차감됩니다.`
      alert(msg)
    } catch (err) {
      console.error('엑셀 불러오기 실패:', err)
      alert('엑셀을 읽는 중 오류가 발생했습니다.\n' + (err?.message || ''))
    } finally {
      setImporting(false)
    }
  }

  // 근무표 엑셀 공통 유형 라벨 / 요일
  const TYPE_LABEL = { '평': '평일', '휴': '휴일근로', '공': '휴무', '연': '연차', '결': '결근' }
  const WD_LABEL = ['일', '월', '화', '수', '목', '금', '토']

  // 한 직원의 근무표 시트(2차원 배열 + 열너비) 생성
  // - 일 안 한 날(근무시간 0 & 평일/휴무)은 제외
  // - 유형은 풀네임(평일/휴일근로/휴무/연차/결근)으로 표기
  // - 알바는 연장·휴일 관련 칸 제거(직원만 표시)
  function buildEmpSheetAoa(emp) {
    const totals = calcTotalForDoc(emp)
    const isStaff = (emp.empType || '알바') === '직원'
    const blank = v => (v ? v : '')

    const headers = isStaff
      ? ['날짜', '요일', '유형', '시작', '종료', '주간', '야간', '휴게', '연장', '휴일주간', '휴일야간', '휴일휴게', '휴일연장']
      : ['날짜', '요일', '유형', '시작', '종료', '주간', '야간', '휴게']

    const dayRows = []
    const weeks = getWeeksInMonth(emp.year, emp.month)
    weeks.forEach(week => {
      week.forEach(day => {
        if (!day) return
        const ds = `${emp.year}-${String(emp.month).padStart(2,'0')}-${String(day).padStart(2,'0')}`
        const d = emp.workData[ds]
        if (!d) return
        const type = d.type || '평'
        const hoursSum = (d.daytimeH||0)+(d.nightH||0)+(d.restH||0)+(d.overtimeH||0)+(d.holidayDaytimeH||0)+(d.holidayNightH||0)+(d.holidayRestH||0)+(d.holidayOtH||0)
        // 일 안 한 날(시간 0)이면서 평일/휴무면 표에서 제외 — 연차·결근·휴일근로는 의미가 있으니 남김
        if (hoursSum <= 0 && (type === '평' || type === '공')) return
        const dow = new Date(emp.year, emp.month - 1, day).getDay()
        const dateStr = `${emp.year}.${emp.month}.${day}`
        const base = [
          dateStr, WD_LABEL[dow], TYPE_LABEL[type] || type,
          d.timeStart || '', d.timeEnd || '',
          blank(d.daytimeH), blank(d.nightH), blank(d.restH),
        ]
        if (isStaff) {
          base.push(blank(d.overtimeH), blank(d.holidayDaytimeH), blank(d.holidayNightH), blank(d.holidayRestH), blank(d.holidayOtH))
        }
        dayRows.push(base)
      })
    })

    const summaryHeaders = isStaff
      ? ['', '기본급', '주휴수당', '연장수당', '야간수당', '휴일수당', '휴일연장', '휴일야간', '식대', '지급액계']
      : ['', '기본급', '주휴수당', '야간수당', '식대', '지급액계']
    const summaryRow = isStaff
      ? ['급여합계', Math.round(totals.totalBasic), Math.round(totals.totalWeeklyHoliday), Math.round(totals.totalOvertime), Math.round(totals.totalNight), Math.round(totals.totalHoliday), Math.round(totals.totalHolidayOtPay), Math.round(totals.totalHolidayNightPay), Math.round(totals.meal), Math.round(totals.grossPay)]
      : ['급여합계', Math.round(totals.totalBasic), Math.round(totals.totalWeeklyHoliday), Math.round(totals.totalNight), Math.round(totals.meal), Math.round(totals.grossPay)]

    const deductInfoRows = []
    if (totals.earlyDeduction > 0) {
      deductInfoRows.push(['조퇴 공제', `-${Math.round(totals.earlyDeduction)}`, `${totals.earlyDays.map(x => `${Number(x.date.slice(8))}일 ${x.hours}시간`).join(', ')} = ${totals.earlyHours}시간 × 시급 (기본급에 반영됨)`])
    }
    if (totals.manualDeduction > 0) {
      deductInfoRows.push(['기본급 차감(조퇴·지각)', `-${Math.round(totals.manualDeduction)}`, `${totals.manualDeductHours}시간 × 시급 (기본급에 반영됨)`])
    }
    if (totals.absentDeduction > 0) {
      deductInfoRows.push(['결근 공제', `-${Math.round(totals.absentDeduction)}`, `결근 ${totals.absentDays}일 + 주휴 ${totals.absentWeeks}주 (기본급에 반영됨)`])
    }

    // 공제: 직원=4대보험, 알바=3.3%만 표기
    const deductHeaders = isStaff
      ? ['공제', '국민연금', '건강보험', '장기요양', '고용보험', '소득세', '지방소득세', '소급소득세', '공제합계']
      : ['공제', '사업소득세(3%)', '지방소득세(0.3%)', '소급소득세', '공제합계']
    const deductRow = isStaff
      ? ['4대보험', totals.deductions.pension, totals.deductions.health, totals.deductions.care, totals.deductions.employment, totals.deductions.incomeTax, totals.deductions.localTax, totals.deductions.retroTax, totals.totalDeduction]
      : ['3.3%', totals.deductions.bizTax, totals.deductions.localTax, totals.deductions.retroTax, totals.totalDeduction]

    const aoa = [
      [`직원명: ${emp.name}`, `지점: ${selectedBranch?.name || ''}`, `${emp.year}년 ${emp.month}월`, `구분: ${emp.empType || '알바'}`],
      [],
      headers,
      ...dayRows,
      [],
      summaryHeaders,
      summaryRow,
      ...(deductInfoRows.length > 0 ? [[], ['기본급 차감 내역', '금액', '비고'], ...deductInfoRows] : []),
      [],
      deductHeaders,
      deductRow,
      [],
      ['실지급액', totals.netPay],
    ]

    const cols = headers.map(h => {
      if (h === '날짜') return { wch: 12 }
      if (h === '요일') return { wch: 5 }
      if (h === '유형') return { wch: 9 }
      return { wch: 9 }
    })

    return { aoa, cols }
  }

  async function downloadExcelSingle() {
    if (!activeEmp) return
    const XLSX = await import('xlsx')
    const { aoa, cols } = buildEmpSheetAoa(activeEmp)
    const ws = XLSX.utils.aoa_to_sheet(aoa)
    ws['!cols'] = cols
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, '근무표')
    XLSX.writeFile(wb, `근무표_${activeEmp.year}년${activeEmp.month}월_${activeEmp.name}.xlsx`)
  }

  // ── 지점 전체 엑셀: 한 파일 안에 직원별 시트로 분리 ──
  async function downloadExcelBranch() {
    const named = employees.filter(e => e.name && e.name.trim())
    if (named.length === 0) { alert('저장할 직원이 없습니다.'); return }
    const XLSX = await import('xlsx')
    const wb = XLSX.utils.book_new()
    const usedNames = {}
    // 시트명 정리: 엑셀 금지문자 제거 + 31자 제한 + 중복 방지
    const safeSheetName = (raw) => {
      let n = String(raw).replace(/[\\\/\?\*\[\]:]/g, ' ').trim().slice(0, 28) || '직원'
      if (usedNames[n] === undefined) { usedNames[n] = 1; return n }
      usedNames[n] += 1
      return `${n}(${usedNames[n]})`
    }
    named.forEach(emp => {
      const { aoa, cols } = buildEmpSheetAoa(emp)
      const ws = XLSX.utils.aoa_to_sheet(aoa)
      ws['!cols'] = cols
      XLSX.utils.book_append_sheet(wb, ws, safeSheetName(emp.name))
    })
    const ym = `${activeEmp?.year || named[0].year}년${activeEmp?.month || named[0].month}월`
    XLSX.writeFile(wb, `근무표_${selectedBranch?.name || '지점'}_${ym}.xlsx`)
  }

  // ── 급여명세서 인쇄/PDF (근로기준법 제48조 · 더콤마 표준 양식) ──
  function printPayslip() {
    if (!activeEmp?.name) { alert('직원 이름을 먼저 입력해주세요.'); return }
    const t = { ...calcTotalForDoc(activeEmp) }
    const w = (n) => Number(n || 0).toLocaleString()
    const esc = (v) => String(v == null ? '' : v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
    const wage = activeEmp.hourlyWage || 0

    // 다음 달 근무를 이 달에 합산한 경우(_extraWork: {days, day, night, label}) —
    //   돈은 _retroPay 로 이미 들어가 있으니, 명세서에서는 근로일수·시간에 더하고
    //   알바면 그 금액을 기본급·야간수당 줄로 옮겨 '추가 지급' 줄을 없앤다. (지급액계·실지급은 그대로)
    const ex = activeEmp.workData?._extraWork
    let exLabel = ''
    if (ex && (ex.days || ex.day || ex.night)) {
      const eDay = Number(ex.day) || 0, eNight = Number(ex.night) || 0
      t.workDays = (t.workDays || 0) + (Number(ex.days) || 0)
      t.hoursWork = Math.round(((t.hoursWork || 0) + eDay + eNight) * 100) / 100
      t.hoursNightPay = (t.hoursNightPay || 0) + eNight
      exLabel = ex.label ? ` · ${esc(ex.label)} 포함` : ''
      if (!t.isStaff) {
        const pDay = Math.round(eDay * wage), pNight = Math.round(eNight * wage * 1.5)
        if (t.retroPay >= pDay + pNight) {
          t.hoursBaseAlba = (t.hoursBaseAlba || 0) + eDay
          t.totalBasic += pDay; t.totalNight += pNight; t.retroPay -= (pDay + pNight)
        }
      }
    }

    // 생년월일: 입력값 우선, 없으면 주민번호 앞자리에서 추정
    const birth = (() => {
      if (activeEmp.birthDate) return activeEmp.birthDate
      const g = String(activeEmp.residentId || '').replace(/[^0-9]/g, '')
      if (g.length < 7) return ''
      const yy = g.slice(0,2), mm = g.slice(2,4), dd = g.slice(4,6)
      const c = ['1','2','5','6'].includes(g[6]) ? '19' : ['3','4','7','8'].includes(g[6]) ? '20' : '19'
      return `${c}${yy}.${mm}.${dd}`
    })()

    // 지급 항목: [라벨, 금액, 산출식]
    const payItems = [
      ['기본급', t.totalBasic, t.isActualHours ? `실근무 ${t.hoursBaseAlba}시간 × 시급 (주휴수당 별도)` : t.isStaff ? (t.isMonthlySalary ? `포괄임금제 · 월급 고정(식대 제외 과세분, 연장·야간·주휴 포함)` : t.fixedBasic > 0 ? `계약서 고정 기본급 (소정근로 ${t.basicHours}시간분 · 주휴 포함)` : `통상시급 × 월 ${t.basicHours}시간 (주휴 포함)`) : `통상시급 × ${t.hoursBaseAlba}시간 (주간${exLabel})`],
      ['주휴수당', t.totalWeeklyHoliday, '주간근로시간 ÷ 40 × 8 × 통상시급'],
      ['식대', t.meal, '비과세 식대'],
      ['연장근로수당', t.totalOvertime, t.hasFixedOt
        ? `고정 연장 ${t.fixedOtH}h${t.excessOtH > 0 ? ` + 초과 ${t.excessOtH}h × 통상시급 × 1.5배` : ''} (계약서 정액)`
        : `통상시급 × 연장근로시간(${t.hoursOvertimePay}h) × 1.5배`],
      ['야간근로수당', t.totalNight, t.isStaff ? `통상시급 × 야간근로시간(${t.hoursNightPay}h) × 0.5배 가산` : `통상시급 × 야간근로시간(${t.hoursNightPay}h${exLabel}) × 1.5배`],
      ['휴일근로수당', t.totalHoliday, `통상시급 × 휴일근무시간(주간+야간 ${t.hoursHolidayWork}h) × 1.5배`],
      ['휴일연장수당', t.totalHolidayOtPay, `통상시급 × 휴일연장시간(${t.hoursHolidayOt}h) × 0.5배 가산 (휴일근로 1.5배 + 0.5배 = 2.0배)`],
      ['휴일야간수당', t.totalHolidayNightPay, `통상시급 × 휴일야간시간(${t.hoursHolidayNight}h) × 0.5배 가산`],
      ['추가 지급(소급)', t.retroPay, esc(activeEmp.workData?._retroNote || '미지급분 소급 정산 (과세)')],
      ['퇴직금', t.severance, '4대보험·소득세 제외 (퇴직소득세 별도)', '퇴직'],
    ].filter(([l, v]) => v > 0 || l === '기본급')

    // 공제 항목: [라벨, 금액]
    const d = t.deductions
    const dedItems = d.dt === 'none' ? [] : [
      ['국민연금', d.pension], ['건강보험', d.health], ['고용보험', d.employment],
      ['장기요양보험료', d.care], ['소득세', d.incomeTax], ['사업소득세', d.bizTax], ['지방소득세', d.localTax],
      ['소급 소득세', d.retroTax],
    ].filter(([l, v]) => v > 0)

    // 세부내역 본문 (좌: 지급 / 우: 공제) 행별 정렬
    const maxRows = Math.max(payItems.length, dedItems.length)
    let bodyRows = ''
    for (let i = 0; i < maxRows; i++) {
      const p = payItems[i], de = dedItems[i]
      bodyRows += `<tr>
        <td class="c-gubun">${p ? (p[3] || '매월') : ''}</td>
        <td class="c-item">${p ? p[0] : ''}</td>
        <td class="c-amt">${p ? w(p[1]) : ''}</td>
        <td class="c-item">${de ? de[0] : ''}</td>
        <td class="c-amt">${de ? w(de[1]) : ''}</td>
      </tr>`
    }

    // 계산방법 표
    const methodRows = payItems.map(([l, v, f]) => `<tr><td class="c-item">${l}</td><td class="c-formula">${f}</td><td class="c-amt">${w(v)}</td></tr>`).join('')

    // 지급일 = 그 달 급여를 실제로 주는 날 (관리자 이체 화면과 같은 규칙)
    //   다음 달 10일(4대보험 직원) / 15일(3.3% 사업소득 · 구복만두는 전원)
    //   예전엔 '오늘 날짜'가 찍혀 지난 달 명세서를 뽑으면 지급일이 틀렸다.
    const payDay = (selectedBranch?.brand === 'gubok' || t.deductions.dt === '3.3') ? 15 : 10
    const py_ = activeEmp.month === 12 ? activeEmp.year + 1 : activeEmp.year
    const pm_ = activeEmp.month === 12 ? 1 : activeEmp.month + 1
    const pay = `${py_}.${String(pm_).padStart(2,'0')}.${String(payDay).padStart(2,'0')}`

    const html = `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><title>${slipName(activeEmp)}_${activeEmp.name}_${activeEmp.year}년${activeEmp.month}월</title>
<style>
  * { margin:0; padding:0; box-sizing:border-box; -webkit-print-color-adjust:exact; print-color-adjust:exact; }
  body { font-family:'Malgun Gothic','맑은 고딕',sans-serif; color:#000; padding:30px 36px; background:#fff; font-size:12px; }
  .sheet { max-width:760px; margin:0 auto; }
  h1 { text-align:center; font-size:22px; font-weight:700; margin-bottom:18px; letter-spacing:0.06em; }
  .hdr { display:flex; justify-content:space-between; font-size:12px; margin-bottom:10px; padding:0 2px; }
  table { width:100%; border-collapse:collapse; table-layout:fixed; }
  table.bordered td, table.bordered th { border:1px solid #555; padding:6px 8px; font-weight:400; vertical-align:middle; }
  .unit { text-align:right; font-size:11px; color:#333; margin:3px 2px 14px; }
  .lbl-cell { background:#eee; font-weight:700; text-align:center; }
  .ctr { text-align:center; }
  .c-amt { text-align:right; }
  .c-formula { text-align:left; }
  .sect-title { background:#ddd; font-weight:700; text-align:center; }
  .total-lbl { background:#eee; font-weight:700; text-align:center; }
  .foot { text-align:center; margin-top:30px; font-size:13px; }
  @media print { body { padding:0; } @page { size:A4; margin:14mm; } }
</style></head><body><div class="sheet">
  <h1>${activeEmp.year}년 ${activeEmp.month}월분 ${slipName(activeEmp)}</h1>
  <div class="hdr"><span>회사명: ${empCorp(activeEmp).name || empCorp(activeEmp).short || '더콤마라운지'}</span><span>지급일: ${pay}</span></div>

  <table class="bordered">
    <colgroup><col style="width:13%"><col style="width:12%"><col style="width:13%"><col style="width:17%"><col style="width:13%"><col style="width:32%"></colgroup>
    <tr><td class="lbl-cell">사원코드</td><td class="ctr">${esc(activeEmp.empCode || activeEmp.workData?._empCode || '')}</td>
        <td class="lbl-cell">사원명</td><td class="ctr">${esc(activeEmp.name || '')}</td>
        <td class="lbl-cell">생년월일</td><td class="ctr">${birth}</td></tr>
    <tr><td class="lbl-cell">부 서</td><td class="ctr">${esc(selectedBranch?.name || '')}</td>
        <td class="lbl-cell">직 급</td><td class="ctr">${esc(activeEmp.empType || '')}</td>
        <td class="lbl-cell">호 봉</td><td class="ctr"></td></tr>
  </table>
  <div style="height:8px"></div>

  <table class="bordered">
    <colgroup><col style="width:25%"><col style="width:25%"><col style="width:25%"><col style="width:25%"></colgroup>
    <tr><td class="lbl-cell">연장근로시간</td><td class="lbl-cell">야간근로시간</td><td class="lbl-cell">휴일근로시간</td><td class="lbl-cell">통상시급(원)</td></tr>
    <tr><td class="ctr">${t.hoursOvertimePay || 0}</td><td class="ctr">${(t.hoursNightPay || 0) + (t.hoursHolidayNight || 0)}</td>
        <td class="ctr">${t.hoursHolidayWork || 0}</td><td class="ctr">${w(t.baseWage)}</td></tr>
  </table>
  <div style="height:8px"></div>
  <table class="bordered">
    <colgroup><col><col><col><col><col><col></colgroup>
    <tr>
      <td class="lbl-cell">근로일수</td><td class="lbl-cell">총 근무시간</td><td class="lbl-cell">연장근로시간</td>
      <td class="lbl-cell">야간근로시간</td><td class="lbl-cell">휴일근로시간</td><td class="lbl-cell">통상시급(원)</td>
    </tr>
    <tr>
      <td class="ctr">${t.workDays}</td><td class="ctr">${t.hoursWork}</td><td class="ctr">${t.hoursOvertimePay}</td>
      <td class="ctr">${t.hoursNightPay}</td><td class="ctr">${t.hoursHolidayDay + t.hoursHolidayOt + t.hoursHolidayNight}</td><td class="ctr">${w(wage)}</td>
    </tr>
  </table>
  <div class="unit">(단위, 원)</div>

  <table class="bordered">
    <colgroup><col style="width:11%"><col style="width:25%"><col style="width:19%"><col style="width:24%"><col style="width:21%"></colgroup>
    <tr><td class="sect-title" colspan="5">세부내역</td></tr>
    <tr><td class="lbl-cell">구분</td><td class="lbl-cell">지급 항목</td><td class="lbl-cell">지급 금액</td><td class="lbl-cell">공제 항목</td><td class="lbl-cell">공제 금액</td></tr>
    ${bodyRows}
    <tr><td></td><td></td><td></td><td class="total-lbl">공 제 액 계</td><td class="c-amt">${w(t.totalDeduction)}</td></tr>
    <tr><td class="total-lbl" colspan="2">지 급 액 계</td><td class="c-amt">${w(t.grossPay)}</td><td class="total-lbl">실지급액</td><td class="c-amt"><b>${w(t.netPay)}</b></td></tr>
  </table>
  <div class="unit">(단위, 원)</div>

  <table class="bordered">
    <colgroup><col style="width:22%"><col style="width:58%"><col style="width:20%"></colgroup>
    <tr><td class="sect-title" colspan="3">계산방법</td></tr>
    <tr><td class="lbl-cell">구분</td><td class="lbl-cell">산출식 또는 산출방법</td><td class="lbl-cell">지급액</td></tr>
    ${methodRows}
  </table>

  <div class="foot">귀하의 노고에 감사드립니다.</div>
</div>
<script>window.onload=function(){window.print()}</script>
</body></html>`
    const win = window.open('', '_blank')
    if (!win) { alert('팝업이 차단되었습니다. 팝업 허용 후 다시 시도해주세요.'); return }
    win.document.write(html)
    win.document.close()
  }

  // ── 근무 달력 인쇄/PDF ── 본인에게 보내 근무시간을 확인받는 용도
  //   모양은 lib/workCalendar.js 에 모아뒀다 (관리자 화면의 여러 명 묶음 출력과 같은 서식).
  //   파일명은 지점명_이름_N월 — 브라우저 'PDF로 저장'의 기본 파일명이 문서 제목을 따른다.
  function printWorkCalendar() {
    if (!activeEmp) return
    const t = calcTotal(activeEmp)
    const title = `${selectedBranch?.name || ''}_${activeEmp.name || ''}_${activeEmp.month}월`
    const html = buildWorkCalendarHtml([{
      year: activeEmp.year, month: activeEmp.month,
      name: activeEmp.name, empType: activeEmp.empType,
      corpName: empCorp(activeEmp).short, branch: selectedBranch?.name,
      workData: activeEmp.workData,
      weekly: { total: t.totalWeeklyHoliday, list: t.weeklyHolidayList || [] },
    }], title)
    const win = window.open('', '_blank')
    if (!win) { alert('팝업이 차단되었습니다. 팝업 허용 후 다시 시도해주세요.'); return }
    win.document.write(html)
    win.document.close()
  }

  const totals = activeEmp ? calcTotal(activeEmp) : null
  const weeks = activeEmp ? getDisplayWeeks(activeEmp.year, activeEmp.month) : []
  const DAY_LABELS = ['일','월','화','수','목','금','토']

  const css = `
    @import url('https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/static/pretendard.min.css');
    @import url('https://fonts.googleapis.com/css2?family=Playfair+Display:wght@400;600&family=DM+Sans:wght@300;400;500;600&display=swap');
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    /* 스크롤바 자리를 항상 확보 → 콘텐츠 높이가 화면과 딱 걸칠 때 스크롤바가
       나타났다 사라지며 가로폭이 흔들리던(화면 파르르 떨림) 현상 방지 (특히 최대창) */
    html { overflow-y: scroll; scrollbar-gutter: stable; }
    body { background: #f8f7f4; color: #1a1a1a; font-family: 'Pretendard', 'DM Sans', sans-serif; min-height: 100vh; }
    .wrap { min-height: 100vh; display: flex; flex-direction: column; }

    .header {
      background: #fff; border-bottom: 1px solid #ebe9e4;
      padding: 18px 40px; display: flex; justify-content: space-between; align-items: center;
    }
    .logo-img { height: 52px; width: auto; display: block; cursor: pointer; }
    @media (max-width: 600px) { .logo-img { height: 42px; } }
    .header-tag { font-size: 10px; letter-spacing: 0.2em; color: #999; }

    .main { flex: 1; padding: 32px 40px; max-width: 1200px; width: 100%; margin: 0 auto; }
    /* 관리자 통합 대시보드 — 양옆 꽉 채우기 (대시보드가 자체 여백을 가짐) */
    .main.main-admin { max-width: none; padding: 24px 0 48px; }
    @media (max-width: 640px) { .header { padding: 16px 20px; } .main { padding: 28px 16px; } }

    .page-title { font-family: 'Pretendard', sans-serif; font-weight: 700; font-size: 30px; margin-bottom: 10px; }
    .page-sub { font-size: 15px; color: #999; letter-spacing: 0.04em; margin-bottom: 26px; }
    .branch-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; max-width: 900px; margin: 0 auto; }
    @media (max-width: 640px) { .branch-grid { grid-template-columns: repeat(2, 1fr); } }

    /* 홈 — 업무 선택 카드 */
    .branch-card {
      background: #fff; border: 1px solid #ebe9e4; border-radius: 14px;
      padding: 22px 20px; cursor: pointer; transition: all 0.2s; position: relative; overflow: hidden;
    }
    .branch-card::after {
      content: ''; position: absolute; bottom: 0; left: 0; right: 0;
      height: 3px; background: #b8954a; transform: scaleX(0); transition: transform 0.25s;
    }
    .branch-card:hover { border-color: #d4b87a; box-shadow: 0 8px 32px rgba(184,149,74,0.12); transform: translateY(-2px); }
    .branch-card:hover::after { transform: scaleX(1); }
    .branch-num { font-size: 10px; color: #ccc; letter-spacing: 0.18em; margin-bottom: 8px; font-weight: 500; }
    .branch-name { font-size: 19px; font-weight: 700; color: #1a1a1a; letter-spacing: -0.01em; }
    /* 운영 종료 지점 — 흐리게. 지난 기록은 그대로 볼 수 있어 클릭은 열어둔다. */
    .branch-card.inactive { background: #f4f3f0; border-color: #e6e4df; }
    .branch-card.inactive .branch-name { color: #a8a49c; font-weight: 600; }
    .branch-card.inactive .branch-num { color: #d5d2cb; }
    .branch-card.inactive::after { background: #c9c5bc; }
    .branch-card.inactive:hover { border-color: #d5d2cb; box-shadow: 0 6px 20px rgba(0,0,0,0.05); }
    .branch-closed { margin-top: 6px; font-size: 11px; color: #b3aea4; letter-spacing: 0.01em; }

    /* 6개 지점 아래 — 전지점 관리(관리자 페이지) 진입 */
    .admin-entry {
      max-width: 900px; margin: 18px auto 0; cursor: pointer;
      display: flex; align-items: center; gap: 16px;
      background: #fdfbf6; border: 1.5px solid #e3d3a6;
      border-radius: 16px; padding: 16px 22px;
      transition: transform 0.15s, box-shadow 0.15s, border-color 0.15s;
    }
    .admin-entry:hover { transform: translateY(-2px); box-shadow: 0 10px 30px rgba(184,149,74,0.18); border-color: #c9a85f; }
    .admin-entry-icon {
      font-size: 22px; width: 48px; height: 48px; flex: none;
      display: flex; align-items: center; justify-content: center;
      background: #f3e9d2; border-radius: 13px;
    }
    .admin-entry-texts { flex: 1; min-width: 0; }
    .admin-entry-title { font-size: 23px; font-weight: 800; color: #1a1a1a; line-height: 1.2; letter-spacing: -0.01em; }
    .admin-entry-cta {
      flex: none; background: #b8954a; color: #fff; font-size: 14px; font-weight: 700;
      padding: 11px 22px; border-radius: 11px; white-space: nowrap;
      display: flex; align-items: center; gap: 7px; transition: background 0.15s, transform 0.15s;
    }
    .admin-entry:hover .admin-entry-cta { background: #a07f3a; transform: translateX(2px); }
    @media (max-width: 640px) {
      .admin-entry { flex-wrap: wrap; }
      .admin-entry-cta { width: 100%; justify-content: center; }
    }

    .login-wrap { display: flex; justify-content: center; align-items: center; min-height: 60vh; }
    .login-box {
      background: #fff; border: 1px solid #ebe9e4; border-radius: 16px;
      padding: 40px; width: 340px; text-align: center; box-shadow: 0 8px 40px rgba(0,0,0,0.06);
    }
    .login-branch { font-size: 11px; letter-spacing: 0.2em; color: #b8954a; margin-bottom: 6px; }
    /* ── 사업자(법인) 표시 ── 더콤마 6개 지점이 (주)데이원컴퍼니 소속임을 드러낸다 */
    .login-corp { font-size: 12px; font-weight: 700; color: #6b6357; margin-bottom: 2px; }
    .corp-block { margin-bottom: 34px; }
    .corp-head { display: flex; align-items: center; gap: 10px; margin: 0 0 14px; padding: 11px 16px;
      background: #f0ece3; border: 1px solid #ddd7ca; border-left: 5px solid #6b6357; border-radius: 10px; }
    .corp-name { font-size: 19px; font-weight: 800; color: #3f3a33; letter-spacing: -0.02em; }
    .corp-count { font-size: 12px; font-weight: 600; color: #8a8273; padding: 3px 9px; border-radius: 999px; background: #fff; border: 1px solid #ddd7ca; }
    @media (max-width: 640px) { .corp-name { font-size: 16px; } .corp-head { padding: 10px 13px; } }
    .corp-chip { display: inline-flex; align-items: center; margin-left: 10px; padding: 5px 11px; border-radius: 999px;
      background: #f0ece3; border: 1px solid #ddd7ca; font-size: 12px; font-weight: 600; color: #6b6357; white-space: nowrap; }
    @media (max-width: 640px) { .corp-chip { margin-left: 0; margin-top: 6px; } }
    .login-title { font-family: 'Pretendard', sans-serif; font-weight: 700; font-size: 21px; margin-bottom: 28px; }
    .field-label { font-size: 11px; letter-spacing: 0.12em; color: #999; margin-bottom: 6px; font-weight: 500; }
    .text-input {
      width: 100%; background: #fff; border: 1.5px solid #d0ccc5;
      border-radius: 8px; padding: 11px 14px; font-size: 14px; color: #1a1a1a;
      font-family: 'Pretendard', 'DM Sans', sans-serif; outline: none; transition: border-color 0.2s; margin-bottom: 12px;
    }
    .text-input:focus { border-color: #b8954a; }
    .text-input::placeholder { color: #bbb; }

    .btn {
      background: #1a1a1a; color: #fff; border: none; border-radius: 8px;
      padding: 12px 26px; font-size: 14px; font-weight: 600; cursor: pointer;
      letter-spacing: 0.08em; font-family: 'Pretendard', 'DM Sans', sans-serif; transition: all 0.2s; white-space: nowrap;
    }
    .btn:hover { background: #333; }
    .btn.outline { background: #fff; color: #1a1a1a; border: 1px solid #d0ccc5; }
    .btn.outline:hover { border-color: #1a1a1a; }
    .btn.accent { background: #b8954a; }
    .btn.accent:hover { background: #a07c38; }
    .btn.danger { background: #e05555; }
    .btn.danger:hover { background: #c03030; }
    .btn.full { width: 100%; padding: 13px; }
    .error-msg { font-size: 12px; color: #e05555; margin-bottom: 12px; }

    .branch-view-tabs { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 22px; flex-wrap: wrap; }
    .bvt-group { display: inline-flex; background: #f0ede8; border-radius: 10px; padding: 4px; gap: 2px; }
    .bvt { padding: 9px 20px; border: none; background: transparent; border-radius: 8px; font-size: 14px; font-weight: 600; color: #8a8276; cursor: pointer; font-family: 'Pretendard', sans-serif; letter-spacing: 0.01em; transition: all 0.15s; }
    .bvt.active { background: #fff; color: #1a1a1a; box-shadow: 0 1px 3px rgba(0,0,0,0.08); }
    .bvt:hover:not(.active) { color: #1a1a1a; }
    .section-header { display: flex; align-items: flex-start; justify-content: space-between; margin-bottom: 20px; gap: 12px; flex-wrap: wrap; }
    .section-title { font-family: 'Pretendard', sans-serif; font-weight: 700; font-size: 24px; }
    .section-sub { font-size: 13px; color: #999; margin-top: 5px; }

    /* ── 수정 #6: 직원/알바 탭 스타일 ── */
    .emp-type-tabs { display: flex; gap: 0; margin-bottom: 10px; border-radius: 8px; overflow: hidden; border: 1.5px solid #d0ccc5; width: fit-content; }
    .emp-type-tab {
      padding: 8px 22px; font-size: 14px; font-weight: 600; cursor: pointer;
      background: #fff; color: #999; transition: all 0.15s; letter-spacing: 0.06em;
      border: none; font-family: 'Pretendard', 'DM Sans', sans-serif;
    }
    .emp-type-tab.active { background: #1a1a1a; color: #fff; }
    .emp-type-tab:first-child { border-right: 1.5px solid #d0ccc5; }

    .emp-tabs { display: flex; align-items: center; border-bottom: 2px solid #ebe9e4; margin-bottom: 28px; overflow-x: auto; }
    .emp-tab {
      padding: 12px 14px; font-size: 15px; font-weight: 500; cursor: pointer;
      border-bottom: 2px solid transparent; margin-bottom: -2px; white-space: nowrap;
      color: #999; transition: all 0.15s; display: flex; align-items: center; gap: 6px;
      box-sizing: border-box; width: 150px;
    }
    .emp-tab-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: left; }
    .emp-tab:hover { color: #1a1a1a; }
    .emp-tab.active { color: #1a1a1a; border-bottom-color: #b8954a; font-weight: 600; }
    /* 직원 = 초록 계열 / 알바 = 금색 계열 로 색을 확실히 분리 */
    .emp-tab.staff-tab { background: #eaf3ed; border-radius: 8px 8px 0 0; border-top: 3px solid #2f8f5b; }
    .emp-tab.staff-tab.active { background: #f4faf6; border-bottom-color: #2f8f5b; color: #1f6b42; }
    .emp-tab.alba-tab { background: #f8efdc; border-radius: 8px 8px 0 0; border-top: 3px solid #c79a3f; }
    .emp-tab.alba-tab.active { background: #fdf8ee; border-bottom-color: #c79a3f; color: #8a6a23; }
    .emp-tab-badge { font-size: 10px; font-weight: 800; padding: 2px 7px; border-radius: 6px; margin-left: 2px; color: #fff; letter-spacing: 0.5px; flex-shrink: 0; }
    .emp-tab-badge.staff { background: #2f8f5b; }
    .emp-tab-badge.alba { background: #c79a3f; }
    .hour-label.daytime { color: #8a8378; }
    .emp-tab-del {
      width: 18px; height: 18px; border-radius: 50%; background: #e8e5e0;
      display: flex; align-items: center; justify-content: center;
      font-size: 11px; color: #999; cursor: pointer; flex-shrink: 0; transition: all 0.15s;
    }
    .emp-tab-del:hover { background: #e05555; color: #fff; }
    .emp-tab-add { padding: 8px 16px; font-size: 20px; cursor: pointer; color: #b8954a; font-weight: 300; }
    .emp-tab-add:hover { color: #a07c38; }

    .modal-overlay {
      position: fixed; inset: 0; background: rgba(0,0,0,0.4); display: flex;
      align-items: center; justify-content: center; z-index: 1000; backdrop-filter: blur(2px);
    }
    .modal-box {
      background: #fff; border-radius: 16px; padding: 36px 40px; width: 360px;
      text-align: center; box-shadow: 0 20px 60px rgba(0,0,0,0.15);
    }
    .modal-icon { font-size: 36px; margin-bottom: 16px; }
    .modal-title { font-family: 'Pretendard', sans-serif; font-weight: 700; font-size: 19px; margin-bottom: 10px; color: #1a1a1a; }
    .modal-desc { font-size: 13px; color: #888; line-height: 1.6; margin-bottom: 28px; }
    /* 이번 달 기록이 없어 지난달을 띄운 상태 안내 */
    .wh-breakdown { margin: 10px 2px 0; padding: 11px 14px; background: #faf8f3; border: 1px solid #e5e1d8; border-radius: 9px; font-size: 13px; }
    .wh-breakdown > b { color: #b8954a; font-size: 14px; }
    .wh-note { margin-left: 8px; font-size: 11.5px; color: #a8a096; }
    .wh-list { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
    .wh-chip { padding: 3px 9px; border-radius: 999px; border: 1px solid #e0dbd0; background: #fff; font-size: 11.5px; color: #a8a096; }
    .wh-chip.on { color: #6b6357; font-weight: 600; border-color: #d6cdb8; background: #fdfbf5; }
    .prev-month-banner {
      display: flex; align-items: center; justify-content: space-between; gap: 14px;
      margin: 0 0 18px; padding: 14px 18px; border-radius: 12px;
      background: #fff4d6; border: 1.5px solid #e9c46a; color: #6b4e00; font-size: 14px; line-height: 1.55;
    }
    .prev-month-banner .pmb-sub { font-size: 12.5px; margin-top: 4px; color: #7a5c10; }
    .pmb-btn {
      flex-shrink: 0; border: none; border-radius: 999px; padding: 10px 18px; cursor: pointer;
      background: #b8860b; color: #fff; font-weight: 800; font-size: 13.5px;
    }
    .pmb-btn:hover { background: #946c08; }
    @media (max-width: 720px) { .prev-month-banner { flex-direction: column; align-items: stretch; } }
    /* 지난달 기록 삭제 경고 — 9월에 8월 퇴사자를 지우다 8월 급여가 사라진 사고 방지 */
    .modal-past-warn {
      margin: -12px 0 4px; padding: 12px 14px; border-radius: 10px; text-align: left;
      background: #fdecea; border: 1.5px solid #e8a19a; color: #8c2a20;
      font-size: 13px; line-height: 1.65;
    }
    .modal-emp-name { font-weight: 700; color: #e05555; }
    .modal-btns { display: flex; gap: 10px; }
    .modal-btns .btn { flex: 1; }

    .info-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 12px; }
    .info-grid-2 { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 16px; }
    @media (max-width: 900px) { .info-grid, .info-grid-2 { grid-template-columns: repeat(2, 1fr); } }
    .info-card { background: #fff; border: 1px solid #d0ccc5; border-radius: 10px; padding: 16px 18px; }
    .info-card-label { font-size: 12px; letter-spacing: 0.1em; color: #888; margin-bottom: 10px; font-weight: 500; }
    .info-card input, .info-card select {
      width: 100%; background: transparent; border: none;
      border-bottom: 1.5px solid #d0ccc5; padding: 5px 0;
      font-size: 16px; font-weight: 600; color: #1a1a1a;
      font-family: 'Pretendard', 'DM Sans', sans-serif; outline: none;
    }
    .info-card input:focus, .info-card select:focus { border-bottom-color: #b8954a; }
    .time-range { display: flex; align-items: center; gap: 6px; }
    .time-sep { font-size: 14px; color: #bbb; flex-shrink: 0; }

    .note-row { margin-bottom: 24px; }
    .note-input {
      width: 100%; background: #fff; border: 1.5px solid #d0ccc5;
      border-radius: 8px; padding: 13px 16px; font-size: 15px; color: #1a1a1a;
      font-family: 'Pretendard', 'DM Sans', sans-serif; outline: none; transition: border-color 0.2s;
    }
    .note-input:focus { border-color: #b8954a; }
    .note-input::placeholder { color: #bbb; }

    /* ── 본문 오른쪽 빈 공간을 채우는 메모(스크롤 따라다님) ── */
    .float-note {
      position: fixed; top: 120px; z-index: 60;
      /* 본문(max-width 1200, 가운데 정렬)의 오른쪽 끝 바로 옆부터 화면 오른쪽까지 채움 */
      left: calc(50% + 612px); right: 24px;
      background: #fff;
      border: 1px solid #e2ded7; border-radius: 10px;
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.06);
      padding: 18px 20px 20px;
      display: none;
    }
    .float-note-title {
      font-size: 13px; font-weight: 700; color: #555;
      margin: 0 0 12px; display: flex; align-items: center; gap: 6px;
    }
    .float-note textarea {
      width: 100%; min-height: 340px; resize: vertical; box-sizing: border-box;
      border: none; outline: none; background: transparent;
      font-size: 14px; line-height: 1.7; color: #1a1a1a;
      font-family: 'Pretendard', 'DM Sans', sans-serif;
    }
    .float-note textarea::placeholder { color: #bbb; }
    /* 본문 오른쪽에 메모가 들어갈 여유가 있을 때만 표시(좁으면 본문 안쪽 입력칸 사용) */
    @media (min-width: 1600px) {
      .float-note { display: block; }
      .note-row { display: none; }
    }

    /* ── 지점별 인건비 총금액 카드 ── */
    .branch-cost-card {
      background: linear-gradient(135deg, #1f1d1a 0%, #2e2a24 100%);
      border-radius: 14px; padding: 20px 24px; margin-bottom: 24px;
      box-shadow: 0 8px 24px rgba(26,24,20,0.12);
    }
    .branch-cost-head { display: flex; justify-content: space-between; align-items: baseline; flex-wrap: wrap; gap: 4px; margin-bottom: 16px; }
    .branch-cost-title { font-size: 14px; font-weight: 700; color: #e7c98a; letter-spacing: 0.04em; }
    .branch-cost-sub { font-size: 12px; color: #a39c90; letter-spacing: 0.02em; }
    /* ── 인건비 표(테이블) ── */
    .bc-table { width: 100%; border-collapse: collapse; }
    .bc-table th, .bc-table td {
      padding: 12px 10px; text-align: right; font-size: 15px;
      font-family: 'Pretendard', sans-serif;
    }
    .bc-table th {
      font-size: 11px; font-weight: 600; color: #a39c90; letter-spacing: 0.04em;
      border-bottom: 1px solid rgba(231,201,138,0.2); padding-bottom: 9px;
    }
    .bc-th-sub { font-size: 9.5px; color: #7d766a; font-weight: 400; }
    .bc-th-l, .bc-td-l { text-align: left !important; }
    .bc-table td { color: #fff; font-weight: 600; border-bottom: 1px solid rgba(255,255,255,0.06); }
    .bc-table .bc-td-l { color: #cfc6b6; font-weight: 500; font-size: 13px; }
    .bc-table .bc-td-l b { color: #fff; font-weight: 700; }
    .bc-td-net { color: #e7c98a !important; }
    .bc-tr-total td { border-bottom: none; border-top: 1.5px solid rgba(231,201,138,0.35); font-size: 18px; font-weight: 700; padding-top: 14px; }
    .bc-tr-total .bc-td-l { color: #e7c98a; font-size: 14px; }
    .bc-foot { margin-top: 12px; font-size: 10.5px; color: #8a8276; letter-spacing: 0.02em; }
    @media (max-width: 600px) {
      .bc-table th, .bc-table td { padding: 10px 6px; font-size: 13px; }
      .bc-tr-total td { font-size: 15px; }
    }

    /* ── 지점 수정 이력 카드 ── */
    .log-card { margin-top: 22px; background: #fff; border: 1px solid #e6e3dd; border-radius: 14px; overflow: hidden; }
    .log-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 16px 20px; cursor: pointer; }
    .log-head:hover { background: #faf9f6; }
    .log-title { font-size: 15px; font-weight: 700; color: #1a1a1a; }
    .log-sub { display: block; margin-top: 3px; font-size: 11.5px; color: #9a9286; letter-spacing: 0.02em; }
    .log-toggle { font-size: 12px; color: #b8954a; font-weight: 600; white-space: nowrap; }
    .log-body { border-top: 1px solid #efece6; padding: 6px 8px 12px; overflow-x: auto; }
    .log-empty { padding: 28px 12px; text-align: center; font-size: 13px; color: #a89e90; }
    .log-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
    .log-table th { text-align: left; padding: 9px 10px; font-size: 11px; font-weight: 600; color: #9a9286; border-bottom: 1px solid #efece6; white-space: nowrap; }
    .log-table th.log-th-r { text-align: right; }
    .log-table td { padding: 9px 10px; border-bottom: 1px solid #f4f1ec; color: #3a362f; vertical-align: middle; }
    .log-table tr:last-child td { border-bottom: none; }
    .log-time { color: #8a8276; white-space: nowrap; font-variant-numeric: tabular-nums; }
    .log-target { color: #8a8276; white-space: nowrap; }
    .log-amt { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .log-detail { color: #6a6258; font-size: 11.5px; }
    .log-act { display: inline-block; padding: 2px 9px; border-radius: 20px; font-size: 11px; font-weight: 600; white-space: nowrap; background: #f0ede8; color: #6a6258; }
    .log-act-저장 { background: #eaf3ec; color: #3f8a57; }
    .log-act-마감 { background: #e8eef7; color: #3a6ea5; }
    .log-act-이름변경 { background: #fbf2e0; color: #b8954a; }
    .log-act-삭제 { background: #fbe9e7; color: #c0564a; }
    @media (max-width: 600px) {
      .bc-table th, .bc-table td { padding: 10px 6px; font-size: 13px; }
      .bc-tr-total td { font-size: 15px; }
      .log-detail { max-width: 120px; }
    }

    /* ── 월 합계 요약 박스 ── */
    .month-stat-box { background: #fff; border: 1px solid #e6e3dd; border-radius: 12px; padding: 18px 20px; margin-bottom: 18px; }
    .month-stat-title { font-size: 13px; letter-spacing: 0.08em; color: #b8954a; font-weight: 700; margin-bottom: 14px; }
    .month-stat-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(90px, 1fr)); gap: 10px; }
    @media (max-width: 720px) { .month-stat-grid { grid-template-columns: repeat(4, 1fr); gap: 14px 6px; } }
    .month-stat { display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 6px 0; border-right: 1px solid #f0ede8; }
    .month-stat:last-child { border-right: none; }
    @media (max-width: 720px) { .month-stat { border-right: none; } }
    .ms-val { font-size: 22px; font-weight: 700; color: #1a1a1a; line-height: 1; }
    .ms-val small { font-size: 11px; font-weight: 500; color: #999; margin-left: 1px; }
    .ms-label { font-size: 12px; color: #999; letter-spacing: 0.02em; }

    .cal-wrap { background: #fff; border: 1px solid #d0ccc5; border-radius: 12px; overflow: hidden; margin-bottom: 24px; }
    /* 주마다 표시되는 요일 헤더 */
    .week-dow-row { display: grid; grid-template-columns: 60px repeat(7, 1fr); background: #f6f4f0; border-bottom: 1px solid #ebe9e4; }
    .week-dow-corner {
      display: flex; align-items: center; padding-left: 12px;
      font-size: 13px; font-weight: 700; color: #b8954a; letter-spacing: 0.02em;
    }
    .week-dow {
      padding: 8px 4px; font-size: 13px; font-weight: 600; color: #888;
      text-align: center; letter-spacing: 0.05em; user-select: none;
    }

    .week-block { border-bottom: 2px solid #e8e4dd; }
    .week-block:last-child { border-bottom: none; }
    .week-row { display: grid; grid-template-columns: 60px repeat(7, 1fr); }
    .week-label { padding: 10px 0 10px 12px; font-size: 12px; color: #aaa; font-weight: 600; display: flex; align-items: flex-start; padding-top: 16px; }

    /* ── 수정 #3: 칸이 4개로 늘어 min-height 증가 ── */
    .day-cell { padding: 10px 7px; border-left: 1.5px solid #e6e3dd; min-height: 200px; position: relative; transition: background 0.2s; }
    .day-cell.has-warn { box-shadow: inset 0 0 0 2px #e05555; background: #fff6f6; }
    .day-warn { position: absolute; top: 4px; right: 5px; font-size: 15px; cursor: pointer; z-index: 2; line-height: 1; padding: 3px; margin: -3px; -webkit-tap-highlight-color: transparent; }
    .day-warn:active { transform: scale(1.25); }
    .warn-overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.45); z-index: 9999; display: flex; align-items: center; justify-content: center; padding: 24px; }
    .warn-box { background: #fff; border-radius: 16px; max-width: 340px; width: 100%; padding: 26px 22px 20px; text-align: center; box-shadow: 0 12px 40px rgba(0,0,0,0.25); animation: warnPop 0.15s ease-out; }
    @keyframes warnPop { from { transform: scale(0.92); opacity: 0; } to { transform: scale(1); opacity: 1; } }
    .warn-box-icon { font-size: 34px; line-height: 1; }
    .warn-box-date { margin-top: 8px; font-size: 13px; font-weight: 700; color: #e05555; letter-spacing: 0.3px; }
    .warn-box-text { margin-top: 10px; font-size: 14.5px; line-height: 1.55; color: #333; word-break: keep-all; }
    .warn-box-btn { margin-top: 18px; width: 100%; padding: 12px; border: none; border-radius: 10px; background: #e05555; color: #fff; font-size: 15px; font-weight: 700; cursor: pointer; }
    .warn-box-btn:active { background: #c94444; }
    .day-cell:first-child { border-left: none; }
    .day-cell.empty { background: #fafaf9; }
    .day-cell.is-holiday { background: linear-gradient(160deg, #fff5f5 0%, #fff0e8 100%); }
    .day-cell.is-off {
      background: linear-gradient(160deg, #f0f0f0 0%, #e6e6e6 100%);
      display: flex; flex-direction: column; align-items: center; justify-content: center;
    }
    .off-text { font-size: 18px; font-weight: 800; color: #999; letter-spacing: 0.1em; margin-top: 10px; }

    /* 날짜 숫자와 아래 입력값 구분용 가로선 */
    .day-sep { height: 1px; background: #e8e4dd; margin: 0 -7px 9px; }
    .day-cell.is-holiday .day-sep { background: #f4d6cf; }
    .day-cell.is-off .day-sep { display: none; }

    /* 날짜+공휴일명 영역: 모든 칸이 같은 높이를 갖도록 고정 → 공휴일이 있어도 줄이 안 밀림 */
    .day-head {
      min-height: 46px; display: flex; flex-direction: column;
      align-items: center; justify-content: flex-start; margin-bottom: 8px;
    }
    .day-date {
      font-size: 15px; font-weight: 700; color: #555; cursor: pointer;
      width: 30px; height: 30px; border-radius: 50%; background: #f1efe9; flex-shrink: 0;
      display: flex; align-items: center; justify-content: center;
      transition: all 0.15s;
    }
    .day-date:hover { background: #e6e2da; color: #1a1a1a; }
    .day-date.holiday-type { background: #ffe0e0; color: #e05555; }
    .day-date.holiday-type:hover { background: #ffc0c0; }
    .day-date.off-type { background: #dcdcdc; color: #777; }
    .day-date.annual-type { background: #dbeafe; color: #3b82c4; }
    .day-date.annual-type:hover { background: #c3ddfb; }
    .day-date.absent-type { background: #ffd9d9; color: #d32f2f; font-weight: 700; }
    .day-date.absent-type:hover { background: #ffbdbd; }
    .day-cell.out-of-emp { opacity: 0.5; background: #f3f1ee; }
    .day-cell.out-of-emp .day-date { cursor: default; }
    /* 법정공휴일 (참고용 표시) */
    .day-date.gov-holiday { color: #e05555; box-shadow: 0 0 0 1.5px #f4c4c4 inset; }
    .gov-holiday-name { font-size: 10px; color: #e05555; text-align: center; font-weight: 600; margin: 3px 0 0; letter-spacing: -0.02em; line-height: 1.1; }

    /* ── 근무 없는 날(0시간)은 흐리게: 근무한 날이 한눈에 도드라지도록 ── */
    .day-cell.empty-work { background: #fbfbfa; }
    /* 휴일(휴)로 지정한 날은 시간이 0이어도 휴일 배경색을 유지 (empty-work가 덮지 않도록) */
    .day-cell.is-holiday.empty-work { background: linear-gradient(160deg, #fff5f5 0%, #fff0e8 100%); }
    .day-cell.empty-work .hour-input,
    .day-cell.empty-work .time-input-small { color: #c9c6c0; }
    .day-cell.empty-work .hour-label { color: #cdcac4; }

    .day-total {
      margin-top: 10px; padding-top: 8px; border-top: 1px dashed #e6e3dd;
      font-size: 14px; font-weight: 700; color: #b8954a; text-align: center; letter-spacing: 0.03em;
    }
    .day-total.is-zero { color: #c4c0b8; font-weight: 600; }
    /* 조퇴: 라벨은 주황, 값이 들어간 날은 총시간 아래에 배지로 표시 */
    .hour-label.early-label { color: #d97706; font-weight: 600; cursor: help; }
    .early-badge {
      display: block; margin-top: 4px; font-size: 10.5px; font-weight: 700;
      color: #b45309; background: #fef3c7; border: 1px solid #fcd34d;
      border-radius: 6px; padding: 1px 0; letter-spacing: 0;
    }
    /* 연장한 날: 칸 위쪽에 파란 줄 + 배지 */
    .day-cell.has-ot { box-shadow: inset 0 3px 0 #2f6bbf; }
    .ot-badge {
      display: block; margin-top: 4px; font-size: 10.5px; font-weight: 700;
      color: #1e4f99; background: #e3edfb; border: 1px solid #a9c4ee;
      border-radius: 6px; padding: 1px 0; letter-spacing: 0;
    }
    .fixed-ot-strip {
      margin-bottom: 12px; padding: 10px 14px; border-radius: 10px;
      background: #f2f6fd; border: 1px solid #cfdcf3; font-size: 13px; color: #34495e; line-height: 1.7;
    }
    .fixed-ot-days { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }
    .fixed-ot-days span { background: #e3edfb; color: #1e4f99; border-radius: 6px; padding: 0 8px; font-size: 12px; font-weight: 600; }
    .fixed-ot-hint { font-size: 11.5px; color: #8a94a3; margin-top: 2px; }

    .hour-label { font-size: 11px; color: #8a8378; font-weight: 500; text-align: center; margin-bottom: 2px; letter-spacing: 0.04em; }
    .hour-input {
      width: 100%; border: none; border-bottom: 1px solid #ebe9e4;
      background: transparent; font-size: 15px; font-weight: 500; color: #1a1a1a;
      font-family: 'Pretendard', 'DM Sans', sans-serif; padding: 4px 2px; outline: none; text-align: center; margin-bottom: 6px;
    }
    .hour-input:focus { border-bottom-color: #b8954a; }
    .time-input-small {
      width: 100%; border: none; border-bottom: 1px solid #ebe9e4;
      background: transparent; font-size: 13px; color: #777;
      font-family: 'Pretendard', 'DM Sans', sans-serif; padding: 4px 2px; outline: none; text-align: center;
    }
    .time-input-small:focus { border-bottom-color: #b8954a; }
    .time-row { display: flex; gap: 3px; align-items: center; margin-bottom: 8px; }
    .time-tilde { font-size: 11px; color: #ccc; }

    .week-summary { background: #faf9f6; border-top: 1px solid #f0ede8; padding: 11px 14px; display: flex; justify-content: flex-start; align-items: center; gap: 8px; flex-wrap: wrap; }
    .week-summary-label { font-size: 13px; color: #888; }
    .week-summary-val { font-size: 13px; font-weight: 700; color: #b8954a; }

    /* ── 급여 내역 (읽기 전용, 자동계산) ── */
    .summary-card { background: #1a1a1a; border-radius: 16px; padding: 30px 32px; color: #fff; margin-bottom: 20px; }
    .summary-title { font-size: 13px; letter-spacing: 0.12em; color: #aaa; margin-bottom: 20px; }
    .summary-list { display: flex; flex-direction: column; }
    .summary-row {
      display: flex; justify-content: space-between; align-items: center;
      padding: 16px 0; border-bottom: 1px solid #2a2a2a;
    }
    .summary-row-left { display: flex; flex-direction: column; gap: 4px; }
    .summary-row-label { font-size: 17px; font-weight: 600; color: #fff; letter-spacing: 0.02em; }
    .summary-row-desc { font-size: 12px; color: #999; letter-spacing: 0.02em; }
    .summary-row-val { font-size: 19px; font-weight: 600; color: #e8e0d0; white-space: nowrap; }
    .summary-row-val .won { font-size: 13px; color: #999; margin-left: 2px; font-weight: 400; }
    .summary-total-row {
      display: flex; justify-content: space-between; align-items: center;
      margin-top: 22px; padding-top: 20px; border-top: 2px solid #b8954a;
    }
    .summary-total-label { font-size: 15px; color: #ddd; letter-spacing: 0.08em; font-weight: 500; }
    .summary-total-val { font-family: 'Pretendard', sans-serif; font-size: 32px; color: #b8954a; font-weight: 700; letter-spacing: -0.01em; }
    .summary-total-val .won-big { font-size: 20px; margin-left: 3px; }

    /* ── 공제 내역 & 실수령액 ── */
    .deduct-title { font-size: 13px; letter-spacing: 0.12em; color: #e0a0a0; margin: 26px 0 4px; }
    .summary-row-val.deduct-val { color: #f0a0a0; }
    .net-pay-row {
      display: flex; justify-content: space-between; align-items: center;
      margin-top: 18px; padding: 20px 22px; border-radius: 12px;
      background: linear-gradient(135deg, #b8954a 0%, #9c7d36 100%);
      /* 큰 대각선 그라데이션이 리페인트마다 어른거리지 않도록 GPU 레이어 고정 */
      transform: translateZ(0); backface-visibility: hidden;
    }
    .net-pay-label { font-size: 17px; color: #fff; letter-spacing: 0.06em; font-weight: 600; }
    .net-pay-val { font-family: 'Pretendard', sans-serif; font-size: 34px; color: #fff; font-weight: 700; letter-spacing: -0.01em; }
    .net-pay-val .won-big { font-size: 20px; margin-left: 3px; }

    .action-row { display: flex; gap: 10px; justify-content: flex-end; flex-wrap: wrap; }
    .autosave-hint { font-size: 12px; color: #bbb; align-self: center; }
  `

  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: css }} />

      {deleteConfirm && (() => {
        const t = employees.find(e => e.id === deleteConfirm) || {}
        const now = new Date()
        const curY = now.getFullYear(), curM = now.getMonth() + 1
        // 지난달 기록인가? (예: 9월에 앱을 열었는데 9월 기록이 없어 8월이 떠 있는 상태)
        const isPast = t.year && t.month && (t.year * 12 + t.month) < (curY * 12 + curM)
        const isFinal = t.status === 'final'
        return (
        <div className="modal-overlay" onClick={() => setDeleteConfirm(null)}>
          <div className="modal-box" onClick={e => e.stopPropagation()}>
            <div className="modal-icon">⚠️</div>
            <div className="modal-title">직원 삭제</div>
            <div className="modal-desc">
              <span className="modal-emp-name">{t.name || '이름 미입력'}</span>
              님의 <b style={{ fontSize: 18, color: '#c0392b' }}>{t.year}년 {t.month}월</b> 기록을 삭제하시겠습니까?<br />
              이 달 기록만 지워지며 <b>다른 달 기록은 그대로 남습니다.</b>
            </div>
            {isPast && (
              <div className="modal-past-warn">
                <b>⚠ 지금 보고 계신 건 {t.month}월(지난달) 기록입니다.</b><br />
                {isFinal && <>이미 <b>마감된 급여</b>라, 지우면 {t.month}월 급여대장·이체 목록에서도 빠집니다.<br /></>}
                퇴사자를 <b>{curM}월 명단에서 빼려는 거라면</b> 취소하고,
                위의 <b>월</b>을 <b>{curM}월</b>로 바꾼 뒤 삭제하세요.
              </div>
            )}
            <div className="modal-desc" style={{ fontSize: 12, color: '#8a8378', marginTop: 8 }}>
              실수로 지웠다면 관리자 페이지 휴지통에서 30일 안에 되살릴 수 있어요.
            </div>
            <div className="modal-btns">
              <button className="btn outline" onClick={() => setDeleteConfirm(null)}>취소</button>
              <button className="btn danger" onClick={doDelete}>
                {isPast ? `그래도 ${t.month}월 기록 삭제` : '삭제하기'}
              </button>
            </div>
          </div>
        </div>
        )
      })()}

      {/* ⚠️ 경고 아이콘 탭 시 사유 표시 (모바일에서도 즉시 뜨도록 네이티브 title 대신 커스텀) */}
      {tooltipInfo && (
        <div className="warn-overlay" onClick={() => setTooltipInfo(null)}>
          <div className="warn-box" onClick={e => e.stopPropagation()}>
            <div className="warn-box-icon">⚠️</div>
            <div className="warn-box-date">{tooltipInfo.date}</div>
            <div className="warn-box-text">{tooltipInfo.text}</div>
            <button className="warn-box-btn" onClick={() => setTooltipInfo(null)}>확인</button>
          </div>
        </div>
      )}

      <div className="wrap">
        <header className="header">
          <img src="/logo.png" alt="THE COMMA' LOUNGE" className="logo-img"
            onClick={() => { setStep('branch'); setSelectedBranch(null); setPw(''); setPwError(false) }}
            title="지점 선택으로" />
          <span className="header-tag">CREW PAYROLL</span>
        </header>

        <main className={`main ${step === 'admin' ? 'main-admin' : ''}`}>

          {/* STEP 1: 지점 선택 */}
          {step === 'branch' && (
            <div>
              <h2 className="page-title">💰 급여 계산 · 지점 선택</h2>
              <p className="page-sub">급여 계산할 지점을 선택해주세요 · 사업자(법인)별로 묶여 있습니다</p>
              {/* 사업자(법인)별로 묶어 보여준다 — 더콤마 6개 지점이 (주)데이원컴퍼니 소속임이 드러나게 */}
              {CORP_ORDER.map(cid => {
                const list = BRANCHES.filter(b => (b.corp || 'etc') === cid)
                if (list.length === 0) return null
                const corp = CORPS[cid]
                return (
                  <div key={cid} className="corp-block">
                    <div className="corp-head">
                      <span className="corp-name">{corp.short || '기타 사업장'}</span>
                      <span className="corp-count">{list.length}개 지점</span>
                    </div>
                    <div className="branch-grid">
                      {list.map(b => (
                        <div key={b.id} className={`branch-card${b.inactive ? ' inactive' : ''}`} onClick={() => {
                          setSelectedBranch(b)
                          setStep('login'); setPw(''); setPwError(false)
                        }}>
                          <div className="branch-num">{String(BRANCHES.indexOf(b) + 1).padStart(2, '0')}</div>
                          <div className="branch-name">{b.name}</div>
                          {b.inactive && <div className="branch-closed">운영 종료 · 지난 기록만</div>}
                        </div>
                      ))}
                    </div>
                  </div>
                )
              })}

              {/* 전 지점 인건비 통합 관리자 진입 (마스터 비밀번호) */}
              {true && (
                <div className="admin-entry" onClick={() => { setStep('adminLogin'); setPw(''); setPwError(false) }}>
                  <div className="admin-entry-icon">📊</div>
                  <div className="admin-entry-texts">
                    <div className="admin-entry-title">관리자 전용 페이지</div>
                  </div>
                  <div className="admin-entry-cta">입장하기 →</div>
                </div>
              )}
            </div>
          )}

          {/* STEP 1-A: 관리자(통합 관리) 로그인 */}
          {step === 'adminLogin' && (
            <div className="login-wrap">
              <div className="login-box">
                <div className="login-branch">전 지점 통합 관리</div>
                <h2 className="login-title">관리자 로그인</h2>
                <p className="field-label">마스터 비밀번호</p>
                <input type="password" className="text-input" placeholder="마스터 비밀번호 입력"
                  value={pw} onChange={e => setPw(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') { if (pw === MASTER_PASSWORD) { setStep('admin'); setPwError(false) } else setPwError(true) }
                  }}
                />
                {pwError && <p className="error-msg">비밀번호가 틀렸습니다.</p>}
                <button className="btn full" onClick={() => { if (pw === MASTER_PASSWORD) { setStep('admin'); setPwError(false) } else setPwError(true) }}>입장</button>
                <br /><br />
                <button className="btn outline full" onClick={() => setStep('branch')}>← 지점 선택으로</button>
              </div>
            </div>
          )}

          {/* STEP 1-B: 관리자 통합 대시보드 (메인 앱 내 표시) */}
          {step === 'admin' && (
            <ManagerDashboard onBack={() => setStep('branch')} onOpenEmployee={openEmployeeFromAdmin} />
          )}

          {/* STEP 2: 로그인 */}
          {step === 'login' && (
            <div className="login-wrap">
              <div className="login-box">
                <div className="login-corp">{corpOf(selectedBranch?.name).short}</div>
                <div className="login-branch">{selectedBranch?.name}</div>
                <h2 className="login-title">매니저 로그인</h2>
                <p className="field-label">비밀번호</p>
                <input type="password" className="text-input" placeholder="비밀번호 입력"
                  value={pw} onChange={e => setPw(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') { if (pw === selectedBranch.password) { setAuthed(true); setStep('main'); setPwError(false); loadAllEmployees(selectedBranch.name) } else setPwError(true) }
                  }}
                />
                {pwError && <p className="error-msg">비밀번호가 틀렸습니다.</p>}
                <button className="btn full" onClick={() => { if (pw === selectedBranch.password) { setAuthed(true); setStep('main'); setPwError(false); loadAllEmployees(selectedBranch.name) } else setPwError(true) }}>입장</button>
                <br /><br />
                <button className="btn outline full" onClick={() => setStep('branch')}>← 지점 재선택</button>
              </div>
            </div>
          )}

          {/* STEP 3: 급여 계산 */}
          {step === 'main' && (
            <div>
              <div className="branch-view-tabs">
                <div className="bvt-group">
                  <button className="bvt active">💰 급여 계산</button>
                  {/* 어느 사업자(법인) 소속인지 — 법인이 다르면 급여대장도 따로 나간다 */}
                  {corpOf(selectedBranch?.name).short && (
                    <span className="corp-chip">
                      {corpOf(selectedBranch?.name).short} · {selectedBranch?.name}
                    </span>
                  )}
                </div>
                {/* 관리자 이체표에서 이름을 눌러 들어온 경우 → 관리자로 되돌아가는 길 */}
                {fromAdmin ? (
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button className="btn accent" onClick={() => { setFromAdmin(false); setStep('admin') }}>← 관리자 페이지로</button>
                    <button className="btn outline" onClick={handleBranchChange}>지점 변경</button>
                  </div>
                ) : (
                  <button className="btn outline" onClick={handleBranchChange}>← 지점 변경</button>
                )}
              </div>

              {activeEmp && (
              <div>
              {/* 이번 달 기록이 없어 지난달이 떠 있을 때 — 이번 달인 줄 알고 지우거나 고치는 사고 방지 */}
              {prevMonthNotice && (
                <div className="prev-month-banner">
                  <div>
                    <b>📌 지금 보고 계신 건 {prevMonthNotice.shownM}월 기록입니다.</b>
                    <span> {prevMonthNotice.curM}월 기록이 아직 하나도 없어서 {prevMonthNotice.shownM}월을 띄웠어요.</span>
                    <div className="pmb-sub">
                      여기서 직원을 지우거나 고치면 <b>{prevMonthNotice.shownM}월 급여</b>가 바뀝니다.
                      {prevMonthNotice.curM}월 작업(퇴사자 빼기 등)은 오른쪽 버튼을 먼저 눌러주세요.
                    </div>
                  </div>
                  <button className="pmb-btn" onClick={() => changeAllPeriod(prevMonthNotice.curY, prevMonthNotice.curM)}>
                    {prevMonthNotice.curM}월로 가기 →
                  </button>
                </div>
              )}
              <div className="section-header">
                <div>
                  <div className="section-title">{selectedBranch?.name} 급여 계산</div>
                  <div className="section-sub">근무시간을 입력하면 급여가 자동으로 계산됩니다</div>
                </div>
                {/* ── 수정 #8: 지점변경 버튼 옆에 엑셀 다운로드 버튼 ── */}
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <input
                    ref={importInputRef}
                    type="file"
                    accept=".xlsx,.xls"
                    style={{ display: 'none' }}
                    onChange={e => { const f = e.target.files[0]; if (f) handleExcelImport(f); e.target.value = '' }}
                  />
                  <button
                    onClick={() => importInputRef.current?.click()}
                    disabled={importing}
                    style={{
                      padding: '8px 16px',
                      background: importing ? '#f0ede8' : '#b8954a',
                      color: importing ? '#ccc' : '#fff',
                      border: 'none', borderRadius: 8,
                      fontSize: 13, fontWeight: 600,
                      cursor: importing ? 'wait' : 'pointer',
                      letterSpacing: '0.05em', whiteSpace: 'nowrap',
                      fontFamily: "'Pretendard', 'DM Sans', sans-serif",
                    }}
                  >{importing ? '불러오는 중…' : '근무기록 불러오기 ↑'}</button>
                  <button
                    onClick={downloadExcelSingle}
                    disabled={!activeEmp?.name}
                    style={{
                      padding: '8px 16px',
                      background: !activeEmp?.name ? '#f0ede8' : '#1a1a1a',
                      color: !activeEmp?.name ? '#ccc' : '#fff',
                      border: 'none', borderRadius: 8,
                      fontSize: 13, fontWeight: 600,
                      cursor: !activeEmp?.name ? 'not-allowed' : 'pointer',
                      letterSpacing: '0.05em', whiteSpace: 'nowrap',
                      fontFamily: "'Pretendard', 'DM Sans', sans-serif",
                    }}
                  >이 직원만 ↓</button>
                  <button
                    onClick={downloadExcelBranch}
                    style={{
                      padding: '8px 16px',
                      background: '#b8954a',
                      color: '#fff',
                      border: 'none', borderRadius: 8,
                      fontSize: 13, fontWeight: 600,
                      cursor: 'pointer',
                      letterSpacing: '0.05em', whiteSpace: 'nowrap',
                      fontFamily: "'Pretendard', 'DM Sans', sans-serif",
                    }}
                  >지점 전체 엑셀 ↓</button>
                  <button
                    onClick={printPayslip}
                    disabled={!activeEmp?.name}
                    style={{
                      padding: '8px 16px',
                      background: !activeEmp?.name ? '#f0ede8' : '#fff',
                      color: !activeEmp?.name ? '#ccc' : '#1a1a1a',
                      border: '1px solid #d0ccc5', borderRadius: 8,
                      fontSize: 13, fontWeight: 600,
                      cursor: !activeEmp?.name ? 'not-allowed' : 'pointer',
                      letterSpacing: '0.05em', whiteSpace: 'nowrap',
                      fontFamily: "'Pretendard', 'DM Sans', sans-serif",
                    }}
                  >{activeEmp?.name ? slipName(activeEmp) : '급여명세서'} 🖨</button>
                  {/* 근무 달력 — 본인에게 보내 근무시간을 확인받는 용도 */}
                  <button
                    onClick={printWorkCalendar}
                    disabled={!activeEmp?.name}
                    title="이 달 근무 달력을 인쇄·PDF로 — 파일명: 지점명_이름_N월"
                    style={{
                      padding: '8px 16px',
                      background: !activeEmp?.name ? '#f0ede8' : '#fff',
                      color: !activeEmp?.name ? '#ccc' : '#1a1a1a',
                      border: '1px solid #d0ccc5', borderRadius: 8,
                      fontSize: 13, fontWeight: 600,
                      cursor: !activeEmp?.name ? 'not-allowed' : 'pointer',
                      letterSpacing: '0.05em', whiteSpace: 'nowrap',
                      fontFamily: "'Pretendard', 'DM Sans', sans-serif",
                    }}
                  >근무표 🗓</button>
                </div>
              </div>

              {/* 직원 탭 - 직원 왼쪽/알바 오른쪽 */}
              <div className="emp-tabs" style={{ justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 2 }}>
                  {/* 직원 탭 (왼쪽) */}
                  {employees.filter(emp => emp.empType === '직원').map(emp => (
                    <div key={emp.id} className={`emp-tab staff-tab${emp.id === activeEmpId ? ' active' : ''}`} onClick={() => handleTabSwitch(emp.id)}>
                      <span className="emp-tab-badge staff">직</span>
                      <span className="emp-tab-name">{emp.name || '이름 미입력'}</span>
                      {employees.length > 1 && (
                        <span className="emp-tab-del" onClick={e => { e.stopPropagation(); confirmDelete(emp.id) }}>×</span>
                      )}
                    </div>
                  ))}
                  <div className="emp-tab-add" onClick={() => addEmployee('직원')} title="직원 추가">＋</div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 2 }}>
                  {/* 알바 탭 (오른쪽) */}
                  {employees.filter(emp => emp.empType !== '직원').map(emp => (
                    <div key={emp.id} className={`emp-tab alba-tab${emp.id === activeEmpId ? ' active' : ''}`} onClick={() => handleTabSwitch(emp.id)}>
                      <span className="emp-tab-badge alba">알</span>
                      <span className="emp-tab-name">{emp.name || '이름 미입력'}</span>
                      {employees.length > 1 && (
                        <span className="emp-tab-del" onClick={e => { e.stopPropagation(); confirmDelete(emp.id) }}>×</span>
                      )}
                    </div>
                  ))}
                  <div className="emp-tab-add" onClick={() => addEmployee('알바')} title="알바 추가">＋</div>
                </div>
              </div>

              {/* 구분 탭 */}
              <div style={{ marginBottom: 8 }}>
                <div className="field-label" style={{ marginBottom: 6 }}>구분</div>
                <div className="emp-type-tabs">
                  <button
                    className={`emp-type-tab${activeEmp.empType === '직원' ? ' active' : ''}`}
                    onClick={() => updateEmp('empType', '직원')}
                  >직원</button>
                  <button
                    className={`emp-type-tab${(activeEmp.empType === '알바' || !activeEmp.empType) ? ' active' : ''}`}
                    onClick={() => updateEmp('empType', '알바')}
                  >알바</button>
                </div>
                {/* 기록용 제외 — 이미 기록용으로 지정된 특수 레코드(예: 김현준P3)에서만 보임 (실수 방지) */}
                {!!activeEmp.workData?._recordOnly && (
                  <label style={{ display: 'flex', alignItems: 'flex-start', gap: 7, marginTop: 8, fontSize: 12, color: '#b45309', lineHeight: 1.5, background: '#fdf3e2', border: '1px solid #ecdcb0', borderRadius: 8, padding: '7px 9px' }}>
                    <input
                      type="checkbox"
                      checked={!!activeEmp.workData?._recordOnly}
                      onChange={e => setRecordOnly(e.target.checked)}
                      style={{ marginTop: 2 }}
                    />
                    <span>
                      <b>기록용 — 관리자 총액·이체에서 제외</b>
                      <span style={{ display: 'block', color: '#bbb', marginTop: 2 }}>
                        이 기록은 남지만 관리자 총액/이체엔 안 들어가요. (같은 사람 직원+pt 합산용 · 특수 케이스)
                      </span>
                    </span>
                  </label>
                )}
                {/* 기본급 방식 — 알바도 '고정 월급'을 쓸 수 있다 (근무기록 없이 금액이 정해진 사람) */}
                {true && (
                  <div style={{ marginTop: 10 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: '#888', flexWrap: 'wrap' }}>
                      <span>기본급 방식</span>
                      <div className="emp-type-tabs" style={{ display: 'inline-flex', flex: 'none' }}>
                        {[
                          { v: 'hourly',  t: activeEmp.empType === '직원' ? '시급 × 209' : '시급 × 근무시간' },
                          ...(activeEmp.empType === '직원' ? [{ v: 'actual', t: '실근무 시급제' }] : []),
                          { v: 'monthly', t: activeEmp.empType === '직원' ? '월급(포괄임금)' : '고정 월급' },
                        ].map(({ v, t }) => (
                          <button
                            key={v}
                            className={`emp-type-tab${(activeEmp.salaryType || 'hourly') === v ? ' active' : ''}`}
                            style={{ padding: '4px 10px', fontSize: 12 }}
                            onClick={() => updateEmp('salaryType', v)}
                          >{t}</button>
                        ))}
                      </div>
                    </div>
                    {(activeEmp.salaryType || 'hourly') === 'actual' && (
                      <div style={{ marginTop: 8, fontSize: 11.5, color: '#2f6bbf', background: '#eaf2fc', border: '1px solid #cfe0f5', borderRadius: 8, padding: '9px 12px', lineHeight: 1.6 }}>
                        <b>실근무 시급제</b> — 달력에 입력한 <b>실제 근무시간 × 시급</b>으로 기본급을 계산하고,
                        <b>주휴수당도 따로 붙입니다.</b> (계산은 알바와 같고, 공제는 직원이라 <b>4대보험</b>이 적용됩니다)
                      </div>
                    )}
                    {(activeEmp.salaryType || 'hourly') === 'monthly' ? (
                      <div style={{ marginTop: 8 }}>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: '#888', flexWrap: 'wrap' }}>
                          월급(총액)
                          <input
                            type="number"
                            value={activeEmp.monthlySalary || ''}
                            placeholder="0"
                            onChange={e => updateEmp('monthlySalary', Number(e.target.value))}
                            style={{ width: 130, border: '1px solid #d0ccc5', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: "'Pretendard', 'DM Sans', sans-serif" }}
                          />
                          원 <span style={{ color: '#bbb' }}>(포괄임금 · 식대 포함 고정 지급액 · 연장·야간수당 별도 가산 안 함)</span>
                        </label>
                        <div style={{ marginTop: 6, fontSize: 11, color: '#a89878', lineHeight: 1.5 }}>
                          아래 <b>식대</b> 칸에 비과세 금액을 넣으면 그만큼 빼고 과세됩니다.<br />
                          과세 기본급 = 월급 {Number(activeEmp.monthlySalary || 0).toLocaleString()} − 식대 {Number(activeEmp.mealAllowance || 0).toLocaleString()} = <b style={{ color: '#2f6bbf' }}>{Math.max(0, (Number(activeEmp.monthlySalary) || 0) - (Number(activeEmp.mealAllowance) || 0)).toLocaleString()}원</b> <span style={{ color: '#bbb' }}>(소득세·4대보험 기준)</span>
                        </div>
                      </div>
                    ) : (
                      <div style={{ marginTop: 8 }}>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: '#888', flexWrap: 'wrap' }}>
                          기본급 시간
                          <input
                            type="number"
                            value={activeEmp.staffBasicHours ?? 209}
                            onChange={e => setBasicHours(e.target.value)}
                            style={{ width: 80, border: '1px solid #d0ccc5', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: "'Pretendard', 'DM Sans', sans-serif" }}
                          />
                          시간 <span style={{ color: '#bbb' }}>(기본 209 = 주휴 포함. 이 직원만 다르면 변경, 예: 하루 7시간 근무 → 183)</span>
                          {Number(activeEmp.staffBasicHours) > 0 && Number(activeEmp.staffBasicHours) !== 209 && (
                            <b style={{ color: '#b07a1e', width: '100%' }}>
                              → 209시간 대비 {(209 - Number(activeEmp.staffBasicHours)).toFixed(0)}시간 차감 (이 설정은 저장돼 매달 자동 적용돼요)
                            </b>
                          )}
                          {activeEmp.hourlyWage > 0 && (
                            <b style={{ color: '#2f6bbf', width: '100%' }}>→ 기본급 = 시급 {Number(activeEmp.hourlyWage).toLocaleString()} × {Number(activeEmp.staffBasicHours) > 0 ? Number(activeEmp.staffBasicHours) : 209}시간 = {Math.round(Number(activeEmp.hourlyWage) * (Number(activeEmp.staffBasicHours) > 0 ? Number(activeEmp.staffBasicHours) : 209)).toLocaleString()}원</b>
                          )}
                        </label>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* 직원 정보 1행 */}
              <div className="info-grid">
                <div className="info-card">
                  <div className="info-card-label">직원 이름</div>
                  <input value={activeEmp.name} onChange={e => updateEmp('name', e.target.value)} placeholder="이름 입력" />
                  {activeEmp._dbName && activeEmp._dbName.trim() && activeEmp._dbName.trim() !== (activeEmp.name || '').trim() && (
                    <div style={{ fontSize: 11, color: '#b8954a', marginTop: 5, lineHeight: 1.4 }}>
                      ✏️ 저장하면 <b>{activeEmp._dbName.trim()}</b> → <b>{(activeEmp.name || '').trim() || '(빈칸)'}</b> 으로 변경됩니다 (전월 기록 포함).
                    </div>
                  )}
                </div>
                <div className="info-card">
                  <div className="info-card-label">주민등록번호</div>
                  <MaskedInput value={activeEmp.residentId} onChange={v => updateEmp('residentId', v)} maskFn={maskResident} placeholder="000000-0000000" />
                </div>
                <div className="info-card">
                  <div className="info-card-label">시급 (원)</div>
                  <input type="number" value={activeEmp.hourlyWage} onChange={e => updateEmp('hourlyWage', Number(e.target.value))} />
                </div>
                {/* ── 수정 A: 1행 4번째 → 기본 근무 시간 (계좌번호와 위치 교환) ── */}
                <div className="info-card">
                  <div className="info-card-label">기본 근무 시간</div>
                  <div className="time-range">
                    <input
                      value={activeEmp.defaultTimeStart}
                      onChange={e => updateEmp('defaultTimeStart', e.target.value)}
                      onBlur={e => handleDefaultTimeBlur('defaultTimeStart', e.target.value)}
                      placeholder="00:00"
                    />
                    <span className="time-sep">~</span>
                    <input
                      value={activeEmp.defaultTimeEnd}
                      onChange={e => updateEmp('defaultTimeEnd', e.target.value)}
                      onBlur={e => handleDefaultTimeBlur('defaultTimeEnd', e.target.value)}
                      placeholder="00:00"
                    />
                  </div>
                  <div style={{ display: 'flex', gap: 4, marginTop: 8 }}>
                    {['일', '월', '화', '수', '목', '금', '토'].map((label, dow) => {
                      const on = applyDows.includes(dow)
                      return (
                        <button
                          key={dow}
                          type="button"
                          onClick={() => setApplyDows(prev => prev.includes(dow) ? prev.filter(x => x !== dow) : [...prev, dow])}
                          style={{ flex: 1, fontSize: 11.5, fontWeight: 700, padding: '5px 0', borderRadius: 6, cursor: 'pointer',
                            border: on ? '1px solid #b8954a' : '1px solid #d0ccc5',
                            background: on ? '#b8954a' : '#fff',
                            color: on ? '#fff' : (dow === 0 ? '#e05555' : dow === 6 ? '#2f6bbf' : '#666') }}
                        >{label}</button>
                      )
                    })}
                  </div>
                  <button
                    type="button"
                    onClick={applyDefaultToWeekdays}
                    style={{ marginTop: 6, width: '100%', fontSize: 12, fontWeight: 700, color: '#fff', background: '#b8954a', border: 'none', borderRadius: 8, padding: '8px 0', cursor: 'pointer' }}
                  >📅 선택한 요일 전체에 이 시간 적용</button>
                </div>
              </div>

              {/* 직원 정보 2행 */}
              <div className="info-grid-2">
                {/* ── 수정 A: 2행 1번째 → 계좌번호 (기본 근무 시간과 위치 교환) ── */}
                <div className="info-card">
                  <div className="info-card-label">계좌번호</div>
                  <MaskedInput
                    value={activeEmp.accountNumber || ''}
                    onChange={v => updateEmp('accountNumber', v)}
                    maskFn={maskAccount}
                    placeholder="은행 및 계좌번호 입력"
                  />
                </div>
                <div className="info-card">
                  <div className="info-card-label">핸드폰 번호</div>
                  <input value={activeEmp.phone} onChange={e => updateEmp('phone', e.target.value)} placeholder="010-0000-0000" />
                </div>
                <div className="info-card">
                  <div className="info-card-label">이메일</div>
                  <input value={activeEmp.email} onChange={e => updateEmp('email', e.target.value)} placeholder="example@email.com" />
                </div>
                {/* ── 월/연도 변경 (전체 직원 공통 적용) ── */}
                <div className="info-card" style={{ display: 'flex', gap: 8 }}>
                  <div style={{ flex: 1 }}>
                    <div className="info-card-label">연도 <span style={{ color:'#aaa', fontWeight:400, fontSize:11 }}>(전체 직원 적용)</span></div>
                    <input
                      type="number"
                      value={activeEmp.year}
                      onChange={e => handleYearChange(Number(e.target.value))}
                    />
                  </div>
                  <div style={{ flex: 1 }}>
                    <div className="info-card-label">월</div>
                    <select
                      value={activeEmp.month}
                      onChange={e => handleMonthChange(Number(e.target.value))}
                    >
                      {Array.from({ length: 12 }, (_, i) => i + 1).map(m => <option key={m} value={m}>{m}월</option>)}
                    </select>
                  </div>
                </div>
              </div>

              {/* 입사일 / 퇴사일 — 직원은 항상(일할계산용), 알바는 값이 남아 있을 때만 보여준다.
                  (퇴사했던 사람이 알바로 다시 오면 '퇴사 후'로 입력이 막히는데,
                   알바 화면에선 칸이 안 보여 지울 수가 없던 문제 해결) */}
              {/* 알바도 항상 보여준다 — 알바는 기록용(급여·근무표 입력에 영향 없음) */}
              {(

                <div className="info-grid-2" style={{ marginTop: 10 }}>
                  <div className="info-card">
                    <div className="info-card-label">입사일 (선택)</div>
                    <input
                      type="date"
                      value={activeEmp.hireDate || ''}
                      onChange={e => updateEmp('hireDate', e.target.value)}
                    />
                  </div>
                  <div className="info-card">
                    <div className="info-card-label">퇴사일 (선택)</div>
                    <input
                      type="date"
                      value={activeEmp.resignDate || ''}
                      onChange={e => updateEmp('resignDate', e.target.value)}
                    />
                  </div>
                  <div className="info-card" style={{ gridColumn: 'span 2', display: 'flex', alignItems: 'center' }}>
                    <div style={{ fontSize: 11.5, color: '#5c5446', fontWeight: 500, letterSpacing: '0.02em', lineHeight: 1.5 }}>
                      {activeEmp.empType === '직원'
                        ? <>※ 입사일·퇴사일을 입력하면 해당 월 기본급이 <b style={{ color: '#b8954a' }}>일할계산</b>(시급×209 ÷ 그달 총일수 × 재직일수)으로 자동 적용됩니다. 비워두면 한 달 전체 근무로 계산됩니다.</>
                        : <>※ 알바는 입사일·퇴사일이 <b style={{ color: '#b8954a' }}>기록용</b>입니다. 급여 계산과 근무표 입력에는 영향을 주지 않고 날짜만 저장됩니다.</>}
                    </div>
                  </div>
                </div>
              )}

              {/* 특이사항 (좁은 화면: 본문 안쪽) */}
              <div className="note-row">
                <p className="field-label" style={{ marginBottom: 8 }}>이달의 특이사항</p>
                <input
                  className="note-input"
                  value={activeEmp.specialNote}
                  onChange={e => updateEmp('specialNote', e.target.value)}
                  placeholder="예) 11월 야간 추가 5시간"
                />
              </div>

              {/* 특이사항 (넓은 화면: 오른쪽에 떠다니는 메모 — 스크롤 따라다님) */}
              <div className="float-note">
                <p className="float-note-title">📝 이달의 특이사항</p>
                <textarea
                  value={activeEmp.specialNote}
                  onChange={e => updateEmp('specialNote', e.target.value)}
                  placeholder="예) 3일 조퇴 / 19 대타, 21일 매니저 대타"
                />
              </div>

              {/* ── 월 합계 요약 ── */}
              {totals && (
                <div className="month-stat-box">
                  <div className="month-stat-title">{activeEmp.year}년 {activeEmp.month}월 근무 요약</div>
                  <div className="month-stat-grid">
                    <div className="month-stat"><span className="ms-val">{totals.workDays}<small>일</small></span><span className="ms-label">근무일수</span></div>
                    <div className="month-stat"><span className="ms-val">{totals.hoursWork}<small>시간</small></span><span className="ms-label">총 근로시간</span></div>
                    <div className="month-stat"><span className="ms-val">{totals.hoursDay}<small>시간</small></span><span className="ms-label">주간</span></div>
                    <div className="month-stat"><span className="ms-val">{totals.hoursNight}<small>시간</small></span><span className="ms-label">야간</span></div>
                    {activeEmp.empType === '직원' && (
                      <div className="month-stat"><span className="ms-val">{totals.hoursOvertime}<small>시간</small></span><span className="ms-label">연장</span></div>
                    )}
                    {activeEmp.empType === '직원' && (
                      <div className="month-stat"><span className="ms-val">{totals.hoursHolidayDay + totals.hoursHolidayOt + totals.hoursHolidayNight}<small>시간</small></span><span className="ms-label">휴일근로</span></div>
                    )}
                    <div className="month-stat"><span className="ms-val">{totals.offDays}<small>일</small></span><span className="ms-label">휴무</span></div>
                    <div className="month-stat"><span className="ms-val">{totals.annualDays}<small>일</small></span><span className="ms-label">연차</span></div>
                    {totals.earlyHours > 0 && (
                      <div className="month-stat"><span className="ms-val" style={{ color:'#d97706' }}>{totals.earlyHours}<small>시간</small></span><span className="ms-label">조퇴 ({totals.earlyDays.length}일)</span></div>
                    )}
                    {totals.absentDays > 0 && (
                      <div className="month-stat"><span className="ms-val" style={{ color:'#e05555' }}>{totals.absentDays}<small>일</small></span><span className="ms-label">결근</span></div>
                    )}
                  </div>
                </div>
              )}

              {/* 고정 연장 계약: 이 달 연장한 날·시간 요약 (달력의 파란 '연장' 표시와 같은 값) */}
              {totals?.hasFixedOt && (() => {
                const otDays = Object.entries(activeEmp.workData || {})
                  .filter(([k, v]) => !k.startsWith('_') && v && typeof v === 'object' && v.type !== '공' && v.type !== '연' && v.type !== '결' && v.type !== '휴' && (v.overtimeH || 0) > 0)
                  .sort(([a], [b]) => a.localeCompare(b))
                const left = Math.max(0, totals.fixedOtLimit - totals.mOtPost)
                return (
                  <div className="fixed-ot-strip">
                    <b>고정 연장 {totals.fixedOtLimit % 1 ? totals.fixedOtLimit.toFixed(1) : totals.fixedOtLimit}시간</b>
                    <span> · 이번 달 연장 {totals.mOtPost}시간 ({otDays.length}일)</span>
                    <span> · {totals.excessOtH > 0
                      ? <b style={{ color: '#c0392b' }}>{totals.excessOtH.toFixed(1)}시간 초과 → 추가 {Number(totals.excessOtPay).toLocaleString()}원</b>
                      : `남은 ${left % 1 ? left.toFixed(1) : left}시간 (추가 지급 없음)`}</span>
                    {otDays.length > 0 && (
                      <div className="fixed-ot-days">
                        {otDays.map(([k, v]) => <span key={k}>{Number(k.slice(8))}일 {v.overtimeH}h</span>)}
                      </div>
                    )}
                    <div className="fixed-ot-hint">연장한 날은 달력에서 퇴근 시간을 늦게 적으면 8시간 넘는 만큼이 '연장'에 자동으로 들어가요. 직접 고쳐도 됩니다.</div>
                  </div>
                )
              })()}

              {/* 달력 */}
              <div className="cal-wrap">
                {weeks.map((week, wi) => {
                  const { weekDayH, weekNightH, weekWorkH, weekHolidayH, weekHolidayDayH, weekHolidayNightH, weekHolidayOtH, weekOtH, weeklyHolidayPay } = calcWeekPay(week, activeEmp)
                  return (
                    <div key={wi} className="week-block">
                      <div className="week-dow-row">
                        <div className="week-dow-corner">{wi + 1}주</div>
                        {DAY_LABELS.map((d) => (
                          <div key={d} className="week-dow"
                            style={d==='일' ? { color:'#e05555' } : d==='토' ? { color:'#4a90d9' } : {}}
                          >{d}</div>
                        ))}
                      </div>
                      <div className="week-row">
                        <div className="week-label"></div>
                        {week.map((day, di) => {
                          if (!day) return <div key={di} className="day-cell empty" />
                          const ds = `${activeEmp.year}-${String(activeEmp.month).padStart(2,'0')}-${String(day).padStart(2,'0')}`
                          const d = activeEmp.workData[ds] || {}
                          const type = d.type || '평'
                          // 알바는 휴일 자체가 없음 → '휴'여도 평일 입력칸으로 표시(휴일 가산 없음)
                          const isHolidayWork = type === '휴' && activeEmp.empType === '직원'
                          const isDayOff = type === '공'
                          const isAnnual = type === '연'
                          const isAbsent = type === '결'
                          // ── 입사 전 / 퇴사 후: 재직 범위 밖이면 입력 차단 ──
                          const cellDate = parseYMD(ds)
                          //   알바는 입·퇴사일이 기록용이라 입력을 막지 않는다
                          const empDates = activeEmp.empType === '직원'
                          const hireD = empDates ? parseYMD(activeEmp.hireDate) : null
                          const resignD = empDates ? parseYMD(activeEmp.resignDate) : null
                          const beforeHire = cellDate && hireD && cellDate < hireD
                          const afterResign = cellDate && resignD && cellDate > resignD
                          const outOfEmp = beforeHire || afterResign
                          const noInput = isDayOff || isAnnual || isAbsent || outOfEmp
                          // ── 하루 총 근무시간 (휴게 제외): 주간+야간 (휴일이면 휴일주간+휴일야간) ──
                          //   연장은 주간/야간 안에 포함된 시간(초과분 표시)이라 합계에 또 더하지 않는다.
                          const dayTotal = isHolidayWork
                            ? (d.holidayDaytimeH || 0) + (d.holidayNightH || 0)
                            : (d.daytimeH || 0) + (d.nightH || 0)

                          // ── 수정 #2: 임시 입력 상태 우선 표시 ──
                          const tStart = timeInputs[ds]?.start !== undefined ? timeInputs[ds].start : (d.timeStart !== undefined ? d.timeStart : activeEmp.defaultTimeStart)
                          const tEnd   = timeInputs[ds]?.end   !== undefined ? timeInputs[ds].end   : (d.timeEnd   !== undefined ? d.timeEnd   : activeEmp.defaultTimeEnd)
                          const holidayName = HOLIDAYS[ds]
                          // ── 근무가 전혀 없는 날(0시간) 구분: 휴무/연차가 아닌데 총 근무 0이면 흐리게 표시 ──
                          const isEmptyWork = !noInput && dayTotal === 0

                          // ── 입력 오류 자동 경고: 시계시간(시작~종료)과 입력한 주간/야간이 안 맞으면 ⚠️ ──
                          let inputWarn = ''
                          if (!noInput && !isEmptyWork && tStart && tEnd && tStart !== tEnd) {
                            const g = calcDayNightHours(tStart, tEnd)
                            if (g && g.total > 0) {
                              const rest   = isHolidayWork ? (d.holidayRestH || 0)     : (d.restH || 0)
                              const dDay   = isHolidayWork ? (d.holidayDaytimeH || 0)  : (d.daytimeH || 0)
                              const dNight = isHolidayWork ? (d.holidayNightH || 0)    : (d.nightH || 0)
                              const expectTotal = Math.round((g.total - rest) * 2) / 2
                              const got = dDay + dNight
                              if (Math.abs(got - expectTotal) > 0.01) {
                                inputWarn = `시계시간 ${g.total}h − 휴게 ${rest}h = ${expectTotal}h 인데, 입력한 주간+야간 합은 ${got}h 입니다. 확인해 주세요.`
                              } else {
                                const ns = netSplit(tStart, tEnd, rest, activeEmp.workData?._restFrom)
                                if (ns && (Math.abs(ns.day - dDay) > 0.01 || Math.abs(ns.night - dNight) > 0.01)) {
                                  inputWarn = `주간/야간 나눔이 시계시간과 다릅니다. 시계 기준 예상: 주간 ${ns.day}h / 야간 ${ns.night}h.`
                                }
                              }
                            }
                          }

                          return (
                            <div key={di} className={`day-cell ${!isHolidayWork && !noInput && activeEmp.empType === '직원' && d.overtimeH > 0 ? 'has-ot' : ''} ${isHolidayWork ? 'is-holiday' : ''} ${noInput ? 'is-off' : ''} ${isEmptyWork ? 'empty-work' : ''} ${outOfEmp ? 'out-of-emp' : ''} ${inputWarn ? 'has-warn' : ''}`}>
                              {inputWarn && <div className="day-warn" title={inputWarn} onClick={(e) => { e.stopPropagation(); setTooltipInfo({ date: ds, text: inputWarn }) }}>⚠️</div>}
                              <div className="day-head">
                                <div
                                  className={`day-date ${holidayName ? 'gov-holiday' : ''} ${isHolidayWork ? 'holiday-type' : ''} ${isAbsent ? 'absent-type' : isAnnual ? 'annual-type' : isDayOff ? 'off-type' : ''}`}
                                  onClick={() => { if (!outOfEmp) toggleDayType(ds) }}
                                  title={outOfEmp
                                    ? (beforeHire
                                        ? `입사일(${activeEmp.hireDate}) 이전이라 입력할 수 없어요. 다시 근무한다면 위 '입사일' 칸을 고치거나 비우세요.`
                                        : `퇴사일(${activeEmp.resignDate}) 이후라 입력할 수 없어요. 다시 근무한다면 위 '퇴사일' 칸을 고치거나 비우세요.`)
                                    : (holidayName ? `${holidayName} · 클릭: 평일 → 휴일근로 → 휴무 → 연차 → 결근 전환` : '클릭: 평일 → 휴일근로 → 휴무 → 연차 → 결근 전환')}
                                >{day}</div>
                                {holidayName && <div className="gov-holiday-name">{holidayName}</div>}
                              </div>
                              <div className="day-sep" />

                              {outOfEmp ? (
                                <div className="off-text" style={{ color:'#bbb' }}>{beforeHire ? '입사 전' : '퇴사 후'}</div>
                              ) : noInput ? (
                                <div className="off-text" style={isAbsent ? { color:'#e05555', fontWeight:700 } : isAnnual ? { color:'#3b82c4' } : undefined}>{isAbsent ? '결근' : isAnnual ? '연차' : '휴무'}</div>
                              ) : (
                                <>
                                  {/* 시간 입력 행 */}
                                  <div className="time-row">
                                    <input
                                      className="time-input-small"
                                      value={tStart}
                                      onChange={e => handleTimeChange(ds, 'timeStart', e.target.value)}
                                      onFocus={e => e.target.select()}
                                      onBlur={e => handleTimeBlur(ds, 'timeStart', e.target.value)}
                                      placeholder="00:00"
                                    />
                                    <span className="time-tilde">~</span>
                                    <input
                                      className="time-input-small"
                                      value={tEnd}
                                      onChange={e => handleTimeChange(ds, 'timeEnd', e.target.value)}
                                      onFocus={e => e.target.select()}
                                      onBlur={e => handleTimeBlur(ds, 'timeEnd', e.target.value)}
                                      placeholder="00:00"
                                    />
                                  </div>

                                  {!isHolidayWork ? (
                                    <>
                                      <div className="hour-label">주간</div>
                                      {numInput(d.daytimeH, v => updateWorkDay(ds, 'daytimeH', v))}
                                      <div className="hour-label">야간</div>
                                      {numInput(d.nightH, v => updateWorkDay(ds, 'nightH', v))}
                                      <div className="hour-label">휴게</div>
                                      {numInput(d.restH, v => handleRestChange(ds, v, false))}
                                      {activeEmp.empType === '직원' && (
                                        <>
                                          <div className="hour-label">연장</div>
                                          {numInput(d.overtimeH, v => updateWorkDay(ds, 'overtimeH', v))}
                                          <div className="hour-label early-label" title="예정보다 일찍 퇴근한 시간. 기본급에서 그만큼 빠집니다. (주휴수당은 그대로)">조퇴</div>
                                          {numInput(d.earlyH, v => updateWorkDay(ds, 'earlyH', v))}
                                        </>
                                      )}
                                    </>
                                  ) : (
                                    <>
                                      <div className="hour-label" style={{color:'#e05555'}}>휴일주간</div>
                                      {numInput(d.holidayDaytimeH, v => updateWorkDay(ds, 'holidayDaytimeH', v))}
                                      <div className="hour-label" style={{color:'#e05555'}}>휴일야간</div>
                                      {numInput(d.holidayNightH, v => updateWorkDay(ds, 'holidayNightH', v))}
                                      <div className="hour-label" style={{color:'#e05555'}}>휴일휴게</div>
                                      {numInput(d.holidayRestH, v => handleRestChange(ds, v, true))}
                                      <div className="hour-label" style={{color:'#e05555'}}>휴일연장</div>
                                      {numInput(d.holidayOtH, v => updateWorkDay(ds, 'holidayOtH', v))}
                                      <div className="hour-label early-label" title="예정보다 일찍 퇴근한 시간. 기본급에서 그만큼 빠집니다. (주휴수당은 그대로)">조퇴</div>
                                      {numInput(d.earlyH, v => updateWorkDay(ds, 'earlyH', v))}
                                    </>
                                  )}
                                  {/* 하루 총 근무시간 (휴게 제외) */}
                                  <div className={`day-total ${isEmptyWork ? 'is-zero' : ''}`}>
                                    {isEmptyWork ? '미입력' : `일 ${dayTotal}시간`}
                                    {!isHolidayWork && activeEmp.empType === '직원' && (d.overtimeH > 0) && <span className="ot-badge">연장 {d.overtimeH}h</span>}
                                    {(d.earlyH > 0) && <span className="early-badge">조퇴 {d.earlyH}h</span>}
                                  </div>
                                </>
                              )}
                            </div>
                          )
                        })}
                      </div>
                      <div className="week-summary">
                        <span className="week-summary-label">
                          근무 총 {weekWorkH}시간 · 주간 {weekDayH}시간 · 야간 {weekNightH}시간
                          {weekHolidayDayH > 0 && ` · 휴일 ${weekHolidayDayH}시간`}
                          {weekHolidayNightH > 0 && ` · 휴일야간 ${weekHolidayNightH}시간`}
                          {(weekOtH > 0 || weekHolidayOtH > 0) && (
                            <span style={{ color: '#aaa', fontWeight: 400 }}>
                              {' '}(이 중 {[
                                weekOtH > 0 && `연장 ${weekOtH}시간`,
                                weekHolidayOtH > 0 && `휴일연장 ${weekHolidayOtH}시간`,
                              ].filter(Boolean).join(' · ')})
                            </span>
                          )}
                        </span>
                        {/* 달력은 일~토로 보여주지만 주휴수당은 월~일 기준으로 계산한다.
                            이 줄에 '이 칸 기준' 주휴 금액을 띄우면 실제 지급액과 달라 보이므로
                            금액은 아래 '주휴수당' 항목에서 월~일 주차별로 확인하게 한다. */}
                        {activeEmp.empType !== '직원' && (
                          <span className="week-summary-val" style={{ color: '#a8a096', fontWeight: 500 }}>
                            주휴수당은 월~일 기준 계산 ↓
                          </span>
                        )}
                      </div>
                    </div>
                  )
                })}
                {/* 달력은 일~토, 주휴수당은 월~일 — 금액은 여기서 주차별로 확인한다 */}
                {activeEmp.empType !== '직원' && totals && (totals.weeklyHolidayList || []).length > 0 && (
                  <div className="wh-breakdown">
                    <b>주휴수당 {fmt(totals.totalWeeklyHoliday)}원</b>
                    <span className="wh-note">주 단위는 월요일~일요일 기준입니다 (달력은 일~토로 보여드립니다)</span>
                    <div className="wh-list">
                      {(totals.weeklyHolidayList || []).map(w => (
                        <span key={w.idx} className={`wh-chip${w.pay > 0 ? ' on' : ''}`}>
                          {w.from}일~{w.to}일 {w.pay > 0 ? `${fmt(w.pay)}원` : '미적용'}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>


              {/* ── 휴게 차감 위치 (야간 근무자용) ── */}
              <div className="info-card" style={{ marginBottom: 16 }}>
                <div className="info-card-label">휴게시간을 어디서 뺄까요</div>
                <div className="emp-type-tabs" style={{ display: 'inline-flex', flex: 'none', marginTop: 4 }}>
                  {[
                    { v: '',      t: '자동' },
                    { v: 'day',   t: '주간에서' },
                    { v: 'night', t: '야간에서' },
                  ].map(({ v, t }) => (
                    <button
                      key={v || 'auto'}
                      className={`emp-type-tab${(activeEmp.workData?._restFrom || '') === v ? ' active' : ''}`}
                      style={{ padding: '6px 14px', fontSize: 12.5 }}
                      onClick={() => setRestFrom(v)}
                    >{t}</button>
                  ))}
                </div>
                <div style={{ fontSize: 11, color: '#8a8170', marginTop: 8, lineHeight: 1.6 }}>
                  자동은 쉬는 시각(근무 시작 5시간 후)을 어림해 그 시간대에서 뺍니다.<br />
                  <b>주간에서</b> 를 고르면 야간 근무자라도 휴게를 주간에서 빼서 <b>야간수당(0.5배)이 줄지 않습니다.</b>
                  {activeEmp.workData?._restFrom && (
                    <b style={{ color: '#2f6bbf', display: 'block', marginTop: 3 }}>
                      → 이 달은 휴게를 항상 {activeEmp.workData._restFrom === 'day' ? '주간' : '야간'}에서 뺍니다. (이미 입력한 날도 다시 계산됨)
                    </b>
                  )}
                </div>
              </div>

              {/* ── 기본급 차감 (시간): 달력 아래, 직원·알바 공통 (조퇴·지각 등) ── */}
              {(
                <div className="info-card" style={{ marginBottom: 16 }}>
                  <div className="info-card-label">기본급 차감 (시간) — 조퇴·지각 등</div>
                  <input
                    type="number"
                    min="0"
                    step="0.5"
                    inputMode="decimal"
                    value={activeEmp.workData?._deduct?.hours || ''}
                    onChange={e => setDeductHours(e.target.value)}
                    placeholder="예) 4"
                  />
                  <div style={{ fontSize: 11, color: '#8a8170', marginTop: 6, lineHeight: 1.5 }}>
                    입력한 시간 × 시급만큼 기본급에서 자동 차감됩니다. (예: 4 입력 → 4시간×시급 차감)
                    {activeEmp.workData?._deduct?.hours > 0 && totals && (
                      <b style={{ color: '#c0392b', display: 'block', marginTop: 2 }}>
                        현재 차감액: −{totals.manualDeduction.toLocaleString()}원
                      </b>
                    )}
                  </div>
                </div>
              )}

              {/* 공제 방식 (급여 내역 바로 위) */}
              <div style={{ marginBottom: 16 }}>
                <div className="field-label" style={{ marginBottom: 6 }}>공제 방식 (세금·4대보험)</div>
                {(activeEmp.empType || '알바') === '직원' ? (
                  <div style={{ fontSize: 12.5, color: '#2f6bbf', background: '#eaf2fc', border: '1px solid #cfe0f5', borderRadius: 8, padding: '9px 12px', fontWeight: 600 }}>
                    직원 — <b>공제 없음 금액</b>과 <b>4대보험 공제 후 금액</b>이 아래에 함께 표시됩니다 (4대보험 자동 적용)
                  </div>
                ) : (
                  <div style={{ fontSize: 12.5, color: '#b07a1e', background: '#fbf3e2', border: '1px solid #ecdcb0', borderRadius: 8, padding: '9px 12px', fontWeight: 600 }}>
                    알바 — <b>3.3% 원천징수</b>(사업소득세 3% + 지방소득세 0.3%)가 <b>자동 적용</b>됩니다
                  </div>
                )}
                {(activeEmp.empType || '알바') === '직원' && (
                  <div style={{ marginTop: 8 }}>
                    {/* 소득세 입력 방식 전환: 금액(원) / 비율(%) */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: '#888' }}>
                      <span>소득세</span>
                      <div className="emp-type-tabs" style={{ display: 'inline-flex', flex: 'none' }}>
                        {[
                          { v: 'table',  t: '간이세액표' },
                          { v: 'amount', t: '금액(원)' },
                          { v: 'rate',   t: '비율(%)' },
                        ].map(({ v, t }) => (
                          <button
                            key={v}
                            className={`emp-type-tab${(activeEmp.incomeTaxMode || 'table') === v ? ' active' : ''}`}
                            style={{ padding: '4px 10px', fontSize: 12 }}
                            onClick={() => updateEmp('incomeTaxMode', v)}
                          >{t}</button>
                        ))}
                      </div>
                    </div>

                    {(activeEmp.incomeTaxMode || 'table') === 'table' ? (
                      <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, fontSize: 12, color: '#888', flexWrap: 'wrap' }}>
                        공제대상가족 수
                        <input
                          type="number"
                          step="1"
                          min="1"
                          value={activeEmp.dependents || ''}
                          placeholder="1"
                          onChange={e => updateEmp('dependents', Math.max(1, Math.round(Number(e.target.value) || 1)))}
                          style={{ width: 70, border: '1px solid #d0ccc5', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: "'Pretendard', 'DM Sans', sans-serif" }}
                        />
                        명 <span style={{ color: '#bbb' }}>(본인 포함 · 2026 간이세액표 자동조회 · 지방세 10% 자동)</span>
                        {totals && (
                          totals.grandTotal >= SIMPLE_TAX_MAX
                            ? <b style={{ color: '#c0392b' }}>→ 월 1,000만원 초과: '금액' 탭에서 직접입력하세요</b>
                            : <b style={{ color: '#2f6bbf' }}>→ 소득세 {Number(totals.deductions.incomeTax).toLocaleString()}원 <span style={{ color: '#bbb', fontWeight: 400 }}>(과세급여 {Number(totals.grandTotal).toLocaleString()}원 기준)</span></b>
                        )}
                      </label>
                    ) : (activeEmp.incomeTaxMode || 'table') === 'rate' ? (
                      <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, fontSize: 12, color: '#888', flexWrap: 'wrap' }}>
                        <input
                          type="number"
                          step="0.1"
                          min="0"
                          value={activeEmp.incomeTaxRate || ''}
                          placeholder="0"
                          onChange={e => updateEmp('incomeTaxRate', Number(e.target.value))}
                          style={{ width: 90, border: '1px solid #d0ccc5', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: "'Pretendard', 'DM Sans', sans-serif" }}
                        />
                        % <span style={{ color: '#bbb' }}>(과세급여 × 이 % · 지방소득세는 10% 자동)</span>
                        {totals && activeEmp.incomeTaxRate > 0 && (
                          <b style={{ color: '#2f6bbf' }}>→ 소득세 {Number(totals.deductions.incomeTax).toLocaleString()}원</b>
                        )}
                      </label>
                    ) : (
                      <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, fontSize: 12, color: '#888' }}>
                        <input
                          type="number"
                          value={activeEmp.manualIncomeTax || ''}
                          placeholder="0"
                          onChange={e => updateEmp('manualIncomeTax', Number(e.target.value))}
                          style={{ width: 110, border: '1px solid #d0ccc5', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: "'Pretendard', 'DM Sans', sans-serif" }}
                        />
                        원 <span style={{ color: '#bbb' }}>(세무사 안내 금액 · 지방소득세는 10% 자동)</span>
                      </label>
                    )}
                  </div>
                )}
                {(activeEmp.empType || '알바') !== '직원' && (
                  <div style={{ marginTop: 6, fontSize: 11, color: '#bbb' }}>※ 사업소득세 3% + 지방소득세 0.3% 자동 공제</div>
                )}
                {/* 주휴수당 차감 — 마지막 주 주휴를 빼야 할 때 등 (알바) */}
                {(activeEmp.empType || '알바') !== '직원' && totals && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10, fontSize: 12, color: '#888', flexWrap: 'wrap' }}>
                    주휴수당 차감
                    <input
                      type="number" min="0" step="10"
                      value={activeEmp.workData?._whCut || ''}
                      placeholder="0"
                      onChange={e => setWhCut(e.target.value)}
                      style={{ width: 110, border: '1px solid #d0ccc5', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: "'Pretendard', 'DM Sans', sans-serif" }}
                    />
                    원 <span style={{ color: '#bbb' }}>(자동 계산된 주휴수당에서 뺌 · 이 달만 적용)</span>
                    {(() => {
                      const list = (totals.weeklyHolidayList || []).filter(w => w.pay > 0)
                      if (!list.length) return null
                      const last = list[list.length - 1]
                      return (
                        <span style={{ width: '100%', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 2 }}>
                          <button
                            type="button"
                            onClick={() => setWhCut(last.pay)}
                            style={{ padding: '4px 10px', fontSize: 11.5, fontWeight: 600, borderRadius: 6, border: '1px solid #d9b3b3', background: '#fff', color: '#a35b5b', cursor: 'pointer' }}
                          >
                            마지막 주({last.from}~{last.to}일) 주휴 {last.pay.toLocaleString()}원 빼기
                          </button>
                          <button
                            type="button"
                            onClick={() => setWhCut(list.reduce((s, w) => s + w.pay, 0))}
                            style={{ padding: '4px 10px', fontSize: 11.5, fontWeight: 600, borderRadius: 6, border: '1px solid #d9b3b3', background: '#fff', color: '#a35b5b', cursor: 'pointer' }}
                          >
                            이 달 주휴 전부 빼기
                          </button>
                          {activeEmp.workData?._whCut > 0 && (
                            <b style={{ color: '#c0392b' }}>→ 주휴수당 {totals.totalWeeklyHoliday.toLocaleString()}원</b>
                          )}
                        </span>
                      )
                    })()}
                  </label>
                )}
                {/* 소급 소득세 — 지난달 미징수분을 이번 달에 추가 공제 (직원 4대·알바 3.3 모두 공제 대상) */}
                {true && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10, fontSize: 12, color: '#888', flexWrap: 'wrap' }}>
                    소급 소득세
                    <input
                      type="number"
                      value={activeEmp.retroIncomeTax || ''}
                      placeholder="0"
                      onChange={e => updateEmp('retroIncomeTax', Number(e.target.value))}
                      style={{ width: 110, border: '1px solid #d0ccc5', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: "'Pretendard', 'DM Sans', sans-serif" }}
                    />
                    원 <span style={{ color: '#bbb' }}>(지난달 미징수 소득세를 이번 달에 추가 공제 · 이 달만 적용)</span>
                  </label>
                )}
                {/* 추가 지급(소급·미지급 정산) — 지난달 덜 준 급여를 이번 달에 더 지급 (과세, 3.3%/4대보험 적용, 이 달만) */}
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10, fontSize: 12, color: '#888', flexWrap: 'wrap' }}>
                  추가 지급(소급)
                  <input
                    type="number"
                    value={activeEmp.workData?._retroPay || ''}
                    placeholder="0"
                    onChange={e => setRetroPay(e.target.value)}
                    style={{ width: 110, border: '1px solid #d0ccc5', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: "'Pretendard', 'DM Sans', sans-serif" }}
                  />
                  원 <span style={{ color: '#bbb' }}>(지난달 덜 준 급여를 이번 달에 추가 지급 · 과세(3.3%/4대보험 적용) · 이 달만)</span>
                  {(activeEmp.workData?._retroPay || 0) > 0 && totals && (
                    <b style={{ color: '#2f6bbf', width: '100%' }}>→ 과세급여에 +{Number(activeEmp.workData._retroPay).toLocaleString()}원 포함, 세금 공제 후 지급</b>
                  )}
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10, fontSize: 12, color: '#888' }}>
                  식대 (비과세)
                  <input
                    type="number"
                    value={activeEmp.mealAllowance || ''}
                    placeholder="0"
                    onChange={e => updateEmp('mealAllowance', Number(e.target.value))}
                    style={{ width: 110, border: '1px solid #d0ccc5', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: "'Pretendard', 'DM Sans', sans-serif" }}
                  />
                  원 <span style={{ color: '#bbb' }}>(4대보험·소득세 산정 제외)</span>
                </label>
                {/* 식대를 '하루 얼마'로 주는 경우 — 실제 나온 날만 지급 */}
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, fontSize: 12, color: '#888', flexWrap: 'wrap' }}>
                  식대 (하루 얼마)
                  <input
                    type="number" min="0" step="1000"
                    value={activeEmp.workData?._mealPerDay || ''}
                    placeholder="0"
                    onChange={e => setMealPerDay(e.target.value)}
                    style={{ width: 110, border: '1px solid #d0ccc5', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: "'Pretendard', 'DM Sans', sans-serif" }}
                  />
                  원 <span style={{ color: '#bbb' }}>(넣으면 위 식대 대신 <b>근무일 × 이 금액</b>으로 지급)</span>
                  {activeEmp.workData?._mealPerDay > 0 && totals && (
                    <b style={{ color: '#2f6bbf', width: '100%' }}>
                      → 근무 {totals.workDays}일 × {Number(activeEmp.workData._mealPerDay).toLocaleString()}원 = {Number(totals.meal).toLocaleString()}원
                      {totals.mealPerDay * totals.workDays > 200000 && ' (비과세 한도 20만원까지만)'}
                    </b>
                  )}
                </label>
                {/* 수습 감액(%) — 직원만. 임금(기본급·수당)만 그 %로, 식대·퇴직금은 감액 안 함 */}
                {(activeEmp.empType || '알바') === '직원' && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10, fontSize: 12, color: '#888', flexWrap: 'wrap' }}>
                    수습 감액
                    <input
                      type="number" min="0" max="100"
                      value={activeEmp.workData?._probationPct ?? ''}
                      placeholder="100"
                      onChange={e => setProbationPct(e.target.value)}
                      style={{ width: 70, border: '1px solid #d0ccc5', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: "'Pretendard', 'DM Sans', sans-serif" }}
                    />
                    % <span style={{ color: '#bbb' }}>지급 (수습이면 90 · 임금에만 적용, 식대·퇴직금 제외 · 비우면 100%)</span>
                    {activeEmp.workData?._probationPct > 0 && activeEmp.workData._probationPct < 100 && (
                      <b style={{ color: '#b07a1e', width: '100%' }}>→ 수습 {activeEmp.workData._probationPct}%: 기본급·수당이 {activeEmp.workData._probationPct}%로 계산돼요 ({activeEmp.workData?._probMeal ? '식대도 같은 비율로 깎음 · 퇴직금은 그대로' : '식대·퇴직금은 그대로'})</b>
                    )}
                  </label>
                )}
                {/* 소속 법인 — 지점 법인과 다른 사람만 (관리자 대장에서 따로 묶임) */}
                {showContractOpts && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 7, marginTop: 6, marginLeft: 2, fontSize: 12, color: '#666', flexWrap: 'wrap' }}>
                    소속 법인
                    <select value={activeEmp.workData?._corp || ''} onChange={e => setEmpCorp(e.target.value)}
                      style={{ border: '1px solid #d0ccc5', borderRadius: 6, padding: '3px 6px', fontSize: 12 }}>
                      <option value="">지점과 같음 ({corpOf(selectedBranch?.name).short || corpOf(selectedBranch?.name).label})</option>
                      {CORP_ORDER.filter(c => c !== 'etc').map(c => <option key={c} value={c}>{CORPS[c].short || CORPS[c].label}</option>)}
                    </select>
                    <span style={{ color: '#bbb' }}>(지점 화면은 그대로, 관리자 대장·납부액만 이 법인으로)</span>
                  </label>
                )}
                {/* 식대 일할 안 함 — 중도 입·퇴사여도 정액 전액 */}
                {showContractOpts && (activeEmp.empType || '알바') === '직원' && (activeEmp.mealAllowance || 0) > 0 && !activeEmp.workData?._mealPerDay && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 7, marginTop: 6, marginLeft: 2, fontSize: 12, color: '#666' }}>
                    <input type="checkbox" checked={!!activeEmp.workData?._mealFlat} onChange={toggleMealFlat} />
                    식대는 일할하지 않고 <b>매월 정액</b>으로 지급 <span style={{ color: '#bbb' }}>(중도 입·퇴사해도 전액)</span>
                  </label>
                )}
                {showContractOpts && (activeEmp.empType || '알바') === '직원' && (activeEmp.mealAllowance || 0) > 0 && !activeEmp.workData?._mealPerDay && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 7, marginTop: 4, marginLeft: 2, fontSize: 12, color: '#666', flexWrap: 'wrap' }}>
                    <input type="checkbox" checked={!!activeEmp.workData?._mealAttend} onChange={toggleMealAttend} />
                    식대 <b>출근일 기준 일할</b> <span style={{ color: '#bbb' }}>(결근한 날·입사 전·퇴사 후만큼 빠짐 — 계약서에 그렇게 적힌 경우)</span>
                    {activeEmp.workData?._mealAttend && totals && (
                      <b style={{ color: '#b07a1e', width: '100%', marginLeft: 22 }}>
                        → {fmt(activeEmp.mealAllowance)}원 × {totals.mealAttendDays}일 ÷ {totals.proration?.monthDays}일 = {fmt(totals.meal)}원{totals.absentDays > 0 ? ` (결근 ${totals.absentDays}일 차감)` : ''}
                      </b>
                    )}
                  </label>
                )}

                {/* ── 매니저·고정급 조건 (근로계약서에 수당이 정액으로 박혀 있는 경우) ── */}
                {showContractOpts && (activeEmp.empType || '알바') === '직원' && (activeEmp.salaryType || 'hourly') !== 'monthly' && (
                  <div style={{ marginTop: 12, padding: '10px 12px', background: '#f7f5f1', border: '1px solid #e5e1d8', borderRadius: 8 }}>
                    <div style={{ fontSize: 12, fontWeight: 700, color: '#6b6357', marginBottom: 8 }}>
                      계약서 고정 조건 <span style={{ fontWeight: 400, color: '#aaa' }}>(필요한 사람만 — 비우면 평소대로)</span>
                    </div>

                    <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: '#888', flexWrap: 'wrap' }}>
                      고정 야간시간
                      <input
                        type="number" min="0" step="0.5"
                        value={activeEmp.workData?._fixedNightH ?? ''}
                        placeholder="0"
                        onChange={e => setFixedNightH(e.target.value)}
                        style={{ width: 70, border: '1px solid #d0ccc5', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: "'Pretendard', 'DM Sans', sans-serif" }}
                      />
                      시간 <span style={{ color: '#bbb' }}>/ 월 (계약서에 야간수당이 정액이면 그 시간)</span>
                      {totals?.fixedNightH > 0 && (
                        <b style={{ color: '#2f6bbf', width: '100%', lineHeight: 1.7 }}>
                          → 고정 {totals.fixedNightH}시간 × 0.5 × {Number(totals.baseWage).toLocaleString()}원 = {Number(totals.fixedNightPay).toLocaleString()}원
                          {totals.proration?.partial ? ` (재직 ${totals.proration.activeDays}일 일할)` : ''}
                          <br />
                          → 이 달 실제 야간 {totals.nightPoolH}시간 {totals.excessNightH > 0
                            ? `— 고정 ${totals.fixedNightLimit.toFixed(1)}시간을 ${totals.excessNightH.toFixed(1)}시간 초과 → 추가 ${Number(totals.excessNightPay).toLocaleString()}원`
                            : `— 고정 ${totals.fixedNightLimit.toFixed(1)}시간 안쪽이라 추가 지급 없음`}
                        </b>
                      )}
                    </label>

                    <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: '#888', flexWrap: 'wrap', marginTop: 10 }}>
                      고정 기본급
                      <input type="number" min="0" step="100"
                        value={activeEmp.workData?._fixedBasic ?? ''}
                        placeholder="비움 = 시급×시간"
                        onChange={e => setContractNum('_fixedBasic', e.target.value)}
                        style={{ width: 130, border: '1px solid #d0ccc5', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: "'Pretendard', 'DM Sans', sans-serif" }}
                      />
                      원 <span style={{ color: '#bbb' }}>(계약서 기본급, 식대 제외 · 시급칸은 통상시급으로 두세요)</span>
                    </label>

                    <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: '#888', flexWrap: 'wrap', marginTop: 10 }}>
                      고정 연장
                      <input type="number" min="0" step="0.5"
                        value={activeEmp.workData?._fixedOtH ?? ''}
                        placeholder="0"
                        onChange={e => setContractNum('_fixedOtH', e.target.value)}
                        style={{ width: 70, border: '1px solid #d0ccc5', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: "'Pretendard', 'DM Sans', sans-serif" }}
                      />
                      시간 /
                      <input type="number" min="0" step="100"
                        value={activeEmp.workData?._fixedOtPay ?? ''}
                        placeholder="비움 = 시간×1.5×시급"
                        onChange={e => setContractNum('_fixedOtPay', e.target.value)}
                        style={{ width: 150, border: '1px solid #d0ccc5', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: "'Pretendard', 'DM Sans', sans-serif" }}
                      />
                      원 <span style={{ color: '#bbb' }}>/ 월 (계약서 금액이 있으면 금액도)</span>
                      {totals?.hasFixedOt && (
                        <b style={{ color: '#2f6bbf', width: '100%', lineHeight: 1.7 }}>
                          → 고정 연장수당 {Number(totals.fixedOtPay).toLocaleString()}원
                          {totals.proration?.partial ? ` (재직 ${totals.proration.activeDays}일 일할)` : ''}
                          {totals.fixedBasic > 0 && totals.fixedProbMult < 1 && (
                            <>
                              <br />
                              → 수습 {activeEmp.workData?._probationPct}%: 기본급·고정 연장수당·휴일수당을 각각 {activeEmp.workData?._probationPct}%로 지급 (식대 {totals.fixedMeal.toLocaleString()}원은 전액)
                            </>
                          )}
                          <br />
                          → 이 달 실제 연장 {totals.mOtPost}시간 {totals.excessOtH > 0
                            ? `— 고정 ${totals.fixedOtLimit.toFixed(1)}시간을 ${totals.excessOtH.toFixed(1)}시간 초과 → 추가 ${Number(totals.excessOtPay).toLocaleString()}원`
                            : `— 고정 ${totals.fixedOtLimit.toFixed(1)}시간 안쪽이라 추가 지급 없음`}
                        </b>
                      )}
                    </label>

                    <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: '#888', flexWrap: 'wrap', marginTop: 10 }}>
                      4대보험 기준 보수월액
                      <span style={{ color: '#bbb', width: '100%', fontSize: 11.5, marginTop: -2 }}>
                        공단에 신고된 금액. 넣으면 그 달 급여가 아니라 이 금액으로 국민연금·건강보험을 계산합니다 (세무사 급여대장과 맞춤). 비우면 그 달 과세급여 기준.
                      </span>
                      국민연금
                      <input type="number" min="0" step="1000"
                        value={activeEmp.workData?._insBasePension ?? ''}
                        placeholder="비움 = 급여 기준"
                        onChange={e => setInsBase('pension', e.target.value)}
                        style={{ width: 130, border: '1px solid #d0ccc5', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: "'Pretendard', 'DM Sans', sans-serif" }}
                      />
                      건강보험
                      <input type="number" min="0" step="1000"
                        value={activeEmp.workData?._insBaseHealth ?? ''}
                        placeholder="비우면 국민연금과 동일"
                        onChange={e => setInsBase('health', e.target.value)}
                        style={{ width: 150, border: '1px solid #d0ccc5', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: "'Pretendard', 'DM Sans', sans-serif" }}
                      />
                      {(activeEmp.workData?._insBasePension > 0 || activeEmp.workData?._insBaseHealth > 0) && totals && (
                        <b style={{ color: '#2f6bbf', width: '100%', lineHeight: 1.7 }}>
                          → 국민연금 {Number(totals.deductions?.pension || 0).toLocaleString()}원 ·
                          건강보험 {Number(totals.deductions?.health || 0).toLocaleString()}원 ·
                          장기요양 {Number(totals.deductions?.care || 0).toLocaleString()}원
                          <span style={{ fontWeight: 400, color: '#a08a5e' }}> (고용보험은 그 달 과세급여 기준이라 영향 없음)</span>
                        </b>
                      )}
                    </label>

                    <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10, fontSize: 12, color: '#888', flexWrap: 'wrap' }}>
                      공제 방식 (이 달만)
                      <select
                        value={activeEmp.workData?._dedType || ''}
                        onChange={e => setDedType(e.target.value)}
                        style={{ border: '1px solid #d0ccc5', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: "'Pretendard', 'DM Sans', sans-serif" }}
                      >
                        <option value="">평소대로 (직원 4대보험)</option>
                        <option value="4대">4대보험</option>
                        <option value="3.3">3.3% 원천징수</option>
                      </select>
                      <span style={{ color: '#bbb' }}>(신분은 직원 그대로 · 다음 달엔 안 따라감)</span>
                      {activeEmp.workData?._dedType === '3.3' && totals && (
                        <b style={{ color: '#b07a1e', width: '100%', lineHeight: 1.7 }}>
                          → 이 달은 4대보험 대신 3.3%만 공제합니다 — 공제 {Number(totals.totalDeduction).toLocaleString()}원 · 실지급 {Number(totals.netPay).toLocaleString()}원
                          <br />
                          <span style={{ fontWeight: 400, color: '#a08a5e' }}>※ 3.3%는 사업소득이라 세무사 자료에선 사업소득지급대장으로 들어갑니다. 4대보험 상실신고는 따로 확인하세요.</span>
                        </b>
                      )}
                    </label>

                    <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10, fontSize: 12, color: '#888', flexWrap: 'wrap' }}>
                      1일 소정근로시간
                      <input
                        type="number" min="0" step="0.1"
                        value={activeEmp.workData?._dayHours ?? ''}
                        placeholder="8"
                        onChange={e => setDayHours(e.target.value)}
                        style={{ width: 70, border: '1px solid #d0ccc5', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: "'Pretendard', 'DM Sans', sans-serif" }}
                      />
                      시간 <span style={{ color: '#bbb' }}>(결근 공제 기준 · 주 40시간이면 8, 주 37시간이면 7.4)</span>
                      {totals?.absentDays > 0 && (
                        <b style={{ color: '#b07a1e', width: '100%' }}>
                          → 결근 {totals.absentDays}일 + 주휴 {totals.absentWeeks}주 × {totals.dayHours}시간 = {Number(totals.absentDeduction).toLocaleString()}원 공제
                        </b>
                      )}
                    </label>

                    <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10, fontSize: 12, color: '#888', flexWrap: 'wrap' }}>
                      월급 시작일
                      <input
                        type="date"
                        value={activeEmp.workData?._salaryFrom || ''}
                        onChange={e => setSalaryFrom(e.target.value)}
                        style={{ border: '1px solid #d0ccc5', borderRadius: 6, padding: '3px 6px', fontSize: 13, fontFamily: "'Pretendard', 'DM Sans', sans-serif" }}
                      />
                      <span style={{ color: '#bbb' }}>(알바로 일하다 달 중간에 직원 전환된 경우만)</span>
                      {activeEmp.workData?._salaryFrom && (
                        <>
                          <span style={{ width: '100%', height: 2 }} />
                          전환 전 시급
                          <input
                            type="number" min="0" step="10"
                            value={activeEmp.workData?._preWage ?? ''}
                            placeholder={String(activeEmp.hourlyWage || 0)}
                            onChange={e => setPreWage(e.target.value)}
                            style={{ width: 90, border: '1px solid #d0ccc5', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: "'Pretendard', 'DM Sans', sans-serif" }}
                          />
                          원 <span style={{ color: '#bbb' }}>(비우면 현재 시급)</span>
                          {totals?.hasPre && (
                            <b style={{ color: '#2f6bbf', width: '100%', lineHeight: 1.7 }}>
                              → 기본급은 {activeEmp.workData._salaryFrom}부터 일할 ({totals.proration.activeDays}일 / {totals.proration.monthDays}일)
                              <br />
                              → 그 전 {totals.preHours}시간 × {Number(totals.preWage).toLocaleString()}원 = 기본급 {Number(totals.preBasic).toLocaleString()}원
                              {totals.preNight > 0 && ` + 야간가산 ${Number(totals.preNight).toLocaleString()}원`}
                            </b>
                          )}
                        </>
                      )}
                    </label>
                  </div>
                )}

                {/* 시급제 직원: 식대를 기본급 안에서 분리 (총액 불변, 과세만 낮춤) */}
                {(activeEmp.empType || '알바') === '직원' && (activeEmp.salaryType || 'hourly') !== 'monthly' && (activeEmp.mealAllowance || 0) > 0 && (
                  <label style={{ display: 'flex', alignItems: 'flex-start', gap: 7, marginTop: 6, marginLeft: 2, fontSize: 12, color: '#666', lineHeight: 1.5 }}>
                    <input
                      type="checkbox"
                      checked={!!(activeEmp.workData?._mealFromBasic || activeEmp.mealFromBasic)}
                      onChange={e => setMealFromBasic(e.target.checked)}
                      style={{ marginTop: 2 }}
                    />
                    <span>
                      <b>식대를 기본급에서 분리</b> (총액 안 늘리고 과세만 낮춤)
                      {(activeEmp.workData?._mealFromBasic || activeEmp.mealFromBasic) && totals && (
                        <span style={{ display: 'block', color: '#2f6bbf', marginTop: 2 }}>
                          {/* 중도 입·퇴사면 식대도 일할 지급 → 설정값(20만)이 아니라 '실제 지급 식대'를 보여준다 */}
                          → 과세 기본급 {Number(totals.totalBasic).toLocaleString()}원 + 식대 {Number(totals.meal).toLocaleString()}원 (지급 총액 불변)
                          {totals.proration?.partial && (
                            <span style={{ display: 'block', color: '#a08a5e' }}>
                              ※ 중도 입·퇴사라 식대도 일할: {Number(activeEmp.mealAllowance).toLocaleString()}원 × {totals.proration.activeDays}/{totals.proration.monthDays}일 = {Number(totals.meal).toLocaleString()}원
                            </span>
                          )}
                        </span>
                      )}
                      {!(activeEmp.workData?._mealFromBasic || activeEmp.mealFromBasic) && (
                        <span style={{ display: 'block', color: '#bbb', marginTop: 2 }}>
                          꺼두면 식대가 기본급 위에 추가로 지급돼요. 기본급 안에 식대가 포함된 경우 켜세요.
                        </span>
                      )}
                    </span>
                  </label>
                )}
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10, fontSize: 12, color: '#888' }}>
                  퇴직금
                  <input
                    type="number"
                    value={activeEmp.severancePay || ''}
                    placeholder="0"
                    onChange={e => updateEmp('severancePay', Number(e.target.value))}
                    style={{ width: 130, border: '1px solid #d0ccc5', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: "'Pretendard', 'DM Sans', sans-serif" }}
                  />
                  원 <span style={{ color: '#bbb' }}>(4대보험·소득세 제외 · 퇴직소득세 별도)</span>
                </label>
                {(activeEmp.severancePay || 0) > 0 && (
                  <div style={{ marginTop: 6, fontSize: 11, color: '#b8954a' }}>※ 퇴직금은 우측 하단 퇴직금 계산기로 금액 확인 후 입력하세요. 4대보험은 월급에만 계산됩니다.</div>
                )}
              </div>

              {/* ── 수정 #5: 급여 합계 (수동 입력 + 자동계산 합산) ── */}
              {totals && (
                <div className="summary-card">
                  <div className="summary-title">급여 내역 — 캘린더 입력값으로 자동 계산됩니다</div>
                  <div className="summary-list">
                    {[
                      totals.isActualHours
                        ? { label: '기본급',  total: totals.totalBasic, hours: totals.hoursBaseAlba,
                            desc: `실근무 ${totals.hoursBaseAlba}시간 × 시급 ${activeEmp.hourlyWage.toLocaleString()}원 (실근무 시급제 · 주휴수당 별도)${totals.manualDeduction > 0 ? ` − 기본급 차감 ${totals.manualDeduction.toLocaleString()}원` : ''}` }
                      : totals.isStaff
                        ? { label: '기본급',  total: totals.totalBasic, hours: totals.basicHours,
                            desc: totals.proration.partial
                              ? `${totals.staffMonthlyBasic.toLocaleString()}원 ÷ ${totals.proration.monthDays}일 × ${totals.proration.activeDays}일 (중도 입·퇴사 일할계산)${totals.mealCutFromBasic > 0 ? ` − 식대 분리 ${totals.mealCutFromBasic.toLocaleString()}원` : ''}${totals.absentDeduction > 0 ? ` − 결근 공제 ${totals.absentDeduction.toLocaleString()}원` : ''}${totals.earlyDeduction > 0 ? ` − 조퇴 공제 ${totals.earlyDeduction.toLocaleString()}원` : ''}${totals.manualDeduction > 0 ? ` − 기본급 차감 ${totals.manualDeduction.toLocaleString()}원` : ''}`
                              : `${totals.fixedBasic > 0 ? `계약서 고정 기본급 ${totals.fixedBasic.toLocaleString()}원${totals.fixedProbMult < 1 ? ` × 수습 ${Math.round(totals.fixedProbMult * 100)}%` : ''}` : `시급 ${activeEmp.hourlyWage.toLocaleString()}원 × ${totals.basicHours}시간`} (직원 고정·주휴 포함)${totals.mealCutFromBasic > 0 ? ` − 식대 분리 ${totals.mealCutFromBasic.toLocaleString()}원` : ''}${totals.absentDeduction > 0 ? ` − 결근 공제 ${totals.absentDeduction.toLocaleString()}원` : ''}${totals.earlyDeduction > 0 ? ` − 조퇴 공제 ${totals.earlyDeduction.toLocaleString()}원` : ''}${totals.manualDeduction > 0 ? ` − 기본급 차감 ${totals.manualDeduction.toLocaleString()}원` : ''}` }
                        : { label: '기본급',  total: totals.totalBasic, hours: totals.hoursBaseAlba,     desc: `시급 ${activeEmp.hourlyWage.toLocaleString()}원 × ${totals.hoursBaseAlba}시간 (주간)` },
                      ...(totals.isStaff && totals.absentDeduction > 0
                        ? [{ label: '└ 결근 공제', total: 0, hours: null, neg: -totals.absentDeduction,
                            desc: `결근 ${totals.absentDays}일 × 8시간 + 주휴 ${totals.absentWeeks}주 × 8시간 = ${(totals.absentDays*8 + totals.absentWeeks*8)}시간 × 시급 (기본급에서 차감됨)` }]
                        : []),
                      ...(totals.isStaff && totals.earlyDeduction > 0
                        ? [{ label: '└ 조퇴 공제', total: 0, hours: null, neg: -totals.earlyDeduction,
                            desc: `${totals.earlyDays.map(x => `${Number(x.date.slice(8))}일 ${x.hours}시간`).join(' · ')} = ${totals.earlyHours}시간 × 시급 (기본급에서 차감 · 주휴수당은 그대로)` }]
                        : []),
                      ...(totals.isStaff && totals.manualDeduction > 0
                        ? [{ label: '└ 기본급 차감', total: 0, hours: null, neg: -totals.manualDeduction,
                            desc: `${totals.manualDeductHours}시간 × 시급 (조퇴·지각 등 수동 차감)` }]
                        : []),
                      { label: '주휴수당',  total: totals.totalWeeklyHoliday,   hours: totals.hoursWeekly,        desc: `주간시간 ÷ 40 × 8 × 시급` },
                      { label: '연장수당',  total: totals.totalOvertime,        hours: totals.hoursOvertimePay,   desc: `연장 ${totals.hoursOvertimePay}시간 × 시급 × 1.5배` },
                      totals.isStaff
                        ? { label: '야간수당',  total: totals.totalNight, hours: totals.hoursNightPay, desc: `야간 ${totals.hoursNightPay}시간 × 시급 × 0.5배` }
                        : { label: '야간근로',  total: totals.totalNight, hours: totals.hoursNightPay, desc: `야간 ${totals.hoursNightPay}시간 × 시급 × 1.5배` },
                      { label: '휴일근로',  total: totals.totalHoliday,         hours: totals.hoursHolidayWork,   desc: `휴일근무 ${totals.hoursHolidayWork}시간(주간+야간) × 시급 × 1.5배` },
                      { label: '휴일연장',  total: totals.totalHolidayOtPay,    hours: totals.hoursHolidayOt,     desc: `휴일연장 ${totals.hoursHolidayOt}시간 × 시급 × 0.5배 (휴일근로 1.5배에 추가 가산 → 합 2.0배)` },
                      { label: '휴일야간',  total: totals.totalHolidayNightPay, hours: totals.hoursHolidayNight,  desc: `휴일야간 ${totals.hoursHolidayNight}시간 × 시급 × 0.5배 (휴일근로에 추가 가산)` },
                      { label: '추가 지급(소급)', total: totals.retroPay,        hours: null,                      desc: `미지급분 소급 정산 (과세 · 3.3%/4대보험 적용)` },
                      { label: '식대',      total: totals.meal,                 hours: null,                      desc: `비과세 (4대보험·소득세 제외)` },
                      { label: '퇴직금',    total: totals.severance,            hours: null,                      desc: `4대보험·소득세 제외 (퇴직소득세 별도)` },
                    ].filter(row => row.total > 0 || row.label === '기본급' || row.neg).map(({ label, total, hours, desc, neg }) => (
                      <div key={label} className="summary-row">
                        <div className="summary-row-left">
                          <div className="summary-row-label" style={neg ? { color:'#e05555' } : undefined}>{label}</div>
                          <div className="summary-row-desc">{desc}</div>
                        </div>
                        <div className="summary-row-val" style={neg ? { color:'#e05555' } : undefined}>{neg ? `−${fmt(-neg)}` : fmt(total)}<span className="won">원</span></div>
                      </div>
                    ))}
                  </div>
                  <div className="summary-total-row">
                    <div className="summary-total-label">
                      지급액 계{(totals.meal > 0 || totals.severance > 0) ? ` (${[totals.meal > 0 ? '식대' : null, totals.severance > 0 ? '퇴직금' : null].filter(Boolean).join('·')} 포함)` : ''}
                      {totals.isStaff && totals.severance === 0 && <span style={{ fontSize: 12, color: '#1f9d57', fontWeight: 600, marginLeft: 6 }}>= 공제 없음 실수령액</span>}
                    </div>
                    <div className="summary-total-val">{fmt(totals.grossPay)}<span className="won-big">원</span></div>
                  </div>

                  {/* ── 공제 내역 & 실수령액 ── */}
                  {totals.deductions.dt !== 'none' && (
                    <>
                      <div className="deduct-title">공제 내역</div>
                      <div className="summary-list">
                        {[
                          { label: '국민연금',   total: totals.deductions.pension,    desc: '과세급여 × 4.75%' },
                          { label: '건강보험',   total: totals.deductions.health,     desc: '과세급여 × 3.595%' },
                          { label: '장기요양',   total: totals.deductions.care,       desc: '건강보험료 × 13.14%' },
                          { label: '고용보험',   total: totals.deductions.employment, desc: '과세급여 × 0.9%' },
                          { label: '소득세',     total: totals.deductions.incomeTax,  desc: '세무사 안내 금액' },
                          { label: '사업소득세', total: totals.deductions.bizTax,     desc: '과세급여 × 3%' },
                          { label: '지방소득세', total: totals.deductions.localTax,   desc: totals.deductions.dt === '3.3' ? '과세급여 × 0.3%' : '소득세 × 10%' },
                          { label: '소급 소득세', total: totals.deductions.retroTax,   desc: '지난달 미징수 소득세' },
                        ].filter(r => r.total > 0).map(({ label, total, desc }) => (
                          <div key={label} className="summary-row">
                            <div className="summary-row-left">
                              <div className="summary-row-label">{label}</div>
                              <div className="summary-row-desc">{desc}</div>
                            </div>
                            <div className="summary-row-val deduct-val">- {fmt(total)}<span className="won">원</span></div>
                          </div>
                        ))}
                      </div>
                      <div className="summary-total-row" style={{ borderTop: '1px dashed #e6e3dd' }}>
                        <div className="summary-total-label" style={{ color: '#999', fontSize: 15 }}>공제 합계</div>
                        <div className="summary-total-val" style={{ color: '#e05555', fontSize: 20 }}>- {fmt(totals.totalDeduction)}<span className="won-big">원</span></div>
                      </div>
                      <div className="net-pay-row">
                        <div className="net-pay-label">실수령액{totals.isStaff ? ' (4대보험 공제 후)' : ''}</div>
                        <div className="net-pay-val">{fmt(totals.netPay)}<span className="won-big">원</span></div>
                      </div>
                    </>
                  )}
                </div>
              )}

              {employees.some(e => e.empType === '직원' && e.name && e.name.trim()) && (
                <div style={{ marginTop: '24px', padding: '14px 16px', border: '1px dashed #c9a24a', borderRadius: 12, background: '#fbf6ea' }}>
                  <div style={{ fontSize: 13, fontWeight: 600, color: '#8a6d24', marginBottom: 8 }}>
                    직전 달 소득세 소급
                  </div>
                  <div style={{ fontSize: 11.5, color: '#a1873f', lineHeight: 1.5, marginBottom: 10 }}>
                    <b>직전 달 소득세 + 지방소득세</b>를 간이세액표(부양가족 1명)로 계산해 이번 달 <b>소급 소득세</b> 칸에 자동으로 채우고 <b>바로 저장</b>까지 합니다. (직전 달 급여가 앱에 저장돼 있어야 계산됨)<br />
                    <b>한 명만</b> 하려면 왼쪽 버튼을 누르세요. 오른쪽 버튼은 이 지점 직원 전체에 적용됩니다.
                  </div>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button
                      onClick={() => applyPrevMonthTaxRetro(true)}
                      disabled={retroBusy || !!saving || !(activeEmp?.empType === '직원' && activeEmp?.name?.trim())}
                      style={{ padding: '10px 16px', fontSize: 13, fontWeight: 700, borderRadius: 8, border: 'none', background: '#b8954a', color: '#fff', cursor: (retroBusy || saving) ? 'wait' : 'pointer', opacity: (retroBusy || saving || !(activeEmp?.empType === '직원' && activeEmp?.name?.trim())) ? 0.5 : 1 }}
                    >
                      {retroBusy ? '계산 중…' : `↩ 이 직원만${activeEmp?.name ? ` (${activeEmp.name})` : ''}`}
                    </button>
                    <button
                      onClick={() => applyPrevMonthTaxRetro(false)}
                      disabled={retroBusy || !!saving}
                      style={{ padding: '10px 16px', fontSize: 13, fontWeight: 600, borderRadius: 8, border: '1px solid #c9a24a', background: '#fff', color: '#8a6d24', cursor: (retroBusy || saving) ? 'wait' : 'pointer', opacity: (retroBusy || saving) ? 0.6 : 1 }}
                    >
                      지점 전체 직원
                    </button>
                    <span style={{ width: 1, background: '#e3d6b4', margin: '2px 4px' }} />
                    {/* 잘못 눌렀을 때 되돌리기 — 소급 소득세를 0원으로 */}
                    <button
                      onClick={() => clearPrevMonthTaxRetro(true)}
                      disabled={retroBusy || !!saving || !(Number(activeEmp?.retroIncomeTax) || 0)}
                      title="지금 보고 있는 직원의 소급 소득세를 0원으로 되돌립니다"
                      style={{ padding: '10px 14px', fontSize: 13, fontWeight: 600, borderRadius: 8, border: '1px solid #d9b3b3', background: '#fff', color: '#a35b5b', cursor: (retroBusy || saving) ? 'wait' : 'pointer', opacity: (retroBusy || saving || !(Number(activeEmp?.retroIncomeTax) || 0)) ? 0.45 : 1 }}
                    >
                      ✕ 취소 (이 직원)
                    </button>
                    <button
                      onClick={() => clearPrevMonthTaxRetro(false)}
                      disabled={retroBusy || !!saving || !employees.some(e => Number(e.retroIncomeTax) || 0)}
                      title="이 지점에서 소급 소득세가 들어간 직원 전체를 0원으로 되돌립니다"
                      style={{ padding: '10px 14px', fontSize: 13, fontWeight: 600, borderRadius: 8, border: '1px solid #d9b3b3', background: '#fff', color: '#a35b5b', cursor: (retroBusy || saving) ? 'wait' : 'pointer', opacity: (retroBusy || saving || !employees.some(e => Number(e.retroIncomeTax) || 0)) ? 0.45 : 1 }}
                    >
                      ✕ 취소 (전체)
                    </button>
                  </div>
                  <div style={{ fontSize: 11, color: '#b09a6a', marginTop: 8 }}>
                    ※ 취소 버튼은 <b>소급 소득세만</b> 0원으로 되돌립니다. (근무기록·기본급은 그대로)
                  </div>
                </div>
              )}

              {/* ── 저장 안 된 변경 경고 ──
                  입력 중 자동저장은 '이 기기'에만 되고 DB에는 안 들어간다. 저장 전에는
                  관리자 페이지가 옛 금액을 보여줘 "개인 화면과 이체 금액이 다르다"는 혼란이 생겼다.
                  → 저장이 필요한 상태를 눈에 띄게 알린다. */}
              {employees.some(e => e._dirty && e.name && e.name.trim()) && (
                <div style={{
                  marginTop: 16, padding: '12px 16px', borderRadius: 10,
                  background: '#fdf3f3', border: '1px solid #e8c4c4', color: '#a3452f',
                  fontSize: 13, fontWeight: 600, lineHeight: 1.6,
                }}>
                  ⚠ 아직 저장되지 않은 변경이 있어요
                  <span style={{ display: 'block', fontWeight: 500, fontSize: 12, color: '#b5705c', marginTop: 2 }}>
                    {employees.filter(e => e._dirty && e.name && e.name.trim()).map(e => e.name).join(', ')} —
                    저장해야 <b>관리자 페이지 이체 금액</b>에 반영됩니다. (입력 중 자동저장은 이 기기에만 임시 보관)
                  </span>
                </div>
              )}

              <div style={{ display: 'flex', gap: '12px', marginTop: '16px' }}>
                <button
                  className="btn outline"
                  onClick={() => handleManualSave('saved')}
                  disabled={!!saving}
                  style={{ flex: 1, padding: '18px', fontSize: '14px', cursor: saving ? 'wait' : 'pointer', opacity: saving ? 0.6 : 1 }}
                >
                  {saving ? `저장 중… (${saving.done}/${saving.total})` : '💾 임시 저장하기'}
                </button>
                <button
                  className="btn accent"
                  onClick={() => handleManualSave('final')}
                  disabled={!!saving}
                  style={{ flex: 1, padding: '18px', fontSize: '14px', background: '#1a1a1a', color: '#fff', cursor: saving ? 'wait' : 'pointer', opacity: saving ? 0.6 : 1 }}
                >
                  {saving ? `마감 중… (${saving.done}/${saving.total})` : '✅ 최종 마감하기'}
                </button>
              </div>

              <div style={{ textAlign: 'center', marginTop: '15px' }}>
                <span className="autosave-hint">※ 저장·마감 버튼은 <b>탭에 있는 전체 직원</b>을 한 번에 저장합니다. (입력 중 자동저장은 이 기기에만 임시 보관)</span>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '20px' }}>
                <button className="btn outline" style={{ padding: '6px 12px', fontSize: '11px', opacity: 0.5 }} onClick={() => {
                  if (confirm('이 직원의 근무 데이터를 초기화할까요?')) {
                    setEmployees(prev => prev.map(e => e.id === activeEmpId ? { ...e, workData: {}, specialNote: '' } : e))
                  }
                }}>데이터 초기화</button>
              </div>

              {/* ── 지점별 인건비 총금액 (맨 아래) ── */}
              {(() => {
                const totalsList = employees.map(e => calcTotal(e))
                const branchGross = totalsList.reduce((s, t) => s + (t.grossPay || 0), 0)
                // 실지급 합계는 개별 공제 설정과 무관하게: 직원=4대보험, 알바=3.3% 원천징수 강제 적용
                const branchNet = employees.reduce((s, e, i) => {
                  const t = totalsList[i]
                  const forcedType = e.empType === '직원' ? '4대' : '3.3'
                  const ded = calcDeductions(t.grandTotal, { ...e, deductionType: forcedType })
                  return s + (t.grossPay - ded.total)
                }, 0)
                const staffCount  = employees.filter(e => e.empType === '직원').length
                const albaCount   = employees.length - staffCount
                // 직원/알바 지급액(식대 포함) 분리
                const staffGross = employees.reduce((s, e, i) => e.empType === '직원' ? s + (totalsList[i].grossPay || 0) : s, 0)
                const albaGross  = branchGross - staffGross
                // 직원/알바 실지급(직원 4대보험·알바 3.3% 강제 공제) 분리
                const staffNet = employees.reduce((s, e, i) => {
                  if (e.empType !== '직원') return s
                  const t = totalsList[i]
                  const ded = calcDeductions(t.grandTotal, { ...e, deductionType: '4대' })
                  return s + (t.grossPay - ded.total)
                }, 0)
                const albaNet = branchNet - staffNet
                return (
                  <div className="branch-cost-card" style={{ marginTop: 28, marginBottom: 0 }}>
                    <div className="branch-cost-head">
                      <span className="branch-cost-title">{selectedBranch?.name} · {activeEmp.year}년 {activeEmp.month}월 인건비 총금액</span>
                      <span className="branch-cost-sub">직원 {staffCount}명 · 알바 {albaCount}명 (총 {employees.length}명)</span>
                    </div>
                    <table className="bc-table">
                      <thead>
                        <tr>
                          <th className="bc-th-l">구분</th>
                          <th>지급액 <span className="bc-th-sub">(식대 포함)</span></th>
                          <th>실지급 <span className="bc-th-sub">(공제 후)</span></th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr>
                          <td className="bc-td-l">직원 <b>{staffCount}</b>명</td>
                          <td>{fmt(staffGross)}원</td>
                          <td className="bc-td-net">{fmt(staffNet)}원</td>
                        </tr>
                        <tr>
                          <td className="bc-td-l">알바 <b>{albaCount}</b>명</td>
                          <td>{fmt(albaGross)}원</td>
                          <td className="bc-td-net">{fmt(albaNet)}원</td>
                        </tr>
                        <tr className="bc-tr-total">
                          <td className="bc-td-l">합계</td>
                          <td>{fmt(branchGross)}원</td>
                          <td className="bc-td-net">{fmt(branchNet)}원</td>
                        </tr>
                      </tbody>
                    </table>
                    <div className="bc-foot">실지급 = 직원 4대보험 · 알바 3.3% 원천징수 공제 기준</div>
                  </div>
                )
              })()}

              {/* ── 이 지점 수정 이력 ── */}
              <div className="log-card">
                <div className="log-head" onClick={() => setShowLogs(s => !s)}>
                  <div>
                    <span className="log-title">{selectedBranch?.name} 수정 이력</span>
                    <span className="log-sub">저장 · 마감 · 이름변경 · 삭제 기록 (최근 50건)</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <button
                      className="btn outline"
                      style={{ padding: '6px 12px', fontSize: 12 }}
                      onClick={e => { e.stopPropagation(); loadBranchLogs(selectedBranch.name) }}
                    >새로고침 ↻</button>
                    <span className="log-toggle">{showLogs ? '접기 ▲' : '펼치기 ▼'}</span>
                  </div>
                </div>
                {showLogs && (
                  <div className="log-body">
                    {logsLoading ? (
                      <div className="log-empty">불러오는 중…</div>
                    ) : branchLogs.length === 0 ? (
                      <div className="log-empty">아직 기록된 수정 이력이 없습니다.</div>
                    ) : (
                      <table className="log-table">
                        <thead>
                          <tr>
                            <th>일시</th>
                            <th>작업</th>
                            <th>직원</th>
                            <th>대상</th>
                            <th className="log-th-r">금액</th>
                            <th>비고</th>
                          </tr>
                        </thead>
                        <tbody>
                          {branchLogs.map(lg => (
                            <tr key={lg.id}>
                              <td className="log-time">{fmtLogTime(lg.created_at)}</td>
                              <td><span className={`log-act log-act-${lg.action}`}>{lg.action}</span></td>
                              <td>{lg.emp_name || '-'}</td>
                              <td className="log-target">{lg.year ? `${lg.year}.${lg.month}` : '-'}</td>
                              <td className="log-amt">{lg.grand_total ? fmt(lg.grand_total) + '원' : '-'}</td>
                              <td className="log-detail">{lg.detail || '-'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                )}
              </div>
              </div>
              )}
            </div>
          )}
        </main>
      </div>
    </>
  )
}
